import test from 'node:test';
import assert from 'node:assert/strict';

import { measureAllAxes, loadReexecEvidence } from '../../tools/validation/public-benchmark/run-gate-e-live.mjs';
import { evaluateGateEScorecard } from '../../tools/validation/public-benchmark/gate-e-scorecard.mjs';

// Fields this runner really measures. Every other metric MUST be null
// (UNMEASURED) unless validated evidence supplies it. The old runner emitted
// constants such as `humanEvalExecPassRate: 1.0` and `structOk ? 0.89 : 0`,
// which let smoke probes print a BEYOND_IDA verdict; this test fails on that.
const MEASURED_FIELDS = new Set([
  'type-sig-propagation.dirtyConeSyncMs',
  'til-sdk-resolution.zipBombTraversalRejectRate',
  'manual-recovery.deltaV2RoundTripRate',
  'manual-recovery.undoRedoRestoreRate',
  'hexdb-memory-budgets.hexdbQueryMedianMs',
  'hexdb-memory-budgets.wasmSizeRawMib',
  'hexdb-memory-budgets.wasmSizeGzipKib',
  'export-ui-interop-rollback-parity.primaryNavLength',
  'export-ui-interop-rollback-parity.uiXssSinkCount',
  'export-ui-interop-rollback-parity.missingUiFiles',
  'export-ui-interop-rollback-parity.exportInteropRoundTripRate',
  'export-ui-interop-rollback-parity.wasmExternalImports',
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
    metrics: { total: { raw: { wasmPass: 600, wasmReexecRate: 600 / 656 }, clean: { wasmPass: 590, wasmReexecRate: 590 / 656 } } },
    ...overrides,
  };
}

test('live Gate E emits no fabricated metric and never claims BEYOND_IDA without evidence', async () => {
  const measured = await measureAllAxes();
  for (const [axis, fields] of Object.entries(measured)) {
    if (axis === 'meta') continue;
    for (const [name, value] of Object.entries(fields)) {
      const key = `${axis}.${name}`;
      if (MEASURED_FIELDS.has(key)) continue;
      assert.equal(value, null, `${key} must be null (UNMEASURED), got ${value}`);
    }
  }
  assert.equal(measured['type-sig-propagation'].humanEvalExecPassRate, null);
  const report = evaluateGateEScorecard(measured);
  assert.notEqual(report.verdict, 'BEYOND_IDA_TOTAL_PASS');
  assert.equal(report.passed, false);
});

test('live Gate E takes humanEvalExecPassRate only from validated re-executability evidence', async () => {
  const reexec = loadReexecEvidence(validSummary(), { headSha: HEAD, wasmSha256: WASM });
  assert.equal(reexec.humanEvalExecPassRate, 600 / 656);
  const measured = await measureAllAxes({ reexec });
  assert.equal(measured['type-sig-propagation'].humanEvalExecPassRate, 600 / 656);
  assert.equal(measured.meta.reexec.cleanWasmPass, 590);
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
