/* Self-test for bainary-ux-probe harness (Lane L0). */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALL_SCENARIOS,
  parseArgs,
  runProbe,
} from './bainary-ux-probe.mjs';
import { createPrng, pickOne, sampleWithoutReplacement } from './bainary-ux-probe/prng.mjs';
import { renderProbeSummaryMarkdown } from './bainary-ux-probe/summary.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const FIXTURE = path.join(ROOT, 'tests/fixtures/cxx-dwarf-holdout/holdout.stripped.elf');

// 1. PRNG determinism
{
  const r1 = createPrng(42);
  const r2 = createPrng(42);
  assert.deepEqual([r1(), r1(), r1()], [r2(), r2(), r2()], 'seeded PRNG must be deterministic');
  const sampled = sampleWithoutReplacement(['a', 'b', 'c', 'd', 'e'], 3, createPrng(7));
  assert.equal(sampled.length, 3);
  assert.equal(new Set(sampled).size, 3, 'sampleWithoutReplacement must not duplicate');
  assert.equal(pickOne([], createPrng(1)), null);
}

// 2. CLI argument parsing
{
  const opts = parseArgs([
    '--binary=/tmp/test.bin',
    '--scenario=load-io,counts',
    '--out=/tmp/out',
    '--seed=99',
    '--duration-ms=3000',
    '--timeout-ms=45000',
  ]);
  assert.equal(opts.binary, '/tmp/test.bin');
  assert.equal(opts.scenario, 'load-io,counts');
  assert.equal(opts.out, '/tmp/out');
  assert.equal(opts.seed, 99);
  assert.equal(opts.durationMs, 3000);
  assert.equal(opts.timeoutMs, 45000);
}

// 3. Summary markdown renders both OK and error scenarios
{
  const md = renderProbeSummaryMarkdown({
    meta: {
      timestamp: '2026-12-02T00:00:00.000Z',
      gitSha: 'deadbeef',
      binary: '/tmp/sample',
      binarySizeBytes: 2048,
      seed: 1,
      durationMs: 1000,
    },
    scenarios: {
      'load-io': {
        abortListenerAdds: 5,
        abortListenerPeak: 2,
        abortListenerTopStacks: [{ frame: 'app.js:10', count: 5 }],
        workerOps: { readAt: 3 },
        readAtCalls: 3,
        heapPeakBytes: 1024 * 1024,
        objcReadyMs: null,
      },
      'strings-scan': { error: 'synthetic failure' },
    },
  });
  assert.match(md, /load-io/);
  assert.match(md, /ERROR/);
  assert.match(md, /synthetic failure/);
}

// 4. End-to-end probe on small fixture across all 9 scenarios
assert.ok(fs.existsSync(FIXTURE), `Fixture missing: ${FIXTURE}`);
const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'bainary-probe-selftest-'));
try {
  const report = await runProbe({
    binary: FIXTURE,
    scenario: ALL_SCENARIOS.join(','),
    out: tmpOut,
    seed: 123,
    durationMs: 1500,
    timeoutMs: 60000,
  });

  const probeJsonPath = path.join(tmpOut, 'probe.json');
  const summaryMdPath = path.join(tmpOut, 'probe-summary.md');
  assert.ok(fs.existsSync(probeJsonPath), 'probe.json must be written');
  assert.ok(fs.existsSync(summaryMdPath), 'probe-summary.md must be written');

  const parsed = JSON.parse(fs.readFileSync(probeJsonPath, 'utf8'));
  for (const name of ALL_SCENARIOS) {
    assert.ok(parsed.scenarios[name], `Scenario ${name} must be present in probe.json`);
    assert.equal(parsed.scenarios[name].error, undefined, `Scenario ${name} failed: ${parsed.scenarios[name]?.error}`);
  }

  // Verify exact key contracts
  const loadIo = report.scenarios['load-io'];
  for (const k of ['abortListenerAdds', 'abortListenerPeak', 'abortListenerTopStacks', 'workerOps', 'readAtCalls', 'heapPeakBytes', 'objcReadyMs']) {
    assert.ok(k in loadIo, `load-io missing key ${k}`);
  }

  const fnSearch = report.scenarios['functions-search'];
  assert.ok('earlySearch' in fnSearch && 'lateSearch' in fnSearch);
  for (const k of ['query', 'hits', 'ms', 'uiState']) assert.ok(k in fnSearch.earlySearch);
  for (const k of ['query', 'hits', 'ms']) assert.ok(k in fnSearch.lateSearch);

  const strScan = report.scenarios['strings-scan'];
  for (const k of ['rounds', 'finalCount', 'finalScanned', 'finalTotal', 'continueButtonEffective', 'heapPeakBytes']) {
    assert.ok(k in strScan, `strings-scan missing key ${k}`);
  }

  const xrefs = report.scenarios['xrefs-stress'];
  for (const k of ['trials', 'staleErrors', 'emptyResults', 'nonEmptyResults', 'medianMs']) {
    assert.ok(k in xrefs, `xrefs-stress missing key ${k}`);
  }

  const omni = report.scenarios['omnibox-matrix'];
  for (const k of ['cases', 'inconsistentCount', 'zeroHitJapaneseCount']) {
    assert.ok(k in omni, `omnibox-matrix missing key ${k}`);
  }
  assert.equal(omni.cases.length, 6);

  const pin = report.scenarios.pinpoint;
  assert.ok(Array.isArray(pin.goals) && pin.goals.length > 0);
  assert.ok('duplicateCategoryLabels' in pin);

  const ev = report.scenarios.evidence;
  for (const k of ['opened', 'evidenceRows', 'pinpointReasonRows', 'overview', 'contradictory']) {
    assert.ok(k in ev, `evidence missing key ${k}`);
  }

  const cnt = report.scenarios.counts;
  for (const k of ['observations', 'conflicts', 'unlabeledAmbiguous']) {
    assert.ok(k in cnt, `counts missing key ${k}`);
  }

  const dec = report.scenarios['decompile-sample'];
  for (const k of ['sampled', 'fallbackCount', 'fallbackByReason', 'objcClassMethodFallbackCount', 'preludeVisibleByDefault']) {
    assert.ok(k in dec, `decompile-sample missing key ${k}`);
  }

  console.log('bainary-ux-probe selftest PASS');
} finally {
  fs.rmSync(tmpOut, { recursive: true, force: true });
}
