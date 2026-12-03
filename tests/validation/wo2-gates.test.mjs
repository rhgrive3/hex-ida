import assert from 'node:assert/strict';
import test from 'node:test';
import { checkTestRegistry } from '../../tools/validation/test-registry-check.mjs';
import { analyzeTestFileStrength, checkAssertStrength, collectMigratedCreditsFromDiff } from '../../tools/validation/assert-strength.mjs';
import { checkPhaseOrder, extractDeclaredPhases } from '../../tools/validation/phase-order.mjs';
import { checkLedgerEvidence } from '../../tools/validation/ledger-evidence.mjs';
import { validateGeneratedOutputPr } from '../../tools/validation/generated-output-policy.mjs';
import { evaluateRedMainFreeze } from '../../tools/validation/red-main-freeze.mjs';
import { checkOwnerBaselines, ownerForJsPath } from '../../tools/validation/silent-catch-owners.mjs';
import { isKnownFailingExpired } from '../../tools/validation/run-registry.mjs';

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

  const diff = [
    '+// MIGRATED-FROM: tests/foo.test.mjs:10',
    '+// MIGRATED-FROM: tests/foo.test.mjs:20',
    '+// MIGRATED-FROM: tests/foo.test.mjs:30',
    '+// MIGRATED-FROM: tests/foo.test.mjs:40',
  ].join('\n');
  const credits = collectMigratedCreditsFromDiff(diff);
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

test('G-GENERATED: enforces generated-train label, no mixed source edits, and coupled WASM outputs', () => {
  const noLabel = validateGeneratedOutputPr({ changedFiles: ['wasm/hex_engine.wasm'], labels: [] });
  assert.equal(noLabel.ok, false);

  const mixed = validateGeneratedOutputPr({
    changedFiles: ['js/app.js', 'userscript/hex.user.template.js'],
    labels: ['generated-train'],
  });
  assert.equal(mixed.ok, false);

  const uncoupled = validateGeneratedOutputPr({
    changedFiles: ['wasm/hex_engine.wasm'],
    labels: ['generated-train'],
  });
  assert.equal(uncoupled.ok, false);

  const validTrain = validateGeneratedOutputPr({
    changedFiles: [
      'wasm/hex_engine.wasm',
      'js/core/hex-engine-wasm.js',
      'userscript/hex.user.template.js',
      'userscript/release-version.json',
    ],
    labels: ['generated-train'],
  });
  assert.equal(validTrain.ok, true);
});

test('G-RED-FREEZE: blocks non-fix-main PR when main required checks are red', () => {
  const redRuns = [{ id: 1, name: 'invariant-gates', conclusion: 'failure', html_url: 'https://example.invalid/1' }];
  const blocked = evaluateRedMainFreeze({ checkRuns: redRuns, prLabels: [] });
  assert.equal(blocked.ok, false);

  const allowed = evaluateRedMainFreeze({ checkRuns: redRuns, prLabels: ['fix-main'] });
  assert.equal(allowed.ok, true);

  const green = evaluateRedMainFreeze({ checkRuns: [{ id: 2, name: 'invariant-gates', conclusion: 'success' }], prLabels: [] });
  assert.equal(green.ok, true);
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
