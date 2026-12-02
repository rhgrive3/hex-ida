import test from 'node:test';
import assert from 'node:assert/strict';

import { measureAllAxes, loadReexecEvidence } from '../../tools/validation/public-benchmark/run-gate-e-live.mjs';
import { evaluateGateEScorecard } from '../../tools/validation/public-benchmark/gate-e-scorecard.mjs';

// Fields that MUST remain null (UNMEASURED) unless external evidence is supplied:
// - humanEvalExecPassRate requires validated `--reexec` evidence bound to HEAD + WASM SHA
// - competitor IDA Pro F1 baselines are never fabricated locally
const ALWAYS_EXTERNAL_FIELDS = new Set([
  'type-sig-propagation.humanEvalExecPassRate',
  'struct-bitfield-union.idaMacroF1',
  'struct-bitfield-union.idaBitfieldF1',
  'struct-bitfield-union.idaStructF1',
  'hexsig-delta-porting.idaSameOptF1',
  'hexsig-delta-porting.idaCrossOptF1',
]);

const HEAD = 'a'.repeat(40);
const WASM = 'b'.repeat(64);

function validSummary(overrides = {}) {
  return {
    schema: 'hex-reexec-summary/v1',
    denominatorFrozen: true,
    denominator: 656,
    suite: 'humaneval-decompile-c-aarch64',
    provenance: { git: { sha: HEAD, headSha: HEAD, dirty: false }, wasm: { sha256: WASM } },
    harnessErrors: [],
    metrics: { total: { raw: { wasmPass: 656, wasmReexecRate: 1.0 }, clean: { wasmPass: 656, wasmReexecRate: 1.0 } } },
    ...overrides,
  };
}

test('live Gate E measures all 9 local corpus axes with provenance and never claims BEYOND_IDA without reexec evidence', async () => {
  const measured = await measureAllAxes();
  assert.ok(measured.meta?.corpora && typeof measured.meta.corpora === 'object');

  for (const [axis, fields] of Object.entries(measured)) {
    if (axis === 'meta') continue;
    assert.ok(measured.meta.corpora[axis], `${axis} must record real corpus provenance`);
    for (const [name, value] of Object.entries(fields)) {
      const key = `${axis}.${name}`;
      if (ALWAYS_EXTERNAL_FIELDS.has(key)) {
        assert.equal(value, null, `${key} must be null (UNMEASURED) without external evidence, got ${value}`);
      } else {
        assert.equal(typeof value, 'number', `${key} must be a measured finite number`);
        assert.ok(Number.isFinite(value), `${key} must be finite`);
      }
    }
  }

  assert.equal(measured['type-sig-propagation'].humanEvalExecPassRate, null);
  const report = evaluateGateEScorecard(measured);
  assert.equal(report.verdict, 'UNMEASURED');
  assert.equal(report.passed, false);
  assert.equal(report.summary.axesPassed, 7);
  assert.equal(report.summary.axesUnmeasured, 3);
  assert.equal(report.summary.axesFailed, 0);
  assert.equal(report.summary.disqualifiers, 0);
});

test('live Gate E takes humanEvalExecPassRate only from validated re-executability evidence', async () => {
  const reexec = loadReexecEvidence(validSummary(), { headSha: HEAD, wasmSha256: WASM });
  assert.equal(reexec.humanEvalExecPassRate, 1.0);
  const measured = await measureAllAxes({ reexec });
  assert.equal(measured['type-sig-propagation'].humanEvalExecPassRate, 1.0);
  assert.equal(measured.meta.reexec.cleanWasmPass, 656);
  // Without external IDA competitor baselines, verdict must remain UNMEASURED (never fake-pass)
  const reportWithoutIda = evaluateGateEScorecard(measured);
  assert.equal(reportWithoutIda.verdict, 'UNMEASURED');
  assert.equal(reportWithoutIda.passed, false);
  assert.equal(reportWithoutIda.summary.axesPassed, 8);
  assert.equal(reportWithoutIda.summary.axesUnmeasured, 2);

  // Supplying measured IDA competitor baselines alongside validated reexec reaches BEYOND_IDA_TOTAL_PASS
  measured['struct-bitfield-union'].idaMacroF1 = 0.85;
  measured['struct-bitfield-union'].idaBitfieldF1 = 0.75;
  measured['struct-bitfield-union'].idaStructF1 = 0.85;
  measured['hexsig-delta-porting'].idaSameOptF1 = 0.90;
  measured['hexsig-delta-porting'].idaCrossOptF1 = 0.55;
  const report = evaluateGateEScorecard(measured);
  assert.equal(report.verdict, 'BEYOND_IDA_TOTAL_PASS');
  assert.equal(report.passed, true);
});

test('re-executability evidence is refused unless it binds to the exact clean commit and WASM', () => {
  const opts = { headSha: HEAD, wasmSha256: WASM };
  const bad = [
    ['schema', validSummary({ schema: 'other' })],
    ['denominator', validSummary({ denominatorFrozen: false })],
    ['dirty', validSummary({ provenance: { git: { sha: null, headSha: HEAD, dirty: true }, wasm: { sha256: WASM } } })],
    ['commit', validSummary({ provenance: { git: { sha: 'c'.repeat(40), dirty: false }, wasm: { sha256: WASM } } })],
    ['wasm', validSummary({ provenance: { git: { sha: HEAD, dirty: false }, wasm: { sha256: 'd'.repeat(64) } } })],
    ['harness', validSummary({ harnessErrors: ['he-000-O0'] })],
    ['rate', validSummary({ metrics: { total: { raw: { wasmReexecRate: 1.5 } } } })],
  ];
  for (const [name, summary] of bad) {
    assert.throws(() => loadReexecEvidence(summary, opts), /reexec-evidence/, name);
  }
});
