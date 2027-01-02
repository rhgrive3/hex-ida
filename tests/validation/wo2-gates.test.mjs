import assert from 'node:assert/strict';
import test from 'node:test';
import { validateMutableGlobals } from '../../tools/validation/no-mutable-globals.mjs';
import { checkTestRegistry } from '../../tools/validation/test-registry-check.mjs';
import { analyzeTestFileStrength, checkAssertStrength, collectMigratedCreditsFromDiff } from '../../tools/validation/assert-strength.mjs';
import {
  checkPhaseOrder,
  checkPhaseStatusConsistency,
  extractDeclaredPhases,
  extractPhaseOverride,
  globToRegExp,
  loadPathRules,
  matchPathRules,
} from '../../tools/validation/phase-order.mjs';
import { checkLedgerEvidence } from '../../tools/validation/ledger-evidence.mjs';
import { spawnSync } from 'node:child_process';
import {
  GENERATED_OUTPUT_FILE_CLASS,
  classifyGeneratedOutputPath,
  isGeneratedGitArtifactPath,
  collectChangedFilesFromGit,
  validateGeneratedOutputPr,
} from '../../tools/validation/generated-output-policy.mjs';
import { runGenFacts } from '../../tools/docs/gen-facts.mjs';
import {
  REQUIRED_MAIN_CHECKS,
  REQUIRED_MAIN_WORKFLOWS,
  evaluateRedMainFreeze,
  evaluateRedMainFreezeHistory,
  fetchMainCheckHistory,
  fetchMainCheckRuns,
  resolveMainCheckHistory,
} from '../../tools/validation/red-main-freeze.mjs';
import { checkOwnerBaselines, ownerForJsPath } from '../../tools/validation/silent-catch-owners.mjs';
import { ALLOWED_NODE_FLAGS, checkNeeds, classifyResult, commandForEntry, isKnownFailingExpired, runRegistry, selectEntries } from '../../tools/validation/run-registry.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('TEST-R6-004: C++ mutable globals stay within per-file and total limits', () => {
  const result = validateMutableGlobals();
  assert.equal(result.ok, true, result.error || JSON.stringify(result.violations));
});

test('TEST-R6-004: a per-file increase fails even with spare total capacity', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-globals-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repoRoot, 'cpp/src'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'cpp/src/new.cpp'), 'static unsigned g_count;');
  fs.writeFileSync(path.join(repoRoot, 'baseline.json'), JSON.stringify({
    totalMutableGlobals: 2,
    files: { 'cpp/src/old.cpp': { count: 2 } },
  }));
  const result = validateMutableGlobals({ repoRoot, baselinePath: 'baseline.json' });
  assert.equal(result.totalDelta, -1);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations.map(v => v.file), ['cpp/src/new.cpp']);
});

test('G-REGISTERED: passes on current repo and catches expired known-failing deadlines', () => {
  const res = checkTestRegistry();
  assert.equal(res.ok, true, JSON.stringify({
    duplicates: res.duplicates,
    dangling: res.dangling,
    invalidEntries: res.invalidEntries,
    expiredKnownFailing: res.expiredKnownFailing,
    newlyUnregistered: res.newlyUnregistered.slice(0, 5),
  }));
  assert.equal(isKnownFailingExpired({ expires: '2020-01-01' }, new Date('2026-12-03T00:00:00Z')), true);
  assert.equal(isKnownFailingExpired({ expires: '2027-01-01' }, new Date('2026-12-03T00:00:00Z')), false);
});

test('G-STRENGTH: rejects assertion drops without MIGRATED-FROM and allows migrated assertions', () => {
  const s = analyzeTestFileStrength('tests/foo.test.mjs', 'assert.equal(a, b); assert.ok(c);');
  assert.equal(s.assertions, 2);
  assert.equal(s.weakenings, 0);

  const baseline = { 'tests/foo.test.mjs': { assertions: 10, weakenings: 0 } };
  const dropped = { 'tests/foo.test.mjs': { assertions: 6, weakenings: 0 } };

  const failRes = checkAssertStrength({ baseline, current: dropped });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.regressions.length, 1);

  const destination = [10, 20, 30, 40].map(n => `assert.ok(value${n}); // MIGRATED-FROM: tests/foo.test.mjs:${n}`);
  const diff = 'D\0tests/foo.test.mjs\0A\0tests/bar.test.mjs\0';
  const source = Array.from({ length: 40 }, (_, i) => (i + 1) % 10 ? '' : 'assert.ok(value' + (i + 1) + ');');
  const credits = collectMigratedCreditsFromDiff(diff, file => file === 'tests/foo.test.mjs'
    ? { before: source.join('\n'), after: '', patch: '@@ -1,40 +0,0 @@' }
    : { before: '', after: destination.join('\n'), patch: '@@ -0,0 +1,4 @@' });
  assert.equal(credits.get('tests/foo.test.mjs'), 4);
  const passRes = checkAssertStrength({ baseline, current: dropped, migratedCredits: credits });
  assert.equal(passRes.ok, true);

  const skipRes = checkAssertStrength({
    baseline,
    current: { 'tests/foo.test.mjs': { assertions: 10, weakenings: 1 } },
  });
  assert.equal(skipRes.ok, false);
  assert.equal(skipRes.weakenRegressions.length, 1);
});

test('G-ORDER: blocks phase PR when prerequisite is not done with passing evidence', () => {
  assert.deepEqual(extractDeclaredPhases('feat: cutover\nPhase: WO1-C'), ['WO1-C']);
  const phasesData = {
    phases: [
      { id: 'WO1-R', requires: [], status: 'pending', evidence: [] },
      { id: 'WO1-C', requires: ['WO1-R'], status: 'pending', evidence: [] },
    ],
  };
  const blocked = checkPhaseOrder({ title: 'feat', body: 'Phase: WO1-C', phasesData });
  assert.equal(blocked.ok, false);
  assert.match(blocked.errors[0], /requires WO1-R to be "done"/);

  phasesData.phases[0] = {
    id: 'WO1-R',
    requires: [],
    status: 'done',
    evidence: [{ sha: 'a'.repeat(40), workflow: 'cpp-native-tests.yml', run_id: 12345, conclusion: 'success' }],
  };
  const allowed = checkPhaseOrder({ title: 'feat', body: 'Phase: WO1-C', phasesData });
  assert.equal(allowed.ok, true);
});

test('REG-WO1-C-G15: generic green runs cannot attest completion of the migration gate (#10308)', () => {
  const green = { sha:'a'.repeat(40), workflow:'pr-fast-gate.yml', run_id:12345, conclusion:'success' };
  const requires = ['WO1-R', 'WO1-Q', 'WO1-F', 'WO1-S'];
  const phasesData = { phases:[
    ...requires.map(id => ({ id, requires:[], status:'done', evidence:[green] })),
    { id:'WO1-C', requires, status:'done', evidence:[green, { ...green, sha:'b'.repeat(40), run_id:12346 }] },
  ] };
  // Even distinct exact-head successes are not the two verified per-kind
  // corpus comparisons required by WO1 §7.2-7.4.
  const order = checkPhaseOrder({ phasesData, labels:['fix-main'], body:'Phase-override: repair' });
  assert.equal(order.ok, false);
  assert.ok(order.errors.some(error => error.includes('WO1-C') && error.includes('G15')));
  const evidence = checkLedgerEvidence({ phasesData, ledgerText:'# test ledger', offline:false,
    fetcher:(_repo, runId) => ({ head_sha:(runId === 12345 ? green.sha : 'b'.repeat(40)),
      conclusion:'success', status:'completed', path:'.github/workflows/pr-fast-gate.yml' }) });
  assert.equal(evidence.ok, false);
  assert.ok(evidence.errors.some(error => error.includes('WO1-C') && error.includes('G15')));
  // In-progress work remains possible once prerequisites are satisfied;
  // this gate does not pretend the stage is completed or block ordinary PRs.
  phasesData.phases.at(-1).status = 'in_progress';
  assert.equal(checkPhaseOrder({ phasesData, body:'Phase: WO1-C' }).ok, true);
  assert.equal(checkLedgerEvidence({ phasesData, ledgerText:'# test ledger', offline:true }).ok, true);
});

test('G-EVIDENCE: rejects fabricated ledger claims and mismatched run_id SHA/conclusion', () => {
  const offline = checkLedgerEvidence({ offline: true });
  assert.equal(offline.ok, true, offline.errors.join('\n'));

  const badMd = checkLedgerEvidence({
    offline: true,
    ledgerText: '| P6a | PASS (13 pass, 2 skipped) |',
  });
  assert.equal(badMd.ok, false);

  const sha = 'b'.repeat(40);
  const badApi = checkLedgerEvidence({
    offline: false,
    ledgerText: '# Clean Ledger',
    phasesData: {
      phases: [{
        id: 'WO2-A',
        status: 'done',
        evidence: [{ sha, workflow: 'cpp-native-tests.yml', run_id: 999999, conclusion: 'success' }],
      }],
    },
    fetcher: () => ({ head_sha: 'c'.repeat(40), conclusion: 'failure', status: 'completed', path: '.github/workflows/cpp-native-tests.yml' }),
  });
  assert.equal(badApi.ok, false);
  assert.ok(badApi.errors.some((e) => e.includes('head_sha mismatch')));
  assert.ok(badApi.errors.some((e) => e.includes('conclusion mismatch')));
});

test('G-GENERATED: 3-class classification (source / train-generated / synced-generated-doc) and PR matrix', () => {
  assert.equal(classifyGeneratedOutputPath('js/app.js'), GENERATED_OUTPUT_FILE_CLASS.SOURCE);
  assert.equal(classifyGeneratedOutputPath('cpp/src/decompiler/ir/ir_c_backend.cpp'), GENERATED_OUTPUT_FILE_CLASS.SOURCE);
  assert.equal(classifyGeneratedOutputPath('wasm/hex_engine.wasm'), GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED);
  assert.equal(classifyGeneratedOutputPath('js/core/hex-engine-wasm.js'), GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED);
  assert.equal(classifyGeneratedOutputPath('userscript/hex.user.template.js'), GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED);
  assert.equal(classifyGeneratedOutputPath('userscript/release-version.json'), GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED);
  assert.equal(classifyGeneratedOutputPath('docs/generated/other.json'), GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED);
  assert.equal(classifyGeneratedOutputPath('docs/generated/facts.json'), GENERATED_OUTPUT_FILE_CLASS.SYNCED_GENERATED_DOC);
  assert.equal(classifyGeneratedOutputPath('docs/generated/FACTS.md'), GENERATED_OUTPUT_FILE_CLASS.SYNCED_GENERATED_DOC);

  const coupledTrainArtifacts = [
    'wasm/hex_engine.wasm',
    'js/core/hex-engine-wasm.js',
    'userscript/hex.user.template.js',
    'userscript/release-version.json',
  ];
  const syncedDocs = ['docs/generated/facts.json', 'docs/generated/FACTS.md'];

  // 1. Source only -> allowed
  const sourceOnly = validateGeneratedOutputPr({ changedFiles: ['js/app.js'], labels: [] });
  assert.equal(sourceOnly.ok, true);
  assert.deepEqual(sourceOnly.sourceTouched, ['js/app.js']);
  assert.deepEqual(sourceOnly.generatedTouched, []);
  assert.deepEqual(sourceOnly.syncedDocsTouched, []);

  // 2. Source + synced generated docs -> allowed
  const sourcePlusSyncedDocs = validateGeneratedOutputPr({
    changedFiles: ['js/app.js', ...syncedDocs],
    labels: [],
  });
  assert.equal(sourcePlusSyncedDocs.ok, true);
  assert.deepEqual(sourcePlusSyncedDocs.sourceTouched, ['js/app.js']);
  assert.deepEqual(sourcePlusSyncedDocs.syncedDocsTouched, syncedDocs);
  assert.deepEqual(sourcePlusSyncedDocs.generatedTouched, []);

  // 3. generated-train artifacts + synced generated docs -> allowed
  const validTrainWithSyncedDocs = validateGeneratedOutputPr({
    changedFiles: [...coupledTrainArtifacts, ...syncedDocs],
    labels: ['generated-train'],
  });
  assert.equal(validTrainWithSyncedDocs.ok, true);
  assert.deepEqual(validTrainWithSyncedDocs.sourceTouched, []);
  assert.deepEqual(validTrainWithSyncedDocs.syncedDocsTouched, syncedDocs);
  assert.deepEqual(validTrainWithSyncedDocs.generatedTouched, coupledTrainArtifacts);

  // 4. generated-train artifacts + source -> rejected
  const mixed = validateGeneratedOutputPr({
    changedFiles: ['js/app.js', 'userscript/hex.user.template.js'],
    labels: ['generated-train'],
  });
  assert.equal(mixed.ok, false);
  assert.ok(mixed.errors.some((e) => e.includes('must not mix source edits')));

  const mixedFull = validateGeneratedOutputPr({
    changedFiles: ['js/app.js', ...coupledTrainArtifacts, ...syncedDocs],
    labels: ['generated-train'],
  });
  assert.equal(mixedFull.ok, false);
  assert.deepEqual(mixedFull.sourceTouched, ['js/app.js']);

  // 5. Train-only generated artifacts without generated-train label -> rejected
  const noLabel = validateGeneratedOutputPr({ changedFiles: coupledTrainArtifacts, labels: [] });
  assert.equal(noLabel.ok, false);
  assert.ok(noLabel.errors.some((e) => e.includes('without "generated-train" label')));

  // 6. Uncoupled WASM / missing coupled generated artifacts -> rejected
  for (const missing of ['js/core/hex-engine-wasm.js', 'userscript/hex.user.template.js', 'userscript/release-version.json']) {
    const partial = validateGeneratedOutputPr({
      changedFiles: coupledTrainArtifacts.filter((f) => f !== missing),
      labels: ['generated-train'],
    });
    assert.equal(partial.ok, false, `must reject wasm change missing ${missing}`);
    assert.ok(partial.errors.some((e) => e.includes(missing)));
  }
});

test('G-GENERATED: gen-facts --check strictly rejects stale or malformed facts', () => {
  const repoRoot = path.resolve('.');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-gen-facts-neg-'));
  try {
    for (const dir of ['wasm', 'cpp', 'tests', 'tools']) {
      fs.symlinkSync(path.join(repoRoot, dir), path.join(tmpRoot, dir));
    }
    const genDir = path.join(tmpRoot, 'docs/generated');
    fs.mkdirSync(genDir, { recursive: true });

    // Stale rawBytes in facts.json + stale FACTS.md
    const realJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'docs/generated/facts.json'), 'utf8'));
    realJson.wasm.rawBytes = 12345;
    fs.writeFileSync(path.join(genDir, 'facts.json'), `${JSON.stringify(realJson, null, 2)}\n`);
    fs.writeFileSync(path.join(genDir, 'FACTS.md'), '# stale facts\n');

    const staleRes = runGenFacts({ repoRoot: tmpRoot, check: true });
    assert.equal(staleRes.ok, false);
    assert.ok(staleRes.diffs.includes('docs/generated/facts.json'));
    assert.ok(staleRes.diffs.includes('docs/generated/FACTS.md'));

    // Malformed / invalid JSON in facts.json
    fs.writeFileSync(path.join(genDir, 'facts.json'), '{not-valid-json\n');
    const invalidRes = runGenFacts({ repoRoot: tmpRoot, check: true });
    assert.equal(invalidRes.ok, false);
    assert.ok(invalidRes.diffs.includes('docs/generated/facts.json'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('G-GENERATED: --check-pr fails closed on missing base ref or git diff failure', () => {
  const missingRef = collectChangedFilesFromGit({ baseRef: '' });
  assert.equal(missingRef.ok, false);
  assert.match(missingRef.error, /Missing base ref/);

  const badRef = collectChangedFilesFromGit({ baseRef: '0000000000000000000000000000000000000000' });
  assert.equal(badRef.ok, false);
  assert.match(badRef.error, /git diff --name-only/);

  const policyScript = path.resolve('tools/validation/generated-output-policy.mjs');

  const cliMissingBase = spawnSync(process.execPath, [policyScript, '--check-pr'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_BASE_REF: '', GITHUB_EVENT_NAME: 'pull_request', PR_LABELS: '' },
  });
  assert.equal(cliMissingBase.status, 1);
  assert.match(cliMissingBase.stderr, /\[G-GENERATED\] FAIL:/);

  const cliBadBase = spawnSync(process.execPath, [policyScript, '--check-pr', '--base', 'nonexistent-ref-deadbeef'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_BASE_REF: '', GITHUB_EVENT_NAME: 'pull_request', PR_LABELS: '' },
  });
  assert.equal(cliBadBase.status, 1);
  assert.match(cliBadBase.stderr, /\[G-GENERATED\] FAIL:/);

  const cliDispatchSkip = spawnSync(process.execPath, [policyScript, '--check-pr', '--base', ''], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_BASE_REF: '', GITHUB_EVENT_NAME: 'workflow_dispatch', PR_LABELS: '' },
  });
  assert.equal(cliDispatchSkip.status, 0);
  assert.match(cliDispatchSkip.stdout, /\[G-GENERATED\] SKIP:/);
});

const MAIN_SHA = 'a'.repeat(40);
const STALE_MAIN_SHA = 'b'.repeat(40);
const mainCheck = (name, id, extras = {}) => ({
  name, id, head_sha: MAIN_SHA, status: 'completed', conclusion: 'success',
  app: { id: 15368, slug: 'github-actions' }, ...extras,
});
const evaluateFreeze = (request) => evaluateRedMainFreeze({ mainSha: MAIN_SHA, ...request });

test('G-RED-FREEZE: blocks non-fix-main PR when main required checks are red', () => {
  const redRuns = [mainCheck('invariant-gates', 1, { conclusion: 'failure' })];
  const blocked = evaluateFreeze({ checkRuns: redRuns, prLabels: [] });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.failing[0].conclusion, 'failure');

  const allowed = evaluateFreeze({ checkRuns: redRuns, prLabels: ['fix-main'] });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.frozen, true);

  const green = evaluateFreeze({
    checkRuns: REQUIRED_MAIN_CHECKS.map((name, i) => mainCheck(name, i + 1)),
    prLabels: [],
  });
  assert.equal(green.ok, true);
  assert.equal(green.frozen, false);
});

test('G-RED-FREEZE: requires a successful completed newest run at the exact main SHA', () => {
  const requiredChecks = ['browser-matrix'];
  const older = mainCheck('browser-matrix', 10);
  const stale = mainCheck('browser-matrix', 99, { head_sha: STALE_MAIN_SHA });
  const read = (checkRuns, prLabels = []) => evaluateFreeze({ requiredChecks, checkRuns, prLabels });
  assert.equal(read([stale]).failing[0].conclusion, 'missing');
  assert.equal(read([stale, older]).ok, true);
  assert.equal(read([]).failing[0].conclusion, 'missing');
  for (const evidence of [
    { status: 'queued', conclusion: null },
    { status: 'in_progress', conclusion: null },
    { status: 'completed', conclusion: 'skipped' },
    { status: 'completed', conclusion: 'neutral' },
    { status: 'completed', conclusion: 'stale' },
    { status: 'completed', conclusion: null },
  ]) {
    const newer = mainCheck('browser-matrix', 11, evidence);
    assert.equal(read([newer, older, stale]).ok, false);
    assert.equal(read([older, stale, newer]).ok, false);
    assert.equal(read([older, newer, mainCheck('browser-matrix', 12)]).ok, true);
  }
  const conflicting = mainCheck('browser-matrix', 10, { conclusion: 'failure' });
  assert.equal(read([older, conflicting]).failing[0].conclusion, 'ambiguous');
  assert.equal(read([conflicting, older]).ok, false);
  assert.equal(read([older, mainCheck('browser-matrix', 0)]).ok, false);
  assert.equal(read([], ['enhancement,fix-main']).ok, false);
  assert.equal(evaluateRedMainFreeze({ checkRuns: [older], prLabels: ['fix-main'] }).ok, false);
});

test('G-RED-FREEZE: identifies GitHub Actions by app ID before choosing the latest check', () => {
  const name = 'embed-browser';
  const failed = mainCheck(name, 10, { conclusion: 'failure' });
  const passed = mainCheck(name, 11);
  const read = (checkRuns) => evaluateFreeze({ requiredChecks: [name], checkRuns });
  for (const app of [
    { id: 347564, slug: 'external-ci' },
    { id: 347564, slug: 'github-actions' },
    { slug: 'github-actions' },
    { id: '15368', slug: 'github-actions' },
    null,
  ]) {
    const unrelatedSuccess = mainCheck(name, 99, { app });
    const unrelatedFailure = { ...unrelatedSuccess, conclusion: 'failure' };
    assert.equal(read([failed, unrelatedSuccess]).failing[0].conclusion, 'failure');
    assert.equal(read([unrelatedSuccess, failed]).ok, false);
    assert.equal(read([unrelatedSuccess]).failing[0].conclusion, 'missing');
    assert.equal(read([passed, unrelatedFailure]).ok, true);
  }
  const retrying = mainCheck(name, 12, { status: 'in_progress', conclusion: null });
  assert.equal(read([passed, retrying]).failing[0].conclusion, 'in_progress');
});

test('G-RED-FREEZE: validates every pinned check-run page and rechecks the moving main ref', () => {
  const branch = 'repos/rhgrive3/hex-ida/commits/main';
  const endpoint = `repos/rhgrive3/hex-ida/commits/${MAIN_SHA}/check-runs?per_page=100&filter=all`;
  const late = mainCheck('browser-matrix', 101, { conclusion: 'failure' });
  const firstPage = {
    total_count: 101,
    check_runs: Array.from({ length: 100 }, (_, i) => mainCheck(i === 0 ? 'browser-matrix' : 'other', i + 1)),
  };
  const page2 = { total_count: 101, check_runs: [late] };
  function mock(pages, after = MAIN_SHA) {
    let refReads = 0;
    return (route, options) => {
      if (route === branch) return { sha: ++refReads === 1 ? MAIN_SHA : after };
      assert.equal(route, endpoint);
      assert.deepEqual(options, { paginate: true });
      return pages;
    };
  }
  const evidence = fetchMainCheckRuns('rhgrive3/hex-ida', 'main', mock([firstPage, page2]));
  assert.equal(evidence.checkRuns.length, 101);
  assert.equal(evaluateRedMainFreeze({ ...evidence, requiredChecks: ['browser-matrix'] }).ok, false);
  assert.throws(() => fetchMainCheckRuns('rhgrive3/hex-ida', 'main', mock([firstPage])), /incomplete/);
  assert.throws(() => fetchMainCheckRuns('rhgrive3/hex-ida', 'main', mock([firstPage, page2], STALE_MAIN_SHA)), /main moved/);
  assert.throws(() => fetchMainCheckRuns('rhgrive3/hex-ida', 'main', mock([firstPage, { ...page2, total_count: 100 }])), /changing/);
});


test('G-RED-FREEZE: tracks actual C++ native check names and treats cancelled/startup_failure as red (#9918/#9928)', () => {
  assert.ok(REQUIRED_MAIN_CHECKS.includes('Run C++20 native unit tests'));
  assert.ok(REQUIRED_MAIN_CHECKS.includes('Run C++20 native unit tests (ASan + UBSan)'));

  const cancelled = evaluateFreeze({
    checkRuns: [mainCheck('Run C++20 native unit tests', 10, { conclusion: 'cancelled' })],
    requiredChecks: ['Run C++20 native unit tests'],
    prLabels: [],
  });
  assert.equal(cancelled.ok, false);

  const startupFail = evaluateFreeze({
    checkRuns: [mainCheck('Run C++20 native unit tests (ASan + UBSan)', 11, { conclusion: 'startup_failure' })],
    requiredChecks: ['Run C++20 native unit tests (ASan + UBSan)'],
    prLabels: [],
  });
  assert.equal(startupFail.ok, false);
});

// --- History mode (CLI default): no deadlock after merges or on path filters ---
const H_RUN = (id, extras = {}) => ({ id, run_attempt: 2, status: 'completed', conclusion: 'success', head_sha: String(id).padStart(40, '0'), head_branch: 'main', event: 'push', html_url: `https://example.invalid/runs/${id}`, ...extras });
const H_JOB = (name, conclusion = 'success', extras = {}) => ({ name, status: 'completed', conclusion, html_url: 'https://example.invalid/job', ...extras });
const resolveOne = (runs, jobs, name = 'browser-matrix') => resolveMainCheckHistory({
  workflow: 'ui-regression.yml', checks: [name], runs, jobsByRunId: new Map(Object.entries(jobs).map(([id, list]) => [Number(id), list])),
})[0];
const greenHistory = () => Object.entries(REQUIRED_MAIN_WORKFLOWS).flatMap(([workflow, checks]) => checks.map((name) => ({ name, workflow, conclusion: 'success', headSha: 'a'.repeat(40), url: '' })));

test('G-RED-FREEZE history: in-flight main runs do not freeze PRs; the newest completed verdict decides', () => {
  // Newest run (just merged) still running, previous completed green -> green.
  assert.equal(resolveOne([H_RUN(3, { status: 'in_progress', conclusion: null }), H_RUN(2)], { 2: [H_JOB('browser-matrix')] }).conclusion, 'success');
  // ...previous completed red -> still red until the fix lands and completes.
  assert.equal(resolveOne([H_RUN(3, { status: 'queued', conclusion: null }), H_RUN(2, { conclusion: 'failure' })], { 2: [H_JOB('browser-matrix', 'failure')] }).conclusion, 'failure');
  // A completed newer green run supersedes an older red one, whatever the input order.
  assert.equal(resolveOne([H_RUN(1, { conclusion: 'failure' }), H_RUN(2)], { 1: [H_JOB('browser-matrix', 'failure')], 2: [H_JOB('browser-matrix')] }).conclusion, 'success');
  assert.equal(resolveOne([H_RUN(2, { conclusion: 'failure' }), H_RUN(1)], { 1: [H_JOB('browser-matrix')], 2: [H_JOB('browser-matrix', 'failure')] }).conclusion, 'failure');
});

test('G-RED-FREEZE history: superseded cancellations and skipped jobs carry no verdict; unsuperseded cancel/startup_failure are red', () => {
  assert.equal(resolveOne([H_RUN(3), H_RUN(2, { conclusion: 'cancelled' })], { 3: [H_JOB('browser-matrix')], 2: [H_JOB('browser-matrix', 'failure')] }).conclusion, 'success');
  // Run cancelled by concurrency while a newer run is in flight: aggregator `failure` is not a verdict.
  assert.equal(resolveOne([H_RUN(3, { status: 'in_progress', conclusion: null }), H_RUN(2, { conclusion: 'cancelled' }), H_RUN(1)], { 2: [H_JOB('browser-matrix', 'failure')], 1: [H_JOB('browser-matrix')] }).conclusion, 'success');
  assert.equal(resolveOne([H_RUN(2), H_RUN(1, { conclusion: 'failure' })], { 2: [H_JOB('browser-matrix', 'skipped')], 1: [H_JOB('browser-matrix', 'failure')] }).conclusion, 'failure');
  assert.equal(resolveOne([H_RUN(2, { conclusion: 'cancelled' })], { 2: [H_JOB('browser-matrix', 'cancelled')] }).conclusion, 'cancelled');
  assert.equal(resolveOne([H_RUN(2, { conclusion: 'cancelled' })], { 2: [H_JOB('browser-matrix')] }).conclusion, 'cancelled');
  assert.equal(resolveOne([H_RUN(2, { conclusion: 'startup_failure' })], { 2: [] }).conclusion, 'startup_failure');
  assert.equal(resolveOne([H_RUN(2, { conclusion: 'timed_out' })], { 2: [H_JOB('browser-matrix', 'timed_out')] }).conclusion, 'timed_out');
  // Mixed matrix conclusions: the worst one wins.
  assert.equal(resolveOne([H_RUN(2)], { 2: [H_JOB('browser-matrix'), H_JOB('browser-matrix', 'failure')] }).conclusion, 'failure');
});

test('G-RED-FREEZE history: missing, unread, ambiguous, or invalid evidence blocks (fail closed); fix-main still releases', () => {
  assert.equal(resolveOne([], {}).conclusion, 'unknown');
  assert.equal(resolveOne([H_RUN(2)], {}).conclusion, 'unknown');
  assert.equal(evaluateRedMainFreezeHistory({ evidence: greenHistory(), prLabels: [] }).ok, true);
  for (const mutate of [
    (rows) => rows.slice(1),
    (rows) => [...rows, rows[0]],
    (rows) => rows.map((row, i) => (i === 2 ? { ...row, conclusion: 'unknown' } : row)),
    (rows) => rows.map((row, i) => (i === 0 ? { ...row, workflow: 'other.yml' } : row)),
  ]) {
    const verdict = evaluateRedMainFreezeHistory({ evidence: mutate(greenHistory()), prLabels: [] });
    assert.equal(verdict.ok, false);
    assert.equal(evaluateRedMainFreezeHistory({ evidence: mutate(greenHistory()), prLabels: ['fix-main'] }).ok, true);
  }
  assert.equal(evaluateRedMainFreezeHistory({ evidence: 'nope', prLabels: ['fix-main'] }).ok, false);
  const names = Object.values(REQUIRED_MAIN_WORKFLOWS).flat().sort();
  assert.deepEqual(names, [...REQUIRED_MAIN_CHECKS].sort(), 'history and exact-sha modes must cover the same checks');
});

test('G-RED-FREEZE history: fetch reads job evidence completely and fails closed on API errors', () => {
  const runsFor = { 'ui-regression.yml': [H_RUN(5, { status: 'in_progress', conclusion: null }), H_RUN(4)] };
  const api = (route, options) => {
    const wf = route.match(/workflows\/([^/]+)\/runs/);
    if (wf) return { workflow_runs: runsFor[decodeURIComponent(wf[1])] ?? [H_RUN(9)] };
    const run = Number(route.match(/runs\/(\d+)\/attempts\/2\/jobs/)[1]);
    assert.deepEqual(options, { paginate: true });
    const all = Object.values(REQUIRED_MAIN_WORKFLOWS).flat().map((name, i) => H_JOB(name, 'success', { id: i + 1 }));
    return [{ total_count: all.length, jobs: all }].map((page) => ({ ...page, run }));
  };
  const evidence = fetchMainCheckHistory('rhgrive3/hex-ida', { api });
  assert.equal(evaluateRedMainFreezeHistory({ evidence, prLabels: [] }).ok, true);
  assert.equal(evidence.find((row) => row.name === 'browser-matrix').runId, 4);
  assert.throws(() => fetchMainCheckHistory('rhgrive3/hex-ida', { api: () => ({}) }), /invalid workflow run history/);
  assert.throws(() => fetchMainCheckHistory('rhgrive3/hex-ida', { api: (route) => (route.includes('/jobs') ? [{ total_count: 99, jobs: [H_JOB('x')] }] : { workflow_runs: [H_RUN(1)] }) }), /incomplete job evidence/);
  assert.throws(() => fetchMainCheckHistory('rhgrive3/hex-ida', { api: () => { throw new Error('boom'); } }), /boom/);
});

test('PR fast checks the candidate independently of main history', () => {
  const fast = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(fast, /G-RED-FREEZE|red-main-freeze/);
  assert.equal(fs.existsSync(new URL('../../.github/workflows/red-main-freeze-release.yml', import.meta.url)), false);
  assert.match(fast, /node tools\/validation\/phase-order\.mjs --base "\$PR_BASE_SHA"/);
  assert.match(fast, /node --test tests\/ci\/final-head-admission-controller\.test\.mjs/);
  const edits = fs.readFileSync(new URL('../../.github/workflows/pr-metadata.yml', import.meta.url), 'utf8');
  assert.match(edits, /types: \[[^\]]*\blabeled\b[^\]]*\bunlabeled\b[^\]]*\bedited\b/);
  assert.match(edits, /node tools\/validation\/phase-order\.mjs --base "\$PR_BASE_SHA"/);
  // Metadata events must not cancel code runs or re-run registry shards.
  assert.match(fast, /group: pr-fast-gate-[^\n]*'ready' \|\| 'code'/);
  assert.match(edits, /group: pr-metadata-.*head\.sha/);
  assert.doesNotMatch(edits, /registry-pr-fast:|run-registry\.mjs/);
  assert.match(fast, /registry-pr-fast:\n    name: [^\n]*\n[^\n]*\n    if: \$\{\{ github\.event\.action != 'ready_for_review' \}\}/);
});

test('Standalone main history diagnostics still distinguish failed runs and invalid input', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'red-freeze-cli-'));
  try {
    const historyFile = path.join(tmp, 'history.json');
    fs.writeFileSync(historyFile, JSON.stringify(greenHistory()));
    const ok = spawnSync(process.execPath, ['tools/validation/red-main-freeze.mjs', '--history-json', historyFile, '--labels', ''], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    fs.writeFileSync(historyFile, JSON.stringify(greenHistory().map((row, i) => (i === 0 ? { ...row, conclusion: 'failure' } : row))));
    const red = spawnSync(process.execPath, ['tools/validation/red-main-freeze.mjs', '--history-json', historyFile, '--labels', 'enhancement'], { encoding: 'utf8' });
    assert.notEqual(red.status, 0);
    const bad = spawnSync(process.execPath, ['tools/validation/red-main-freeze.mjs', '--mode', 'bogus'], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('G-SILENT: maps JS owners per Roadmap §5 and passes current per-owner baselines', () => {
  assert.equal(ownerForJsPath('js/decompiler/ida-style.js'), 'wo1');
  assert.equal(ownerForJsPath('js/pinpoint/rank-core.js'), 'wo3');
  assert.equal(ownerForJsPath('js/analysis/investigation-service.js'), 'wo4');
  assert.equal(ownerForJsPath('js/binary/macho.js'), 'wo5');
  assert.equal(ownerForJsPath('js/userscript/loader.js'), 'wo2');

  const res = checkOwnerBaselines();
  assert.equal(res.ok, true, res.failures.join('\n'));
});

const GOOD_EVIDENCE = [{ sha: 'a'.repeat(40), workflow: 'cpp-native-tests.yml', run_id: 12345, conclusion: 'success' }];

function wo1Phases(qStatus) {
  return {
    phases: [
      { id: 'WO1-R', requires: [], status: 'done', evidence: GOOD_EVIDENCE },
      { id: 'WO1-Q', requires: ['WO1-R'], status: qStatus, evidence: qStatus === 'done' ? GOOD_EVIDENCE : [] },
      { id: 'WO1-F', requires: ['WO1-Q'], status: 'pending', evidence: [] },
    ],
  };
}

test('G-ORDER path rules: glob matching and repo rule table', () => {
  assert.equal(globToRegExp('cpp/src/decompiler/**').test('cpp/src/decompiler/ir/ssa.cpp'), true);
  assert.equal(globToRegExp('cpp/src/decompiler/**').test('cpp/src/decompilerx.cpp'), false);
  assert.equal(globToRegExp('cpp/src/engine_runtime.cpp').test('cpp/src/engine_runtime.cpp'), true);
  assert.equal(globToRegExp('cpp/src/engine_runtime.cpp').test('cpp/src/engine_runtime_cpp'), false);
  assert.equal(globToRegExp('tests/*.json').test('tests/a/b.json'), false);

  const rules = loadPathRules();
  const hits = matchPathRules([
    'cpp/src/decompiler/c_emitter.cpp',
    'cpp/src/engine_runtime.cpp',
    'js/decompile.js',
    'tests/fixtures/decomp-golden/manifest.json',
    'README.md',
  ], rules);
  const byRule = Object.fromEntries(hits.map((h) => [h.rule.id, h]));
  assert.deepEqual(Object.keys(byRule).sort(), ['wo1-golden-manifest', 'wo1-production-arm64-decompiler']);
  assert.equal(byRule['wo1-production-arm64-decompiler'].rule.phase, 'WO1-F');
  assert.deepEqual(byRule['wo1-production-arm64-decompiler'].files, ['cpp/src/decompiler/c_emitter.cpp', 'cpp/src/engine_runtime.cpp', 'js/decompile.js']);
  assert.ok(byRule['wo1-production-arm64-decompiler'].rule.requires.includes('WO1-Q'));
  assert.ok(byRule['wo1-golden-manifest'].rule.requires.includes('WO1-Q'));
  assert.equal(byRule['wo1-golden-manifest'].rule.gate, 'G-GOLDEN');
});

test('G-ORDER path rules: blocks undeclared production decompiler / golden changes until WO1-Q is done', () => {
  for (const file of ['cpp/src/decompiler/c_emitter.cpp', 'cpp/src/engine_runtime.cpp', 'js/decompile.js', 'tests/fixtures/decomp-golden/manifest.json']) {
    const blocked = checkPhaseOrder({ title: 'fix: tweak', body: 'no phase line', changedFiles: [file], phasesData: wo1Phases('in_progress') });
    assert.equal(blocked.ok, false, file);
    assert.equal(blocked.declared.length, 0);
    assert.equal(blocked.implied.length, 1);
    assert.match(blocked.errors.join('\n'), /requires WO1-Q to be "done", but status is "in_progress"/);
    assert.equal(blocked.bypass, null);
  }

  const allowed = checkPhaseOrder({ body: '', changedFiles: ['cpp/src/decompiler/c_emitter.cpp'], phasesData: wo1Phases('done') });
  assert.equal(allowed.ok, true, allowed.errors.join('\n'));

  const unrelated = checkPhaseOrder({ body: '', changedFiles: ['js/ui/app.js', 'cpp/src/loader.cpp'], phasesData: wo1Phases('in_progress') });
  assert.equal(unrelated.ok, true);
  assert.equal(unrelated.implied.length, 0);

  // Evidence must be real-looking even when status is done.
  const fakeEvidence = wo1Phases('done');
  fakeEvidence.phases[1].evidence = [{ sha: 'abc', workflow: 'x.yml', run_id: 0, conclusion: 'failure' }];
  const fake = checkPhaseOrder({ body: '', changedFiles: ['js/decompile.js'], phasesData: fakeEvidence });
  assert.equal(fake.ok, false);
  assert.match(fake.errors.join('\n'), /invalid\/non-passing evidence/);
});

test('G-ORDER path rules: fix-main label or Phase-override reason bypasses, and the bypass is reported', () => {
  assert.equal(extractPhaseOverride('Summary\nPhase-override: hotfix for red main\n'), 'hotfix for red main');
  assert.equal(extractPhaseOverride('Phase-override:   \n'), null);
  assert.equal(extractPhaseOverride('no override'), null);

  const files = ['cpp/src/decompiler/c_emitter.cpp'];
  const byLabel = checkPhaseOrder({ body: '', labels: ['fix-main'], changedFiles: files, phasesData: wo1Phases('pending') });
  assert.equal(byLabel.ok, true);
  assert.equal(byLabel.bypass.by, 'label fix-main');
  assert.ok(byLabel.bypass.bypassed.length >= 1);

  const byOverride = checkPhaseOrder({ body: 'Phase-override: shadow-only IR v2 change', changedFiles: files, phasesData: wo1Phases('pending') });
  assert.equal(byOverride.ok, true);
  assert.equal(byOverride.bypass.by, 'Phase-override');
  assert.equal(byOverride.bypass.reason, 'shadow-only IR v2 change');

  const emptyOverride = checkPhaseOrder({ body: 'Phase-override:', changedFiles: files, phasesData: wo1Phases('pending') });
  assert.equal(emptyOverride.ok, false);
  assert.equal(emptyOverride.bypass, null);

  // A bypass never hides a declared phase failure.
  const declared = checkPhaseOrder({ body: 'Phase: WO1-F\nPhase-override: nope', labels: ['fix-main'], changedFiles: files, phasesData: wo1Phases('pending') });
  assert.equal(declared.ok, false);
});

test('G-ORDER / G-EVIDENCE: a phase cannot be done while one of its requires is not done', () => {
  const repoPhases = JSON.parse(fs.readFileSync(new URL('../../docs/ledger/phases.json', import.meta.url), 'utf8'));
  assert.deepEqual(checkPhaseStatusConsistency(repoPhases), []);

  const bad = {
    phases: [
      { id: 'WO2-A', requires: [], status: 'in_progress', evidence: [] },
      { id: 'WO2-B', requires: ['WO2-A'], status: 'done', evidence: GOOD_EVIDENCE },
      { id: 'WO2-C', requires: ['WO2-Z'], status: 'pending', evidence: [] },
    ],
  };
  const errs = checkPhaseStatusConsistency(bad);
  assert.equal(errs.length, 2);
  assert.match(errs[0], /WO2-B is "done" but its prerequisite WO2-A is "in_progress"/);
  assert.match(errs[1], /WO2-C requires unknown phase "WO2-Z"/);

  const order = checkPhaseOrder({ body: '', phasesData: bad });
  assert.equal(order.ok, false);
  const order2 = checkPhaseOrder({ body: 'Phase-override: x', labels: ['fix-main'], phasesData: bad });
  assert.equal(order2.ok, false, 'fix-main / Phase-override must not bypass ledger consistency');

  const ev = checkLedgerEvidence({ offline: true, ledgerText: '# clean', phasesData: bad });
  assert.equal(ev.ok, false);
  assert.ok(ev.errors.some((e) => e.includes('WO2-B is "done" but its prerequisite WO2-A')));
});

test('run-registry: shards are a disjoint, complete partition of the lane', () => {
  const lane = selectEntries({ lane: 'pr-fast' });
  assert.ok(lane.length > 0);
  const seen = new Set();
  for (let i = 1; i <= 4; i++) {
    for (const e of selectEntries({ lane: 'pr-fast', shard: `${i}/4` })) {
      assert.equal(seen.has(e.path), false, `duplicate across shards: ${e.path}`);
      seen.add(e.path);
    }
  }
  assert.equal(seen.size, lane.length);
  assert.throws(() => selectEntries({ lane: 'pr-fast', shard: '5/4' }), /Invalid shard range/);
  assert.throws(() => selectEntries({ lane: 'pr-fast', shard: '1-4' }), /Invalid --shard format/);
});

test('run-registry: known-failing reports without failing, fails once expired, timeouts fail', async () => {
  const now = new Date('2026-12-03T00:00:00Z');
  const ok = { code: 0, timedOut: false, durationMs: 1, tail: '' };
  const bad = { code: 1, timedOut: false, durationMs: 1, tail: 'boom' };
  assert.equal(classifyResult({}, ok, now).status, 'passed');
  assert.equal(classifyResult({}, bad, now).status, 'failed');
  assert.equal(classifyResult({}, { ...ok, timedOut: true }, now).status, 'failed');
  const kf = { knownFailing: { reason: 'r', owner: 'WO-2', expires: '2026-12-17' } };
  assert.equal(classifyResult(kf, bad, now).status, 'known-failing');
  assert.equal(classifyResult(kf, ok, now).status, 'xpass');
  const expired = { knownFailing: { reason: 'r', owner: 'WO-2', expires: '2026-12-02' } };
  assert.equal(classifyResult(expired, bad, now).status, 'expired-known-failing');
  assert.equal(classifyResult(expired, ok, now).status, 'expired-known-failing');
  assert.equal(classifyResult({ knownFailing: { reason: 'r' } }, bad, now).status, 'expired-known-failing');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wo2-registry-'));
  try {
    fs.mkdirSync(path.join(root, 'tests/registry'), { recursive: true });
    fs.writeFileSync(path.join(root, 'pass.mjs'), 'process.exit(0);\n');
    fs.writeFileSync(path.join(root, 'fail.mjs'), 'console.error("first error line"); process.exit(1);\n');
    fs.writeFileSync(path.join(root, 'hang.mjs'), 'setInterval(() => {}, 1000);\n');
    const reg = (tests) => fs.writeFileSync(path.join(root, 'tests/registry/t.json'), JSON.stringify({ owner: 'WO-2', tests }));

    reg([
      { path: 'pass.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'fail.mjs', runner: 'node-script', lane: 'pr-fast', knownFailing: { reason: 'r', owner: 'WO-2', expires: '2026-12-17' } },
      { path: 'needs.mjs', runner: 'node-script', lane: 'pr-fast', needs: ['fixtures:large'] },
      { path: 'other-lane.mjs', runner: 'node-script', lane: 'nightly' },
    ]);
    const green = await runRegistry({ repoRoot: root, lane: 'pr-fast', jobs: 2, now });
    assert.equal(green.selected, 3);
    assert.equal(green.passed, 1);
    assert.equal(green.knownFailing, 1);
    assert.equal(green.skipped, 1);
    assert.equal(green.failed, 0);

    const later = await runRegistry({ repoRoot: root, lane: 'pr-fast', jobs: 2, now: new Date('2026-12-18T00:00:00Z') });
    assert.equal(later.failed, 1);
    assert.equal(later.expiredKnownFailing, 1);

    reg([
      { path: 'fail.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'hang.mjs', runner: 'node-script', lane: 'pr-fast', timeoutMs: 1500 },
      { path: 'x.mjs', runner: 'bogus', lane: 'pr-fast' },
    ]);
    const red = await runRegistry({ repoRoot: root, lane: 'pr-fast', jobs: 3, now });
    assert.equal(red.failed, 3);
    const byPath = Object.fromEntries(red.details.map((d) => [d.path, d]));
    assert.match(byPath['fail.mjs'].tail, /first error line/);
    assert.match(byPath['hang.mjs'].reason, /timeout/);
    assert.match(byPath['x.mjs'].reason, /unknown runner/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CI wiring: registry lanes, online G-EVIDENCE and path-based G-ORDER are invoked by workflows', () => {
  const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const fast = read('.github/workflows/pr-fast-gate.yml');
  assert.match(fast, /run-registry\.mjs --lane pr-fast --shard/);
  assert.match(fast, /actions: read/);
  assert.match(fast, /node tools\/validation\/ledger-evidence\.mjs\s*$/m);
  assert.match(fast, /GH_TOKEN is empty/);
  assert.match(fast, /phase-order\.mjs --base/);

  const reg = read('.github/workflows/test-registry.yml');
  const full = read('.github/actions/registry-full/action.yml');
  assert.match(full, /run-registry\.mjs --lane pr-full --shard/);
  for (const workflow of [fast, reg]) assert.match(workflow, /uses: \.\/\.github\/actions\/registry-full/);
  assert.match(reg, /run-registry\.mjs --lane nightly/);
  assert.match(reg, /schedule:/);
  assert.match(reg, /workflow_dispatch:/);
  assert.match(fast, /^  pull_request:[\s\S]*?^  pr-full:[\s\S]*?name: registry pr-full/m);
  assert.doesNotMatch(reg, /^  pull_request:/m);
});

test('G-STRENGTH: strips comments and detects t.skip / { skip: "..." } (#9920)', () => {
  const commented = analyzeTestFileStrength(
    'tests/example.test.mjs',
    '// assert.equal(1, 2);\n/* test.skip("ignored"); */\nassert.ok(true);',
  );
  assert.equal(commented.assertions, 1);
  assert.equal(commented.weakenings, 0);

  const tSkip = analyzeTestFileStrength('tests/example.test.mjs', "test('x', (t) => { t.skip('later'); });");
  assert.equal(tSkip.weakenings, 1);

  const optSkip = analyzeTestFileStrength('tests/example.test.mjs', "test('x', { skip: 'temporary' }, () => {});");
  assert.equal(optSkip.weakenings, 1);
});

test('G-RED-FREEZE: tracks actual C++ native check names and treats cancelled/startup_failure as red (#9918/#9928)', () => {
  assert.ok(REQUIRED_MAIN_CHECKS.includes('Run C++20 native unit tests'));
  assert.ok(REQUIRED_MAIN_CHECKS.includes('Run C++20 native unit tests (ASan + UBSan)'));

  const cancelled = evaluateFreeze({
    checkRuns: [mainCheck('Run C++20 native unit tests', 10, { conclusion: 'cancelled' })],
    requiredChecks: ['Run C++20 native unit tests'],
    prLabels: [],
  });
  assert.equal(cancelled.ok, false);

  const startupFail = evaluateFreeze({
    checkRuns: [mainCheck('Run C++20 native unit tests (ASan + UBSan)', 11, { conclusion: 'startup_failure' })],
    requiredChecks: ['Run C++20 native unit tests (ASan + UBSan)'],
    prLabels: [],
  });
  assert.equal(startupFail.ok, false);
});

test('G-GENERATED CLI: fails closed when --base is empty or git diff fails (#9918/#9928)', () => {
  const emptyBase = spawnSync(process.execPath, ['tools/validation/generated-output-policy.mjs', '--check-pr', '--base', ''], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_BASE_REF: '' },
  });
  assert.notEqual(emptyBase.status, 0);

  const badBase = spawnSync(process.execPath, ['tools/validation/generated-output-policy.mjs', '--check-pr', '--base', 'nonexistent-ref-999999'], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_BASE_REF: '' },
  });
  assert.notEqual(badBase.status, 0);
});

test('CI wiring: source and label/edit events pass --base to assert-strength (#9918/#9928)', () => {
  const fast = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const edits = fs.readFileSync(new URL('../../.github/workflows/pr-metadata.yml', import.meta.url), 'utf8');
  assert.match(edits, /types:\s*\[[^\]]*\blabeled\b[^\]]*\bunlabeled\b[^\]]*\bedited\b/);
  assert.match(edits, /assert-strength\.mjs --base/);
  assert.match(fast, /assert-strength\.mjs --base/);
});

test('WO-2 lane1: nodeFlags allowlist fails closed and userscript-build wiring stays intact', async () => {
  assert.ok(Array.isArray(ALLOWED_NODE_FLAGS));
  assert.equal(Object.isFrozen(ALLOWED_NODE_FLAGS), true);
  assert.ok(ALLOWED_NODE_FLAGS.includes('--experimental-vm-modules'));
  assert.equal(ALLOWED_NODE_FLAGS.includes('--eval'), false);
  assert.throws(() => { ALLOWED_NODE_FLAGS.push('--eval'); }, TypeError);
  assert.deepEqual(
    commandForEntry({ path: 'tests/auth/worker-entry-harness.mjs', runner: 'node-script', nodeFlags: ['--experimental-vm-modules'] }).args,
    ['--experimental-vm-modules', 'tests/auth/worker-entry-harness.mjs'],
  );
  assert.deepEqual(
    commandForEntry({ path: 'tests/example.test.mjs', runner: 'node-test', nodeFlags: ['--experimental-vm-modules'] }).args,
    ['--experimental-vm-modules', '--test', 'tests/example.test.mjs'],
  );
  for (const bad of [['--eval'], [], ['--experimental-vm-modules', '--experimental-vm-modules'], '--experimental-vm-modules']) {
    assert.throws(
      () => commandForEntry({ path: 'tests/x.mjs', runner: 'node-script', nodeFlags: bad }),
      /disallowed nodeFlags/,
    );
  }
  assert.throws(
    () => commandForEntry({ path: 'cpp/tests/x_native.cpp', runner: 'cpp-native', nodeFlags: ['--experimental-vm-modules'] }),
    /only supported for node runners/,
  );

  // checkTestRegistry rejects unknown/duplicate/empty/non-array/non-node nodeFlags,
  // and runRegistry({ batch: true }) preserves nodeFlags instead of batching them away.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-nodeflags-'));
  try {
    fs.mkdirSync(path.join(tmp, 'tests/registry'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'tests/sample.test.mjs'), 'import assert from "node:assert"; assert.ok(true);\n');
    const writeReg = (tests) => fs.writeFileSync(
      path.join(tmp, 'tests/registry/test.json'),
      JSON.stringify({ owner: 'TEST', tests }),
    );
    writeReg([{ path: 'tests/sample.test.mjs', runner: 'node-test', lane: 'pr-fast', nodeFlags: ['--eval'] }]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, false);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /disallowed nodeFlags/);

    writeReg([{ path: 'tests/sample.test.mjs', runner: 'node-test', lane: 'pr-fast', nodeFlags: ['--experimental-vm-modules', '--experimental-vm-modules'] }]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, false);

    writeReg([{ path: 'tests/sample.test.mjs', runner: 'node-test', lane: 'pr-fast', nodeFlags: [] }]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, false);

    writeReg([{ path: 'tests/sample.test.mjs', runner: 'cpp-native', lane: 'cpp-native', nodeFlags: ['--experimental-vm-modules'] }]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, false);

    writeReg([{ path: 'tests/sample.test.mjs', runner: 'node-test', lane: 'pr-fast', nodeFlags: ['--experimental-vm-modules'] }]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, true);

    // Force real chunking (2 plain files in 1 chunk) and verify nodeFlags entry stays unbatched with flag preserved.
    fs.writeFileSync(
      path.join(tmp, 'tests/flag.test.mjs'),
      'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("flag", () => { assert.ok(process.execArgv.includes("--experimental-vm-modules")); });\n',
    );
    fs.writeFileSync(
      path.join(tmp, 'tests/plain.test.mjs'),
      'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("plain", () => { assert.ok(true); });\n',
    );
    fs.writeFileSync(
      path.join(tmp, 'tests/plain2.test.mjs'),
      'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("plain2", () => { assert.ok(true); });\n',
    );
    writeReg([
      { path: 'tests/flag.test.mjs', runner: 'node-test', lane: 'pr-fast', nodeFlags: ['--experimental-vm-modules'] },
      { path: 'tests/plain.test.mjs', runner: 'node-test', lane: 'pr-fast' },
      { path: 'tests/plain2.test.mjs', runner: 'node-test', lane: 'pr-fast' },
    ]);
    const prevTestCtx = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    let runRes;
    let badRun;
    try {
      runRes = await runRegistry({ repoRoot: tmp, lane: 'pr-fast', batch: true, batchChunkFiles: 2, jobs: 1, timeoutMs: 15_000 });
      assert.equal(runRes.failed, 0);
      assert.equal(runRes.passed, 3);
      assert.ok(runRes.batching.chunks >= 1, `expected batching chunk, got ${JSON.stringify(runRes.batching)}`);
      assert.equal(runRes.batching.batchedPass, 2);
      assert.equal(runRes.batching.rerun, 0);

      // Invalid nodeFlags (e.g. []) must be excluded from batching and fail its entry without aborting the lane.
      writeReg([
        { path: 'tests/plain.test.mjs', runner: 'node-test', lane: 'pr-fast', nodeFlags: [] },
        { path: 'tests/plain2.test.mjs', runner: 'node-test', lane: 'pr-fast' },
      ]);
      badRun = await runRegistry({ repoRoot: tmp, lane: 'pr-fast', batch: true, batchChunkFiles: 2, jobs: 1, timeoutMs: 15_000 });
    } finally {
      if (prevTestCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = prevTestCtx;
    }
    assert.equal(badRun.failed, 1);
    assert.equal(badRun.passed, 1);
    assert.match(badRun.details.find((d) => d.path === 'tests/plain.test.mjs')?.reason || '', /disallowed nodeFlags/);

    // userscript-build checkNeeds fails closed until both build outputs exist.
    assert.deepEqual(checkNeeds(['userscript-build'], tmp), { ok: false, reason: 'SKIP[needs:userscript-build]' });
    fs.mkdirSync(path.join(tmp, '.runtime-build'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.runtime-build/runtime-secrets.js'), '');
    assert.deepEqual(checkNeeds(['userscript-build'], tmp), { ok: false, reason: 'SKIP[needs:userscript-build]' });
    fs.writeFileSync(path.join(tmp, '.runtime-build/standard-runtime.metafile.json'), '{}');
    assert.deepEqual(checkNeeds(['userscript-build'], tmp), { ok: true, reason: null });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const hostWf = fs.readFileSync(new URL('../../.github/workflows/userscript-host.yml', import.meta.url), 'utf8');
  const buildIdx = hostWf.indexOf('npm run userscript:build');
  const hostIdx = hostWf.indexOf('node tests/userscript-host.mjs');
  const acceptIdx = hostWf.indexOf('node tests/auth/build-acceptance.mjs');
  assert.ok(buildIdx >= 0 && hostIdx > buildIdx && acceptIdx > buildIdx, 'userscript:build must run before userscript-host.mjs and build-acceptance.mjs');

  const prSection = hostWf.slice(hostWf.indexOf('  pull_request:'), hostWf.indexOf('  push:'));
  const pushSection = hostWf.slice(hostWf.indexOf('  push:'), hostWf.indexOf('  workflow_dispatch:'));
  for (const requiredPath of [
    "'js/auth/**'",
    "'scripts/auth-build-policy.mjs'",
    "'scripts/userscript-publication.mjs'",
    "'tests/auth/build-acceptance.mjs'",
    "'tests/userscript-host.mjs'",
  ]) {
    assert.ok(prSection.includes(requiredPath), `pull_request.paths missing ${requiredPath}`);
    assert.ok(pushSection.includes(requiredPath), `push.paths missing ${requiredPath}`);
  }
});

test('WO-2 lane1: suiteHost validation fails closed and preserves expired knownFailing checks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-suitehost-'));
  try {
    fs.mkdirSync(path.join(tmp, 'tests/registry'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tests/group'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'tests/group/host.mjs'), '// host\nawait import(\'./sub.test.mjs\');\n');
    fs.writeFileSync(path.join(tmp, 'tests/group/sub.test.mjs'), 'import assert from "node:assert"; assert.ok(true);\n');
    fs.writeFileSync(path.join(tmp, 'tests/group/other.mjs'), '// import("./sub.test.mjs");\n');
    fs.writeFileSync(path.join(tmp, 'tests/other.mjs'), 'await import("./group/sub.test.mjs");\n');
    const writeReg = (tests) => fs.writeFileSync(
      path.join(tmp, 'tests/registry/test.json'),
      JSON.stringify({ owner: 'TEST', tests }),
    );

    // Reject commented-out fake import and string-literal spoofed import
    writeReg([
      { path: 'tests/group/other.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/other.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /does not import/);

    fs.writeFileSync(path.join(tmp, 'tests/group/spoof.mjs'), 'const s = "from \'./sub.test.mjs\'";\nconst t = `import("./sub.test.mjs")`;\nconsole.log(s, t);\n');
    writeReg([
      { path: 'tests/group/spoof.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/spoof.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /does not import/);

    // Three separate ASI statements are not an import declaration.
    const spoof = path.join(tmp, 'tests/group/spoof.mjs');
    fs.writeFileSync(spoof, "const foo = 1, from = 1; foo\nfrom\n'./sub.test.mjs';");
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /does not import/);
    fs.writeFileSync(spoof, "export * from './sub.test.mjs';");
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, true);
    fs.writeFileSync(spoof, "import './sub.test.mjs'; const =");
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /cannot parse/);

    // Accept real bare side-effect import even after a string containing // or /*
    fs.writeFileSync(path.join(tmp, 'tests/group/bare.mjs'), 'const u = "https://example.com/*x*/";\nimport "./sub.test.mjs";\nconsole.log(u);\n');
    writeReg([
      { path: 'tests/group/bare.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/bare.mjs' },
    ]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, true);

    // Accept real imports after regex literals containing quotes/char classes or division operators
    fs.writeFileSync(
      path.join(tmp, 'tests/group/regexhost.mjs'),
      'const q = /"/.test("x");\nconst cc = /[\\/\x27"]/.test("y");\nlet count = 6;\nconst obj = { n: 4 };\nconst ratio = count++ / 2; // Don\'t round.\nconst propRatio = obj.n / 2; // Don\'t drop.\nconst numRatio = 10 / 2;\nawait import("./sub.test.mjs");\nconsole.log(q, cc, ratio, propRatio, numRatio);\n',
    );
    writeReg([
      { path: 'tests/group/regexhost.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/regexhost.mjs' },
    ]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, true);

    // Reject knownFailing host and mismatched needs
    writeReg([
      {
        path: 'tests/group/host.mjs',
        runner: 'node-script',
        lane: 'pr-fast',
        knownFailing: { reason: 'broken host', owner: 'TEST', expires: '2099-01-01' },
      },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /cannot be marked knownFailing/);

    writeReg([
      { path: 'tests/group/host.mjs', runner: 'node-script', lane: 'pr-fast', needs: ['clang'] },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /needs must match/);

    // Reject cross-directory host
    writeReg([
      { path: 'tests/other.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/other.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /same directory/);

    // Reject lane mismatch
    writeReg([
      { path: 'tests/group/host.mjs', runner: 'node-script', lane: 'pr-full' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /must match/);

    // Reject unregistered host
    writeReg([
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /must exist and be registered/);

    // Reject self-reference and non-node-script runner
    writeReg([
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/sub.test.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /different/);
    writeReg([
      { path: 'tests/group/host.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-test', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /only supported for runner/);

    // Reject chained suiteHost
    fs.writeFileSync(path.join(tmp, 'tests/group/leaf.mjs'), 'await import("./host.mjs");\n');
    writeReg([
      { path: 'tests/group/leaf.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
      { path: 'tests/group/host.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/leaf.mjs' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
    ]);
    assert.match(checkTestRegistry({ repoRoot: tmp }).invalidEntries.join('\n'), /cannot chain/);

    // Valid suiteHost passes checkTestRegistry and skips sub-module while running host.
    writeReg([
      { path: 'tests/group/host.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/group/sub.test.mjs', runner: 'node-script', lane: 'pr-fast', suiteHost: 'tests/group/host.mjs' },
    ]);
    assert.equal(checkTestRegistry({ repoRoot: tmp }).ok, true);
    const runRes = await runRegistry({ repoRoot: tmp, lane: 'pr-fast', jobs: 1, timeoutMs: 15_000 });
    assert.equal(runRes.failed, 0);
    assert.equal(runRes.passed, 1);
    assert.equal(runRes.skipped, 1);
    assert.equal(runRes.details.find((d) => d.path === 'tests/group/sub.test.mjs')?.reason, 'SKIP[suiteHost:tests/group/host.mjs]');

    // Expired knownFailing must still fail even when suiteHost is set.
    writeReg([
      { path: 'tests/group/host.mjs', runner: 'node-script', lane: 'pr-fast' },
      {
        path: 'tests/group/sub.test.mjs',
        runner: 'node-script',
        lane: 'pr-fast',
        suiteHost: 'tests/group/host.mjs',
        knownFailing: { reason: 'old', owner: 'TEST', expires: '2020-01-01' },
      },
    ]);
    const expRes = await runRegistry({ repoRoot: tmp, lane: 'pr-fast', jobs: 1, timeoutMs: 15_000 });
    assert.equal(expRes.expiredKnownFailing, 1);
    assert.equal(expRes.failed, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('registry keeps A7 on clean source at the projected commit and rejects stale checkouts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-a7-'));
  const repoRoot = path.join(root, 'shard');
  const sourceRoot = path.join(root, 'source');
  const proofs = ['tests/stage2/a7-cross-target-real-fixtures.test.mjs', 'tests/stage2/a7-lldb-real-fixture.test.mjs'];
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    fs.mkdirSync(path.join(repoRoot, 'tests/stage2'), { recursive: true });
    git('init', '-q');
    git('config', 'user.name', 'registry test');
    git('config', 'user.email', 'registry@example.invalid');
    const check = (projected) => `import fs from 'node:fs'; process.exitCode = Number(fs.existsSync('projection') !== ${projected});`;
    for (const proof of proofs) fs.writeFileSync(path.join(repoRoot, proof), check(false));
    fs.writeFileSync(path.join(repoRoot, 'ordinary.mjs'), check(true));
    git('add', '.');
    git('commit', '-qm', 'source');
    git('worktree', 'add', '--detach', sourceRoot, 'HEAD');
    fs.writeFileSync(path.join(repoRoot, 'projection'), 'ephemeral');
    const registries = [{ tests: [...proofs, 'ordinary.mjs'].map((p) => ({ path: p, runner: 'node-script', lane: 'pr-fast' })) }];
    const run = () => runRegistry({ repoRoot, sourceRoot, registries, lane: 'pr-fast' });
    assert.equal((await run()).passed, 3);
    git('add', 'projection');
    git('commit', '-qm', 'different head');
    const stale = await run();
    assert.equal(stale.failed, 2);
    for (const proof of proofs) assert.match(stale.details.find((d) => d.path === proof).reason, /HEAD differs/);
    fs.rmSync(sourceRoot, { recursive: true });
    assert.equal((await run()).failed, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const fast = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  assert.match(fast, /llvm-18 lldb-18 qemu-user gcc-aarch64-linux-gnu libc6-dev-arm64-cross/);
  assert.match(fast, /git worktree add --detach "\$source_root" HEAD[\s\S]*HEX_REGISTRY_SOURCE_ROOT=[\s\S]*Restore exact-head ephemeral registry projection/);
  assert.match(fast, /qemu-aarch64 -L \/usr\/aarch64-linux-gnu/);
});

test('#10079: WO-3 self-test arguments reach the two real merge scripts', () => {
  const registry = JSON.parse(fs.readFileSync(new URL('../registry/wo3.json', import.meta.url), 'utf8'));
  for (const file of ['tests/accuracy-merge.mjs', 'tests/accuracy-pseudoc-shard-merge.mjs']) {
    const entry = registry.tests.find(e => e.path === file);
    assert.equal(entry.lane, 'pr-full');
    assert.equal(entry.knownFailing, undefined);
    const { cmd, args } = commandForEntry(entry);
    assert.deepEqual(args, [file, '--self-test']);
    const result = spawnSync(cmd, args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /regression passed/);
    for (const invalid of [[], '--self-test', ['--help'], ['--self-test', '--self-test'], ['--self-test', 'extra']]) {
      assert.throws(() => commandForEntry({ ...entry, args: invalid }), /script arguments/);
    }
    assert.throws(() => commandForEntry({ ...entry, runner: 'node-test' }), /script arguments/);
    assert.throws(() => commandForEntry({ ...entry, path: 'tests/other.mjs' }), /script arguments/);
  }
});

test('REG-UI-ENGINE-PATHS (#10171): a push that only replaces the engine runs the UI regression', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/ui-regression.yml', import.meta.url), 'utf8');
  const push = workflow.slice(workflow.indexOf('  push:'), workflow.indexOf('  workflow_dispatch:'));
  for (const path of ['wasm/**', 'js/core/hex-engine-wasm.js']) assert.ok(push.includes(`- '${path}'`), path);
});

test('REG-OWNER-COUNT rejects invalid allowances and refuses to publish an empty scan', t => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-count-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repoRoot, 'tools/validation'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'js'));
  const source = path.join(repoRoot, 'js/app.js');
  fs.writeFileSync(source, 'try { f(); } catch {}');
  checkOwnerBaselines({ repoRoot, update: true });
  const file = path.join(repoRoot, 'tools/validation/silent-catch-baseline.wo5.json');
  const original = fs.readFileSync(file, 'utf8');
  const base = JSON.parse(original);
  assert.equal(base.total, 1);
  assert.equal(checkOwnerBaselines({ repoRoot }).ok, true);
  for (const bad of [{ total: 'oops' }, { files: { 'js/app.js': 'oops' } }, { owner: 'WO1' }, { total: 2 }]) {
    fs.writeFileSync(file, JSON.stringify({ ...base, ...bad }));
    assert.equal(checkOwnerBaselines({ repoRoot }).ok, false, JSON.stringify(bad));
  }
  fs.writeFileSync(file, original);
  fs.unlinkSync(source);
  assert.throws(() => checkOwnerBaselines({ repoRoot, update: true }), /no .*files/i);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('REG-STRENGTH-DIFF rejects an unreadable base instead of assuming no migration credits', () => {
  const result = spawnSync(process.execPath, ['tools/validation/assert-strength.mjs', '--base', '0'.repeat(40)], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /git diff failed/);
});

test('REG-STRENGTH-COUNT rejects missing files and malformed assertion and weakening counts', t => {
  const file = 'tests/a.test.mjs';
  const current = { [file]: { assertions: 1, weakenings: 0 } };
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'strength-count-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repoRoot, 'tools/validation'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'tools/validation/assert-strength-baseline.json'), '{}');
  assert.equal(checkAssertStrength({ repoRoot, current }).ok, false);
  assert.equal(checkAssertStrength({ baseline: current, current }).ok, true);
  for (const field of ['assertions', 'weakenings']) {
    const baseline = { [file]: { ...current[file], [field]: 'oops' } };
    const result = checkAssertStrength({ baseline, current });
    assert.equal(result.ok, false);
    assert.match(result.regressions.join('\n'), /invalid.*a\.test\.mjs/i);
  }
});

function gateRepo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'validation-git-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => {
    const res = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git('init', '-q');
  // The copied strength CLI parses migration calls with the installed compiler.
  fs.appendFileSync(path.join(cwd, '.git/info/exclude'), '\n/node_modules\n');
  fs.symlinkSync(path.resolve('node_modules'), path.join(cwd, 'node_modules'), 'junction');
  const put = (file, value) => {
    fs.mkdirSync(path.join(cwd, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const commit = message => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const helper = 'tools/validation/pr-merge-base.mjs';
  put(helper, fs.readFileSync(helper, 'utf8'));
  const gate = (name, ...args) => {
    const file = 'tools/validation/' + name + '.mjs';
    put(file, fs.readFileSync(file, 'utf8'));
    return spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8' });
  };
  return { cwd, git, put, commit, gate };
}

test('REG-GENERATED-RENAME tracks both sides when a train artifact is moved into source', t => {
  const { cwd, git } = gateRepo(t);
  git('config', 'diff.renames', 'true');
  fs.writeFileSync(path.join(cwd, 'MANIFEST.json'), '{}');
  git('add', 'MANIFEST.json');
  git('commit', '-qm', 'base');
  const baseRef = git('rev-parse', 'HEAD');
  git('mv', 'MANIFEST.json', 'source.json');
  git('commit', '-qm', 'rename');
  const diff = collectChangedFilesFromGit({ cwd, baseRef });
  assert.equal(diff.ok, true);
  assert.deepEqual(diff.changedFiles, ['MANIFEST.json', 'source.json']);
  assert.equal(validateGeneratedOutputPr({ changedFiles: diff.changedFiles }).ok, false);
});

test('REG-GIT-PATH a literal backslash in a Git filename cannot turn source into a train artifact', t => {
  const { cwd, put, commit, gate } = gateRepo(t);
  const check = base => gate('generated-output-policy', '--check-pr', '--base', base, '--labels', 'generated-train');
  put('tools/validation/generated-output-policy.mjs', fs.readFileSync('tools/validation/generated-output-policy.mjs', 'utf8'));
  put('MANIFEST.json', '{}');
  const base = commit('base');
  put('MANIFEST.json', '{"v":1}');
  put('docs/generated/ordinary-source.mjs', 'export const generated = 1;');
  commit('train');
  assert.equal(check(base).status, 0);
  const name = 'docs\\generated\\ordinary-source.mjs';
  assert.equal(classifyGeneratedOutputPath(name), GENERATED_OUTPUT_FILE_CLASS.TRAIN_GENERATED);
  assert.equal(isGeneratedGitArtifactPath(name), false);
  assert.equal(isGeneratedGitArtifactPath('docs/generated/ordinary-source.mjs'), true);
  put(name, 'export const source = 1;');
  commit('literal backslashes');
  const diff = collectChangedFilesFromGit({ cwd, baseRef: base });
  assert.ok(diff.changedFiles.includes(name));
  const result = check(base);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(name), result.stderr);
  assert.deepEqual(validateGeneratedOutputPr({ changedFiles: diff.changedFiles, labels: ['generated-train'] }).sourceTouched, [name]);
});

test('REG-GOLDEN-BASE the merge-base manifest anchors the before size', t => {
  const { git, put, commit, gate } = gateRepo(t);
  const manifest = n => put('tests/fixtures/decomp-golden/manifest.json', { functions: [{ output_bytes: n }] });
  const metrics = totalBytes => ({ totalBytes, clangPass: 1, undeclaredNames: 0 });
  manifest(10000);
  const common = commit('common');
  manifest(8000);
  const upstream = commit('advance base independently');
  git('checkout', '-q', '--detach', common);
  const check = (before, after) => {
    manifest(after);
    put('tests/fixtures/decomp-golden/CHANGE.json', { before: metrics(before), after: metrics(after) });
    commit('candidate');
    return gate('golden-rebaseline-gate', '--base', upstream);
  };
  const fabricated = check(8000, 8000);
  assert.equal(fabricated.status, 1);
  assert.match(fabricated.stderr, /before\.totalBytes.*10000/);
  assert.match(check(10000, 8000).stderr, /dropped by 20/);
  const allowed = check(10000, 9500);
  assert.equal(allowed.status, 0, allowed.stderr);
});

test('REG-STRENGTH-BASE removing a baseline row cannot hide an assertion drop', t => {
  const { git, put, commit, gate } = gateRepo(t);
  const file = 'tests/a.test.mjs';
  const other = 'tests/b.test.mjs';
  const baseline = 'tools/validation/assert-strength-baseline.json';
  const row = { assertions: 1, weakenings: 0 };
  put(file, 'assert.ok(a);');
  put(other, 'assert.ok(b);');
  put(baseline, { schemaVersion: 1, files: { [file]: row, [other]: row } });
  const common = commit('common');
  put(baseline, { schemaVersion: 1, files: { [other]: row } });
  const upstream = commit('independently removed row');
  git('checkout', '-q', '--detach', common);
  put(file, '// removed');
  put(baseline, { schemaVersion: 1, files: { [other]: row } });
  commit('drop row and assertion');
  const check = () => gate('assert-strength', '--base', upstream);
  const dropped = check();
  assert.equal(dropped.status, 1);
  assert.match(dropped.stderr, /a\.test\.mjs: assertions dropped 1 -> 0/);
  put(other, 'assert.ok(b);\nassert.ok(a); // MIGRATED-FROM: tests/a.test.mjs:1');
  commit('restore assertion in another file');
  const migrated = check();
  assert.equal(migrated.status, 0, migrated.stderr);
});

function strengthRepo(t, count = 1) {
  const fixture = gateRepo(t);
  const { put, commit } = fixture;
  const source = 'tests/a.test.mjs';
  const destination = 'tests/b.test.mjs';
  const baseline = 'tools/validation/assert-strength-baseline.json';
  const kept = { [destination]: { assertions: 1, weakenings: 0 } };
  put(source, Array.from({ length: count }, (_, i) => 'assert.ok(a' + i + ');').join('\n'));
  put(destination, 'assert.ok(b);');
  put(baseline, { schemaVersion: 1, files: { ...kept, [source]: { assertions: count, weakenings: 0 } } });
  const base = commit('original assertions');
  put(baseline, { schemaVersion: 1, files: kept });
  put(source, '// removed');
  return { ...fixture, source, destination, base };
}

test('REG-STRENGTH-DEST self-credit, comments, strings and unscanned files cannot replace an assertion', t => {
  const { source, destination, put, commit, base, gate } = strengthRepo(t);
  const marker = '// MIGRATED-FROM: ' + source + ':1';
  const check = () => gate('assert-strength', '--base', base);
  put(source, marker);
  commit('self credit');
  assert.equal(check().status, 1);
  put(source, '// removed');
  put('tests/notes.md', 'assert.ok(a0); ' + marker);
  put(destination, ['assert.ok(b);', marker, '// assert.ok(a0); ' + marker,
    '"assert.ok(a0);"; ' + marker, '/*', 'assert.ok(a0); ' + marker, '*/'].join('\n'));
  commit('markers without executable tests');
  assert.equal(check().status, 1);
  put(destination, 'assert.ok(b); ' + marker);
  put('tests/notes.md', 'notes');
  commit('annotate an unchanged assertion');
  assert.equal(check().status, 1);
  put(destination, ['assert.ok(b);', marker, 'assert.ok(a0);'].join('\n'));
  commit('real destination');
  assert.equal(check().status, 0);
});

test('REG-STRENGTH-UNIQUE two migration markers cannot spend the same added assertion twice', t => {
  const { source, destination, put, commit, base, gate } = strengthRepo(t, 2);
  const marker = line => '// MIGRATED-FROM: ' + source + ':' + line;
  put(destination, ['assert.ok(b);', marker(1), 'assert.ok(a0); ' + marker(2)].join('\n'));
  commit('duplicate destination');
  const duplicate = gate('assert-strength', '--base', base);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /MIGRATED-FROM credits: 1/);
  put(destination, ['assert.ok(b);', 'assert.ok(a0); ' + marker(1), 'assert.ok(a1); ' + marker(2)].join('\n'));
  commit('distinct destinations');
  const valid = gate('assert-strength', '--base', base);
  assert.equal(valid.status, 0, valid.stderr);
});

test('REG-STRENGTH-PR an empty --base in a PR must resolve the target branch or fail', t => {
  const { cwd, commit, git, base, gate } = strengthRepo(t);
  commit('drop assertion and row');
  const validBase = gate('assert-strength', '--base', base);
  assert.equal(validBase.status, 1);
  const check = ref => spawnSync(process.execPath, ['tools/validation/assert-strength.mjs', '--base', ''], {
    cwd, encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_BASE_REF: ref },
  });
  assert.equal(check('').status, 1);
  git('update-ref', 'refs/remotes/origin/main', base);
  const fallback = check('main');
  assert.equal(fallback.status, 1);
  assert.match(fallback.stderr, /a\.test\.mjs: assertions dropped/);
  git('update-ref', 'refs/remotes/origin/clean', git('rev-parse', 'HEAD'));
  assert.equal(check('clean').status, 0);
});

test('REG-PR-CRISS-CROSS rejects competing merge bases but accepts a unique ancestor', t => {
  const { git, commit, gate, put } = gateRepo(t);
  put('tools/validation/assert-strength-baseline.json', { schemaVersion: 1, files: {
    'tests/a.test.mjs': { assertions: 1, weakenings: 0 },
  } });
  put('tests/a.test.mjs', 'assert.ok(a);');
  const common = commit('root');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const make = (label, ...parents) => git('commit-tree', tree, '-m', label, ...parents.flatMap(id => ['-p', id]));
  const a = make('a', common), b = make('b', common);
  const left = make('left', a, b), right = make('right', b, a);
  git('checkout', '--detach', '-q', left);
  assert.deepEqual(git('merge-base', '--all', left, right).split('\n').sort(), [a, b].sort());
  for (const name of ['assert-strength', 'golden-rebaseline-gate']) {
    const conflict = gate(name, '--base', right);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /exactly one merge base/);
    const valid = gate(name, '--base', a);
    assert.equal(valid.status, 0, valid.stderr);
  }
});

test('REG-STRENGTH-SOURCE only removed source calls can be spent, once per span', t => {
  const { source, destination, put, commit, gate } = strengthRepo(t, 3);
  put(source, 'assert.ok(a0);\nassert.ok(a1);\nassert.ok(a2);\n// comment');
  put('tools/validation/assert-strength-baseline.json', { files: {
    [source]: { assertions: 3, weakenings: 0 }, [destination]: { assertions: 1, weakenings: 0 },
  } });
  const base = commit('three source calls');
  put(source, 'assert.ok(a2);');
  const attempt = line => {
    put(destination, 'assert.ok(b);\nassert.ok(a0); // MIGRATED-FROM: ' + source + ':1\n' +
      'assert.ok(a1); // MIGRATED-FROM: ' + source + ':' + line);
    commit('marker ' + line);
    return gate('assert-strength', '--base', base);
  };
  for (const line of [999, 4, 3, 1]) {
    const invalid = attempt(line);
    assert.equal(invalid.status, 1, 'accepted line ' + line);
    assert.match(invalid.stderr, /MIGRATED-FROM credits: 1/);
  }
  const valid = attempt(2);
  assert.equal(valid.status, 0, valid.stderr);
});

test('REG-STRENGTH-CALL declarations and retained assertions cannot earn migration credits', t => {
  const { source, destination, put, commit, gate, base } = strengthRepo(t);
  const marker = ' // MIGRATED-FROM: ' + source + ':1';
  const attempt = code => {
    put(destination, code);
    commit('candidate destination');
    return gate('assert-strength', '--base', base);
  };
  for (const code of [
    'assert.ok(b);\nfunction assert() {}' + marker,
    'assert.ok(b);' + marker + '\nassert.ok(c);',
    'assert.ok(c);\nassert.ok ( b );' + marker,
    'assert.ok(b);\nclass Fake { assert() {} }' + marker,
  ]) {
    const invalid = attempt(code);
    assert.equal(invalid.status, 1, code);
    assert.match(invalid.stderr, /MIGRATED-FROM credits: 0/);
  }
  const valid = attempt('assert.ok(b);\nassert.ok(a0);' + marker);
  assert.equal(valid.status, 0, valid.stderr);
});

test('REG-STRENGTH-PATH handles quoted Git paths and multiline assertion calls', t => {
  const { source, destination, put, commit, gate, base, git } = strengthRepo(t);
  git('config', 'core.quotePath', 'true');
  const marker = '// MIGRATED-FROM: ' + source + ':1';
  const japanese = 'tests/日本語.test.mjs';
  for (const [file, code] of [[japanese, 'assert.ok(a0);'], [destination, 'assert.ok\n(a0);'], [japanese, 'assert.ok\n(a0);']]) {
    put(japanese, '');
    put(destination, 'assert.ok(b);');
    put(file, (file === destination ? 'assert.ok(b);\n' : '') + marker + '\n' + code);
    commit('real moved call');
    const result = gate('assert-strength', '--base', base);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('REG-STRENGTH-SOURCE deleted calls cannot be claimed twice across destination files', t => {
  const { cwd, source, destination, put, commit, gate, base } = strengthRepo(t, 2);
  fs.unlinkSync(path.join(cwd, source));
  put(destination, 'assert.ok(b);\nassert.ok(a0); // MIGRATED-FROM: ' + source + ':1');
  for (const line of [1, 2]) {
    put('tests/second.test.mjs', 'assert.ok(a1); // MIGRATED-FROM: ' + source + ':' + line);
    commit('second destination ' + line);
    const result = gate('assert-strength', '--base', base);
    assert.equal(result.status, line === 1 ? 1 : 0, result.stderr);
    if (line === 1) assert.match(result.stderr, /deleted with 2 assertions .*credits: 1/);
  }
});

function migrationCase(t, original = 'assert.ok(a);', existing = 'assert.ok(b);', source = 'tests/a.test.mjs', count = 1) {
  const fixture = gateRepo(t);
  const { put, commit, gate, cwd } = fixture;
  const destination = 'tests/b.test.mjs';
  const baseline = 'tools/validation/assert-strength-baseline.json';
  const kept = { [destination]: { assertions: existing.includes('(') ? 1 : 0, weakenings: 0 } };
  put(source, original);
  put(destination, existing);
  put(baseline, { files: { ...kept, [source]: { assertions: count, weakenings: 0 } } });
  const base = commit('migration base');
  fs.unlinkSync(path.join(cwd, source));
  put(baseline, { files: kept });
  const marker = '// MIGRATED-FROM: ' + source + ':1';
  const check = () => gate('assert-strength', '--base', base);
  const attempt = (code, expected, file = destination) => {
    put(file, code);
    commit('candidate assertion');
    const result = check();
    assert.equal(result.status, expected, code + '\n' + result.stderr);
    if (expected) assert.match(result.stderr, /deleted with .* assertions/);
  };
  return { ...fixture, marker, check, attempt, source, destination, baseline };
}

test('REG-STRENGTH-IDENTITY redundant parentheses and trivia cannot disguise a retained call', t => {
  const { attempt, marker } = migrationCase(t);
  attempt('assert.ok((b)); ' + marker + '\nassert.ok(c);', 1);
  attempt('(assert.ok)(/* note */ ((b))); ' + marker + '\nassert.ok(c);', 1);
  attempt('assert.ok(b);\nassert.ok((a)); ' + marker, 0);
  const literal = migrationCase(t, 'assert.ok("a b");', 'assert.ok("ab");');
  literal.attempt('assert.ok("a b"); ' + literal.marker + '\nassert.ok("ab");', 0);
});

test('REG-STRENGTH-TERMINAL requires executable macro calls and completed expect matchers', t => {
  const native = migrationCase(t);
  const file = 'cpp/tests/move_native.cpp';
  native.attempt('void CHECK(int); ' + native.marker, 1, file);
  native.attempt('void f(){ void CHECK(int); ' + native.marker + '\n}', 1, file);
  native.attempt('void f(){ CHECK(a); ' + native.marker + '\n}', 0, file);
  const { attempt, marker } = migrationCase(t, 'expect(a).toBe(true);');
  attempt('assert.ok(b);\nexpect(a); ' + marker, 1);
  attempt('assert.ok(b);\nexpect(a).not; ' + marker, 1);
  attempt('assert.ok(b);\nexpect(a)\n.not.toBe(false); ' + marker, 0);
});

test('REG-STRENGTH-SNAPSHOT committed tests and baseline determine PR evidence', t => {
  const { put, commit, check, marker, destination, baseline } = migrationCase(t);
  put(destination, 'assert.ok(b);\nconst unrelated=1;');
  commit('uncredited deletion');
  assert.equal(check().status, 1);
  put(destination, 'assert.ok(b);\nassert.ok(a); ' + marker);
  assert.equal(check().status, 1);
  commit('committed migration');
  assert.equal(check().status, 0);
  put(baseline, { files: {} });
  put(destination, '// local edit');
  assert.equal(check().status, 0);
});

test('REG-STRENGTH-TOKEN parses exact positive lines and resolves spaces or colons in changed paths', t => {
  const { attempt, marker } = migrationCase(t);
  for (const suffix of ['.5', 'e3', ':2']) attempt('assert.ok(b);\nassert.ok(a); ' + marker + suffix, 1);
  for (const path of ['tests/a file.test.mjs', 'tests/a:colon.test.mjs']) {
    const valid = migrationCase(t, 'assert.ok(a);', 'assert.ok(b);', path);
    valid.attempt('assert.ok(b);\nassert.ok(a); ' + valid.marker, 0);
  }
});

test('REG-STRENGTH-INTERSECT includes changed call tails and real template interpolation comments', t => {
  const tail = migrationCase(t, 'assert.ok(a);', 'assert.ok\n');
  tail.attempt('assert.ok\n(a); ' + tail.marker, 0);
  const { attempt, marker } = migrationCase(t);
  attempt('assert.ok(b);\nconst s = `raw ' + marker + '\nassert.ok(a);`;', 1);
  attempt('assert.ok(b);\nconst s = `value ${\n' + marker + '\nassert.ok(a)\n}`;', 0);
});

test('REG-STRENGTH-SAMELINE spends two distinct calls on one source line independently', t => {
  const { attempt, marker } = migrationCase(t, 'assert.ok(a); assert.ok(c);', 'assert.ok(b);', undefined, 2);
  attempt('assert.ok(b);\nassert.ok(a); ' + marker, 1);
  attempt('assert.ok(b);\nassert.ok(a); ' + marker + '\nassert.ok(c); ' + marker, 0);
});

test('REG-STRENGTH-ACTIVE requires supported matchers and active native macro statements', t => {
  const { attempt, marker } = migrationCase(t);
  attempt('assert.ok(b);\nexpect(a).toString(); ' + marker, 1);
  attempt('assert.ok(b);\nexpect(a).toInvented(); ' + marker, 1);
  attempt('assert.ok(b);\nexpect(a).toBeTruthy(); ' + marker, 0);
});

test('REG-STRENGTH-ACTIVE native disabled code cannot repay a deleted assertion', t => {
  const { attempt, marker } = migrationCase(t);
  const native = 'cpp/tests/active_native.cpp';
  attempt('#if 0\nvoid f(){ CHECK(a); ' + marker + '\n}\n#endif', 1, native);
  attempt('void f(){\n#if 0\nCHECK(a); ' + marker + '\n#endif\n}', 1, native);
  attempt('void f(){ if (true) CHECK(a); ' + marker + '\n}', 0, native);
});

test('REG-STRENGTH-ELIGIBLE same-file strings and unfinished expectations cannot satisfy the live floor', t => {
  for (const [original, replacement] of [
    ['assert.ok(a);', 'const note = "assert.ok(a)";'],
    ['expect(a).toBe(true);', 'expect(a);'],
    ['assert.ok(a);', 'function assert() {}'],
  ]) {
    const { source, put, commit, check } = migrationCase(t, original);
    put(source, replacement);
    commit('lost real call');
    const invalid = check();
    assert.equal(invalid.status, 1, replacement);
    assert.match(invalid.stderr, /eligible assertions dropped/);
    put(source, 'assert.ok(c);');
    commit('real call restored');
    assert.equal(check().status, 0);
  }
});

test('REG-STRENGTH-RETAINED optional calls and redundant native parentheses retain identity', t => {
  const js = migrationCase(t);
  js.attempt('assert.ok?.(b); ' + js.marker + '\nassert.ok(c);', 1);
  js.attempt('assert.ok?.(b);\nassert.ok(c); ' + js.marker, 0);
});

test('REG-STRENGTH-RETAINED native grouping cannot buy another credit', t => {
  const { put, commit, gate, cwd } = gateRepo(t);
  const src = 'tests/a.test.mjs', dest = 'cpp/tests/move_native.cpp';
  const row = { assertions: 1, weakenings: 0 };
  put('tools/validation/assert-strength-baseline.json', { files: { [src]: row, [dest]: row } });
  put(src, 'assert.ok(a);');
  put(dest, 'void f(){ CHECK(b); }');
  const base = commit('before migration');
  fs.unlinkSync(path.join(cwd, src));
  put(dest, 'void f(){ CHECK((b)); // MIGRATED-FROM: tests/a.test.mjs:1\nCHECK(c); }');
  commit('mark retained call');
  assert.equal(gate('assert-strength', '--base', base).status, 1);
  put(dest, 'void f(){ CHECK((b)); CHECK(c); // MIGRATED-FROM: tests/a.test.mjs:1\n}');
  commit('mark added call');
  assert.equal(gate('assert-strength', '--base', base).status, 0);
});

test('REG-STRENGTH-LONGEST resolves a source path containing colon, digits and a space', t => {
  const { attempt, marker } = migrationCase(t, 'assert.ok(a);', 'assert.ok(b);', 'tests/a:1 strange.test.mjs');
  attempt('assert.ok(b);\nassert.ok(a); ' + marker, 0);
  attempt('assert.ok(b);\nassert.ok(a); ' + marker + '.5', 1);
});

test('REG-GOLDEN-COMMIT unstaged manifest and CHANGE cannot replace committed evidence', t => {
  const { cwd, put, commit, gate } = gateRepo(t);
  const dir = 'tests/fixtures/decomp-golden/';
  const metrics = totalBytes => ({ totalBytes, clangPass: 1, undeclaredNames: 0 });
  const write = bytes => {
    put(dir + 'manifest.json', { functions: [{ output_bytes: bytes }] });
    put(dir + 'CHANGE.json', { before: metrics(10000), after: metrics(bytes) });
  };
  write(10000);
  const base = commit('initial');
  const check = () => gate('golden-rebaseline-gate', '--base', base);
  write(8000);
  commit('20 percent drop');
  assert.equal(check().status, 1);
  write(9500);
  assert.equal(check().status, 1);
  commit('5 percent drop');
  write(8000);
  assert.equal(check().status, 0);
  write(9500);
  fs.unlinkSync(path.join(cwd, dir + 'CHANGE.json'));
  commit('deleted evidence');
  write(9500);
  assert.equal(check().status, 1);
});

test('REG-PR-PIN moving HEAD after comparison creation cannot change candidate evidence', async t => {
  const { prComparison } = await import('../../tools/validation/pr-merge-base.mjs');
  const { cwd, put, commit } = gateRepo(t);
  put('data.json', { n: 10000 });
  const base = commit('base');
  put('data.json', { n: 8000 });
  const head = commit('candidate');
  const comparison = prComparison(cwd, base);
  put('data.json', { n: 9500 });
  put('later.json', {});
  commit('later commit');
  assert.equal(comparison.head, head);
  assert.deepEqual(comparison.candidateJson('data.json'), { n: 8000 });
  assert.deepEqual(comparison.originalJson('data.json'), { n: 10000 });
  assert.equal(comparison.diff(['--name-only'], ['.']).trim(), 'data.json');
  assert.throws(() => comparison.candidateJson('later.json'));
});

test('REG-STRENGTH-METHODS inherited methods cannot earn migration credits', t => {
  const { attempt, marker } = migrationCase(t);
  for (const fake of ['assert.toString(false)', 't.assert.valueOf()', 'assert.constructor(false)', 'assert.unknown(a)']) {
    attempt('assert.ok(b);\n' + fake + '; ' + marker, 1);
  }
  attempt('assert.ok(b);\nt.assert.strictEqual(a, true); ' + marker, 0);
  attempt('assert.ok(b);\nassert.deepStrictEqual(a, true); ' + marker, 0);
});

test('REG-STRENGTH-METHODS same-file eligible counts reject inherited methods', t => {
  const { source, put, commit, check } = migrationCase(t);
  for (const [code, status] of [['assert.toString(false);', 1], ['t.assert.toString(false);', 1], ['assert.ok(a);', 0]]) {
    put(source, code);
    commit('replace method');
    const result = check();
    assert.equal(result.status, status, code + result.stderr);
    if (status) assert.match(result.stderr, /eligible assertions dropped/);
  }
});

test('REG-STRENGTH-SPLICE continued preprocessor conditions preserve physical probe lines', t => {
  const { attempt, marker } = migrationCase(t);
  const file = 'cpp/tests/continued_native.cpp';
  const body = 'void f(){ CHECK(a); ' + marker + '\n}\n#endif';
  attempt('#if 1 \\\n&& 0\n' + body, 1, file);
  attempt('#if 0 \\\n|| 1\n' + body, 0, file);
  attempt('#if 0 \\\r\n|| 1\r\n' + body, 0, file);
});

test('REG-STRENGTH-EXPANSION only active nonempty local macro expansions earn credit', t => {
  const { attempt, marker } = migrationCase(t);
  const file = 'cpp/tests/local_native.cpp';
  const body = '\nvoid f(){ CHECK(true); ' + marker + '\n}';
  for (const replacement of ['((void)0)', '', 'do {} while (0)', '(void)(x)', 'EMPTY(x)']) {
    attempt('#define EMPTY(x)\n#define CHECK(x) ' + replacement + body, 1, file);
  }
  attempt('#define CHECK(x) \\\n  do { if (!(x)) abort(); } while (0)' + body, 0, file);
  attempt('#define CHECK(x) assert(x)' + body, 0, file);
  attempt(body, 0, file);
});

test('REG-STRENGTH-RAW literal text cannot open a directive or provide a marker', t => {
  const { attempt, marker } = migrationCase(t);
  const file = 'cpp/tests/literals_native.cpp';
  const real = 'void f(){ CHECK(a); ' + marker + '\n}';
  attempt('const char* s = R"(\n#if 0\n)";\n' + real, 0, file);
  attempt('void f(){ const char* s = R"tag(" ; CHECK(b); ")tag"; ' + marker + '\n}', 1, file);
  attempt("#if 'a' == 'b'\n" + real + '\n#endif', 1, file);
  const raw = [
    'const char* s = R"tag(before " // embedded quote',
    '#if 0', 'void fake(){ CHECK(b); ' + marker, '}', ')tag";',
    '/* block\n#if 0\n*/', '// #if 0', 'const char hash = \'#\';',
    'const char* line = "escaped \\" #if 0";',
  ].join('\n');
  attempt(raw + '\nvoid f(){ CHECK(a); }', 1, file);
  attempt(raw + '\n' + real, 0, file);
});

test('REG-STRENGTH-PHYSICAL continued statements use the physical macro token lines', t => {
  for (const newline of ['\n', '\r\n']) {
    const file = 'cpp/tests/continued_native.cpp';
    const { attempt, source } = migrationCase(t, [
      '#define CHECK(x) assert(x)', 'void f() { \\', '/* prefix */ CHECK(true);', '}',
    ].join(newline), 'assert.ok(b);', file);
    const moved = 'assert.ok(b);\nassert.ok(a); // MIGRATED-FROM: ' + source + ':';
    attempt(moved + '2', 1);
    attempt(moved + '3', 0);
  }
  const { attempt, marker } = migrationCase(t);
  const file = 'cpp/tests/end_native.cpp';
  attempt('void f(){ CHECK(a); \\\nint other = 0; ' + marker + '\n}', 1, file);
  attempt('void f(){ CHECK(\\\na); ' + marker + '\n}', 0, file);
});

test('REG-STRENGTH-DISCARD void casts and pure comparisons cannot replace assertions', t => {
  const { attempt, marker } = migrationCase(t);
  const file = 'cpp/tests/discard_native.cpp';
  const body = '\nvoid f(int a, int b){ CHECK(a == b); ' + marker + '\n}';
  attempt('#define CHECK(x) (void)(x)' + body, 1, file);
  attempt('#define CHECK(x) ((x) ? (void)0 : abort())' + body, 0, file);
  attempt('#define CHECK(x) do { if (!(x)) fail(); } while (0)' + body, 0, file);
});

test('REG-STRENGTH-RAW-SPLICE raw delimiters cannot be assembled across physical lines', () => {
  const source = 'cpp/tests/raw_native.cpp', destination = 'tests/moved.test.mjs';
  const diff = ['D', source, 'A', destination, ''].join('\0');
  for (const newline of ['\n', '\r\n']) {
    for (const prefix of ['', 'u8', 'u', 'U', 'L']) {
      const before = [
        'void g() { CHECK(true); }',
        'const auto* s = ' + prefix + 'R"tag(', ')ta\\', 'g"', '#if 0', ')tag";',
        'void f() { \\', 'CHECK(true);', '}',
      ].join(newline);
      const credits = line => collectMigratedCreditsFromDiff(diff, file => file === source
        ? { before, after: '', patch: '@@ -1,9 +0,0 @@' }
        : { before: '', after: 'assert.ok(true); // MIGRATED-FROM: ' + source + ':' + line, patch: '@@ -0,0 +1 @@' });
      assert.equal(credits(8).get(source), 1, before);
      assert.equal(credits(7).has(source), false, before);
    }
  }
});

test('REG-STRENGTH-RAW-DEFINE losing a check after a multiline raw token is a regression', t => {
  const body = '\nvoid verify(bool);\nvoid f(){ CHECK(true); }';
  const { source, put, commit, check } = migrationCase(t,
    '#define CHECK(x) ((void)R"tag(a\\\nb)tag", verify(x))' + body, 'assert.ok(b);', 'cpp/tests/raw_define_native.cpp');
  put(source, '#define CHECK(x) (void)(x)' + body);
  commit('drop verification after raw string');
  const result = check();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /eligible assertions dropped 1 -> 0/);
});

test('REG-STRENGTH-RAW-DEFINE keep every replacement suffix and subsequent physical markers', () => {
  checkMacroCredits([
    ['((void)u8R"tag(a\\\r\nb)tag", (void)R"(\n#if 0\n)", verify(x))', true],
    ['((void)R"(\nverify(x)\n)", (void)(x))', false],
    ['((void)R"(a\nb)", verify(x))', true],
  ]);
});

test('REG-STRENGTH-UNEVALUATED sizeof and type queries never run the apparent failure path', () => {
  checkMacroCredits([
    ['(void)sizeof((x) || (abort(), false))', false],
    ['(void)decltype((x) || (abort(), false)){}', false],
    ['(void)alignof(decltype((x) || (abort(), false)))', false],
    ['(void)((x) || (abort(), false))', true],
    ['((void)sizeof(++a), verify(x))', true],
  ]);
});

test('REG-STRENGTH-UNEVALUATED noexcept suppresses only its own operand', () => {
  checkMacroCredits([
    ['static_cast<void>(noexcept((x) || (abort(), false)))', false],
    ['static_cast<void>((x) || (abort(), false))', true],
    ['static_cast<void>((noexcept(verify(x)), verify(x)))', true],
  ]);
});

test('REG-STRENGTH-DISCARD recognizes whole expansions across wrappers and nested operands', () => {
  checkMacroCredits([
    ['(void)x', false], ['((void)(((x) && (a != b))))', false],
    ['do { static_cast<void>((x) || a < b); } while (0)', false],
    ['do { (void)(x); } while (0)', false], ['(x)', false],
    ['((a + b) * 2 >= b)', false], ['a', false], ['123', false],
    ['assert(x)', true], ['do { if (!(x)) fail(); } while (0)', true],
    ['((x) ? (void)0 : abort())', true], ['(void)0, verify(x)', true],
  ]);
});

test('REG-STRENGTH-VOID-EFFECTS comma chains of discarded values have no effect', () => {
  checkMacroCredits([
    ['((void)(x), (void)0)', false],
    ['do { { (void)(x); static_cast<void>(x); } } while (0)', false],
    ['((void)(x), (void)0, (void)(x))', false],
    ['do { (void)(x); verify(x); } while (false)', true],
  ]);
});

test('REG-STRENGTH-VOID-EFFECTS a C-style cast preserves a conditional failure', () => {
  checkMacroCredits([
    ['(void)((x) || (abort(), false))', true],
    ['(void)((x) ? 0 : throw 1)', true],
    ['(void)((x) || ++a)', true],
    ['(void)((x) || (a = 1))', true],
  ]);
});

test('REG-STRENGTH-VOID-EFFECTS a static cast preserves a conditional failure', () => {
  checkMacroCredits([
    ['static_cast<void>((x) || (abort(), false))', true],
    ['static_cast<void>(((void)(x), (void)0))', false],
    ['static_cast<void>(((void)(x), verify(x)))', true],
  ]);
});

function checkMacroCredits(cases) {
  const destination = 'cpp/tests/wrappers_native.cpp';
  const sources = cases.map((_, i) => 'tests/source' + i + '.test.mjs');
  const after = cases.map(([replacement], i) => [
    '#define CHECK(x) ' + replacement,
    'void f' + i + '(int a, int b){ CHECK(a == b); // MIGRATED-FROM: ' + sources[i] + ':1',
    '}', '#undef CHECK',
  ].join('\n')).join('\n');
  const diff = [...sources.flatMap(file => ['D', file]), 'A', destination, ''].join('\0');
  const credits = collectMigratedCreditsFromDiff(diff, file => file === destination
    ? { before: '', after, patch: '@@ -0,0 +1,' + after.split('\n').length + ' @@' }
    : { before: 'assert.ok(a);', after: '', patch: '@@ -1 +0,0 @@' });
  for (const [i, [replacement, expected]] of cases.entries()) {
    assert.equal(credits.get(sources[i]) ?? 0, Number(expected), replacement);
  }
}

test('PR #10308: C-tool registry and compilations agree on a single available compiler', async t => {
  const { availableCCompilers, requireCCompilers } = await import('../../tools/ci/c-compilers.mjs');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-cc-tools-'));
  t.after(() => fs.rmSync(bin, { recursive:true, force:true }));
  const env = { ...process.env, PATH:bin, CC:'' };
  for (const [name, want] of [[null, []], ['cc', ['cc']], ['gcc', ['gcc']], ['clang', ['clang', 'gcc']]]) {
    if (name) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n[ "$1" = --version ]\n', { mode:0o700 });
    assert.deepEqual(availableCCompilers(env), want);
  }
  const command = ['--input-type=module', '-e', `import {checkNeeds} from ${JSON.stringify(new URL('../../tools/validation/run-registry.mjs', import.meta.url))}; console.log(JSON.stringify(checkNeeds(['c-compiler'])));`];
  const check = ({ PATH, CC }) => spawnSync(process.execPath, command, { env:{ ...env, PATH, CC }, encoding:'utf8' });
  const missing = check({ PATH:path.join(bin, 'empty'), CC:'' });
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout), { ok:false, reason:'SKIP[needs:c-compiler]' });
  const invalid = check({ PATH:bin, CC:'missing' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Configured C compiler unavailable: missing/);
  assert.deepEqual(requireCCompilers({ ...env, CC:'cc' }), ['cc']);
  assert.throws(() => requireCCompilers({ ...env, CC:'missing' }), /C compiler required: missing/);
  for (const [reg, name] of [['wo1', 'tests/decompiler/practical-faithful-tu.test.mjs'],
    ['common', 'tests/reg-ir-v2-unk-symbol-name.test.mjs'],
    ['common', 'tests/wasm-ir-v2-unk-globals.test.mjs'], ['wo4', 'tests/claude-review-agent-e.test.mjs']]) {
    const registry = JSON.parse(fs.readFileSync(new URL('../registry/' + reg + '.json', import.meta.url), 'utf8'));
    const entry=registry.tests.find(row => row.path === name);
    assert.ok(entry,name);
    // These are mixed suites. Keep the independently executable checks
    // scheduled without C tools; requireCCompilers above still fails the
    // compiler-specific oracle rather than claiming it passed.
    assert.equal(entry.needs?.includes('c-compiler') ?? false,false,name);
  }
});

test('REG-REGISTRY-NEEDS: malformed prerequisites cannot turn into a passing or skipped test', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-needs-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tests/registry'), { recursive: true });
  const declared = [undefined, [], ['node'], ['fixtures:large'], ['playwrigth'], 'clang', null, false,
    ['fixtures:large', 'misspelled'], [3]];
  const entries = declared.map((needs, i) => {
    const name = 'tests/entry-' + i + '.test.mjs';
    fs.writeFileSync(path.join(root, name), "import { writeFileSync } from 'node:fs'; writeFileSync('ran-" + i + "', 'yes');");
    return { path: name, runner: 'node-script', lane: 'pr-fast', needs };
  });
  fs.writeFileSync(path.join(root, 'tests/registry/check.json'), JSON.stringify({ tests: entries }));
  const inventory = checkTestRegistry({ repoRoot: root });
  assert.equal(inventory.ok, false);
  assert.equal(inventory.invalidEntries.length, 6);
  for (const entry of entries.slice(4)) {
    assert.ok(inventory.invalidEntries.some(error => error.includes(entry.path) && error.includes('needs')));
  }
  {
    const result = await runRegistry({ repoRoot: root, lane: 'pr-fast', jobs: 2 });
    assert.equal(result.failed, 6);
    assert.equal(result.passed, 3);
    assert.equal(result.skipped, 1);
    for (let i = 0; i < entries.length; i++) assert.equal(fs.existsSync(path.join(root, 'ran-' + i)), i < 3);
  }
});


// #10308: compiler oracles live beside independent JS/native checks in
// these mixed suites. A missing C compiler must fail the dependent oracle
// explicitly rather than silently skip the entire file at registry preflight.
test('#10308 mixed compiler oracle suites keep independent checks scheduled', () => {
  const mixed = {
    common:['reg-ir-v2-unk-symbol-name','c2-c3-c5-c6-regressions','deep-audit-r16','deep-audit-r19',
      'deep-audit-wasm-10swarm','w-port-regressions','wasm-ir-v2-unk-globals'].map(n=>`tests/${n}.test.mjs`),
    wo1:['decompile-engine-field','ir-shadow-gate','practical-faithful-tu','wasm-first-migration'].map(n=>`tests/decompiler/${n}.test.mjs`),
    wo4:['tests/claude-review-agent-e.test.mjs'],
    wo5:['tests/swift-abi-ir.test.mjs'],
  };
  for (const [owner, paths] of Object.entries(mixed)) {
    const json = JSON.parse(fs.readFileSync(new URL(`../registry/${owner}.json`,import.meta.url),'utf8'));
    for (const path of paths) {
      const entry = json.tests.find(row=>row.path === path);
      assert.ok(entry,path);
      assert.ok(!entry.needs?.includes('c-compiler') && !entry.needs?.includes('clang'),path);
    }
  }
});


test('#10308 compiler-free mixed suites execute independent tests without passing the C oracle', () => {
  const env = { ...process.env, PATH:'', CC:'' };
  delete env.NODE_TEST_CONTEXT;
  const files = ['tests/decompiler/practical-faithful-tu.test.mjs',
    'tests/reg-ir-v2-unk-symbol-name.test.mjs'];
  const run = pattern => spawnSync(process.execPath,['--test','--test-reporter=tap',
    '--test-name-pattern='+pattern,...files], { cwd:new URL('../../',import.meta.url), env,
      encoding:'utf8', timeout:30000 });
  const js = run('existing contract: undefined goto label|ignores strings, comments, and C/libc keywords');
  assert.equal(js.status,0,js.stderr+js.stdout);
  assert.match(js.stdout,/# pass 2\b/);
  const dependent = run('emits C11 warning-free|preserve the WASM global backing');
  assert.equal(dependent.status,1,dependent.stderr+dependent.stdout);
  assert.match(dependent.stdout,/C compiler required/);
  assert.match(dependent.stdout,/# fail 2\b/);
});
