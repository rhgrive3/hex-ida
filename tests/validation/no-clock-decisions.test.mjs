import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  scanClockDecisionsSource,
  checkClockDecisionBaseline,
} from '../../tools/validation/no-clock-decisions.mjs';

test('G-CLOCK classifies decision, report-only, and clock-ok exempt reads', () => {
  const src = `
export function example() {
  const t0 = performance.now();
  if (performance.now() - t0 > 250) return 'partial';
  const startedAt = Date.now();
  console.log('elapsedMs', Date.now() - startedAt);
  // clock-ok: UI debounce animation
  setTimeout(() => {}, 16);
  setTimeout(() => {}, 500);
}
`;
  const findings = scanClockDecisionsSource(src, 'js/example.js');
  const byClass = findings.reduce((acc, f) => {
    acc[f.classification] = (acc[f.classification] || 0) + 1;
    return acc;
  }, {});
  assert.ok(byClass.decision >= 3, `expected >= 3 decisions, got ${JSON.stringify(byClass)}`);
  assert.equal(byClass.exempt, 1);
  assert.ok(byClass['report-only'] >= 1);
});

test('G-CLOCK ratchet fails closed when a new clock decision is added', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g-clock-test-'));
  try {
    fs.mkdirSync(path.join(tmp, 'js/analysis/query'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'tools/validation'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'js/analysis/query/sample.js'),
      'export function run() { return 1; }\n',
    );
    const init = checkClockDecisionBaseline({ repoRoot: tmp, update: true });
    assert.equal(init.ok, true);
    assert.equal(init.scan.byOwner.wo4.decisions, 0);

    // Inject a clock decision
    fs.writeFileSync(
      path.join(tmp, 'js/analysis/query/sample.js'),
      'export function run() { if (Date.now() > 100) return 0; return 1; }\n',
    );
    const after = checkClockDecisionBaseline({ repoRoot: tmp });
    assert.equal(after.ok, false);
    assert.ok(after.violations.some((v) => v.includes('wo4')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
