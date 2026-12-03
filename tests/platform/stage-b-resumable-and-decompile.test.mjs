import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkBudget, AbortError } from '../../js/platform/work-budget.js';
import { createEngineClient } from '../../js/platform/engine-worker-client.js';
import { decompileOffThread, extractDecompileLimitationMeta } from '../../js/platform/decompile-rpc.js';
import {
  ResumableStructuralAnalysis,
  STRUCTURAL_ANALYSIS_STAGES,
  runResumableStructuralAnalysis,
} from '../../js/auto.js';
import { scanClockDecisions } from '../../tools/validation/no-clock-decisions.mjs';

test('ResumableStructuralAnalysis: one-shot vs 1-unit sliced toJSON/fromJSON resume is byte-identical', () => {
  const sampleInput = {
    functions: [
      { addr: '0x2000', name: 'fn_b', size: 64 },
      { addr: '0x1000', name: 'fn_a', size: 32 },
      { addr: '0x3000', name: 'fn_c', size: 128 },
    ],
    calls: [
      { from: '0x2000', to: '0x3000', kind: 'direct' },
      { from: '0x1000', to: '0x2000', kind: 'direct' },
    ],
    objcSwift: [
      { lang: 'objc', name: '-[Player setGold:]', owner: 'Player' },
      { lang: 'swift', name: 'Wallet.addCoins', owner: 'Wallet' },
    ],
    classes: [
      { name: 'Player', parent: 'NSObject', methodCount: 12 },
      { name: 'Wallet', parent: null, methodCount: 5 },
    ],
    notable: [
      { addr: '0x1000', name: 'fn_a', score: 9.5 },
    ],
    findings: [
      { id: 'endpoint', text: 'https://api.example.com', severity: 'high' },
    ],
    goals: [
      { id: 'currency', score: 0.92, bestAddr: '0x1000' },
    ],
  };

  assert.equal(STRUCTURAL_ANALYSIS_STAGES.length, 7);

  // 1. One-shot full run
  const full = runResumableStructuralAnalysis(sampleInput, {
    budget: new WorkBudget({ units: 1000 }),
  });
  assert.equal(full.complete, true);
  assert.equal(full.partial, false);
  assert.equal(full.report.functions.length, 3);
  assert.equal(full.report.callEdges.length, 2);
  assert.equal(full.report.objcSwift.length, 2);
  assert.equal(full.report.classHierarchy.length, 2);

  // 2. Sliced run: 2 units at a time with full JSON.stringify -> JSON.parse checkpoint roundtrip
  let checkpoint = null;
  let slices = 0;
  let lastRes = null;
  while (true) {
    slices += 1;
    lastRes = runResumableStructuralAnalysis(sampleInput, {
      budget: new WorkBudget({ units: 2 }),
      checkpoint,
    });
    if (lastRes.complete) break;
    assert.equal(lastRes.partial, true);
    assert.ok(lastRes.reasons.some((r) => r.reason === 'budget_exhausted'));
    checkpoint = JSON.parse(JSON.stringify(lastRes.checkpoint));
    assert.ok(slices < 50, 'resumable analysis must converge in bounded slices');
  }

  assert.ok(slices > 1, 'must have required multiple slices');
  assert.equal(JSON.stringify(lastRes.report), JSON.stringify(full.report));
});

test('ResumableStructuralAnalysis aborts immediately on AbortSignal', () => {
  const ac = new AbortController();
  ac.abort('user-cancelled');
  const session = new ResumableStructuralAnalysis({
    functions: [{ addr: '0x1000', name: 'fn_a', size: 16 }],
  });
  assert.throws(
    () => session.step(new WorkBudget({ units: 100, signal: ac.signal })),
    (err) => err instanceof AbortError && err.reason === 'user-cancelled',
  );
});

test('decompileOffThread propagates AbortSignal and limitation metadata (engine/fallbackReason/loss_flags/partial/reasons)', async () => {
  const ac = new AbortController();
  ac.abort('switched-function');
  await assert.rejects(
    () => decompileOffThread({}, {}, { signal: ac.signal }),
    (err) => err instanceof AbortError && err.reason === 'switched-function',
  );

  const meta = extractDecompileLimitationMeta({
    engine: 'js',
    fallbackReason: 'wasm_rejected',
    loss_flags: 4,
    partial: true,
    reasons: [{ feature: 'decompile', reason: 'budget_exhausted' }],
  });
  assert.equal(meta.engine, 'js');
  assert.equal(meta.fallbackReason, 'wasm_rejected');
  assert.equal(meta.loss_flags, 4);
  assert.equal(meta.partial, true);
  assert.ok(meta.reasons.some((r) => r.reason === 'wasm_rejected' && r.engine === 'js'));
  assert.ok(meta.reasons.some((r) => r.reason === 'budget_exhausted'));

  // Verify worker transport roundtrip via EngineClient
  const client = createEngineClient({ maxWorkers: 1 });
  try {
    const ping = await client.call('ping', { echo: 'stage-b' });
    assert.equal(ping.ok, true);
  } finally {
    await client.dispose();
  }
});

test('WO-4 core analysis files have 0 clock-based decisions under G-CLOCK', () => {
  const scan = scanClockDecisions({ repoRoot: process.cwd() });
  const coreViolations = scan.findings.filter(
    (f) => f.owner === 'wo4'
      && f.classification === 'decision'
      && !f.file.startsWith('js/ai/'),
  );
  assert.deepEqual(coreViolations, []);
});
