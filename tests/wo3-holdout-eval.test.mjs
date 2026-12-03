import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeFactFromCandidateRate,
  evaluateLeaveOneBinaryOut,
  writeWo3Report,
} from '../tools/pinpoint/evaluate-wo3.mjs';

test('WO-3 L3: leave-one-binary-out holdout split, fact_from_candidate_rate, ablation, and report output', () => {
  const records = [
    {
      binary: 'AppA',
      goal: 'hp',
      candidates: [
        { id: 'fn1', isPositive: true, evidence: [{ code: 'fn-string-ref' }, { code: 'fn-callee-match' }] },
        { id: 'fn2', isPositive: false, evidence: [{ code: 'fn-store-observed' }] },
      ],
    },
    {
      binary: 'AppB',
      goal: 'hp',
      candidates: [
        { id: 'fn3', isPositive: true, evidence: [{ code: 'fn-string-ref' }, { code: 'fn-callee-match' }] },
        { id: 'fn4', isPositive: false, evidence: [{ code: 'fn-store-observed' }] },
      ],
    },
    {
      binary: 'AppC',
      goal: 'hp',
      candidates: [
        { id: 'fn5', isPositive: true, evidence: [{ code: 'fn-string-ref' }] },
        { id: 'fn6', isPositive: false, evidence: [{ code: 'fn-store-observed' }] },
      ],
    },
  ];

  // Clean outputs: candidate edges are emitted as inference (id: false) -> rate === 0
  const cleanOutputs = [
    { edgeKind: 'direct', code: 'fn-callee-match', evidenceKind: 'fact', id: true },
    { edgeKind: 'objc-selector-name', code: 'fn-callee-candidate', evidenceKind: 'inference', id: false },
    { edgeKind: 'vtable-slot', code: 'fn-callee-candidate', evidenceKind: 'inference', id: false },
  ];
  const cleanRate = computeFactFromCandidateRate(cleanOutputs);
  assert.equal(cleanRate.candidateDerived, 2);
  assert.equal(cleanRate.misclassifiedAsFact, 0);
  assert.equal(cleanRate.rate, 0);

  // Misclassified output: candidate edge emitted as fact -> rate > 0
  const dirtyRate = computeFactFromCandidateRate([
    { edgeKind: 'objc-selector-name', code: 'fn-callee-match', evidenceKind: 'fact', id: true },
  ]);
  assert.equal(dirtyRate.misclassifiedAsFact, 1);
  assert.equal(dirtyRate.rate, 1);

  const report = evaluateLeaveOneBinaryOut(records, { evidenceOutputs: cleanOutputs });
  assert.equal(report.splitMode, 'leave-one-binary-out');
  assert.equal(report.folds.length, 3);
  for (const fold of report.folds) {
    assert.ok(!fold.trainBinaries.includes(fold.holdoutBinary), 'holdout binary must never leak into training set');
  }
  assert.equal(report.holdoutAggregate.top1, 1);
  assert.equal(report.fact_from_candidate_rate, 0);
  assert.ok('fn-string-ref' in report.evidenceContribution);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo3-report-'));
  const reportPath = writeWo3Report(report, { sha: 'deadbeef1234', outDir: tmpDir });
  assert.ok(fs.existsSync(reportPath));
  const parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(parsed.sha, 'deadbeef1234');
  assert.equal(parsed.holdoutAggregate.top1, 1);
});
