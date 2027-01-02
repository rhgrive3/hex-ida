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
import { scanClockDecisions, runClockGate } from '../../tools/validation/no-clock-decisions.mjs';

test('ResumableStructuralAnalysis: one-shot vs sliced toJSON/fromJSON resume is byte-identical', () => {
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
    assert.ok(typeof checkpoint.inputDigest === 'string' && checkpoint.inputDigest.length > 0);
    assert.equal(checkpoint.inputCounts.functions, 3);
    assert.ok(slices < 50, 'resumable analysis must converge in bounded slices');
  }

  assert.ok(slices > 1, 'must have required multiple slices');
  assert.equal(JSON.stringify(lastRes.report), JSON.stringify(full.report));
});

test('ResumableStructuralAnalysis strictly validates checkpoints on constructor and fromJSON', () => {
  const input = {
    functions: [
      { addr: '0x1000', name: 'fn_a', size: 16 },
      { addr: '0x2000', name: 'fn_b', size: 32 },
    ],
  };
  const mid = runResumableStructuralAnalysis(input, { budget: new WorkBudget({ units: 1 }) });
  assert.equal(mid.complete, false);
  const validCp = mid.checkpoint;

  assert.throws(() => ResumableStructuralAnalysis.fromJSON(null, input), TypeError);
  assert.throws(() => ResumableStructuralAnalysis.fromJSON({ ...validCp, schemaVersion: 2 }, input), RangeError);
  assert.throws(() => ResumableStructuralAnalysis.fromJSON({ ...validCp, stageIndex: -1 }, input), RangeError);
  assert.throws(() => ResumableStructuralAnalysis.fromJSON({ ...validCp, stageIndex: STRUCTURAL_ANALYSIS_STAGES.length + 1 }, input), RangeError);
  assert.throws(() => ResumableStructuralAnalysis.fromJSON({ ...validCp, itemIndex: -1 }, input), RangeError);
  assert.throws(() => ResumableStructuralAnalysis.fromJSON({ ...validCp, report: { functions: [] } }, input), TypeError);
  assert.throws(
    () => ResumableStructuralAnalysis.fromJSON({ ...validCp, inputDigest: '0000000000000000' }, input),
    /inputDigest mismatch/,
  );
  assert.throws(
    () => ResumableStructuralAnalysis.fromJSON(validCp, { functions: [{ addr: '0x1000', name: 'mutated', size: 16 }] }),
    /inputDigest mismatch/,
  );
  assert.throws(
    () => ResumableStructuralAnalysis.fromJSON({
      ...validCp,
      inputCounts: { ...validCp.inputCounts, functions: 99 },
    }, input),
    /inputCounts mismatch/,
  );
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

test('WO-4 Stage 0/A/B/C core files have 0 clock-based decisions and G-CLOCK gate passes', () => {
  const scan = scanClockDecisions({ repoRoot: process.cwd() });
  const coreFiles = [
    'js/platform/work-budget.js',
    'js/platform/engine-worker.js',
    'js/platform/engine-worker-client.js',
    'js/platform/engine-worker-abort.js',
    'js/platform/decompile-rpc.js',
    'js/analysis/resumable-analysis.js',
    'js/analysis/wasm-suite.js',
    'js/auto.js',
    'js/ui/limitations-panel.js',
  ];
  for (const rel of coreFiles) {
    assert.equal(scan.files[rel]?.decision || 0, 0, `${rel} must have 0 clock decisions`);
  }
  const gate = runClockGate({ repoRoot: process.cwd() });
  assert.equal(gate.ok, true, `G-CLOCK gate must pass: ${gate.failures.join('; ')}`);
});

test('REG-FRAME-INPUT-RPC: manual call selection preserves external B targets and provider failures', async () => {
  const model = {instructions:[
    {address:0x1000n, word:0x94000400, mnemonic:'bl', callTarget:0x2000n},
    {address:0x1004n, word:0x17ffffff, mnemonic:'b', branchTarget:0x1000n},
    {address:0x1008n, word:0x140007fe, mnemonic:'b', branchTarget:0x3000n},
  ]};
  const lookups = [];
  const opts = {primaryNameLimitForCalls:true, fileBytes:new Uint8Array(), symbolFor:a=>{
    lookups.push(a);
    if (a === 0x2000n) throw new Error('unavailable');
    return 'forwarded';
  }};
  const client = {async call(op, args) {
    assert.equal(op, 'decompile');
    assert.equal(args.directNames.get(0x3000n), 'forwarded');
    assert.equal(args.directNames.get(0x2000n), false, 'resolver error differs from a missing name');
    return {ok:true, value:{engine:'wasm'}};
  }};
  await decompileOffThread(model,opts,{client});
  assert.deepEqual(lookups,[0x2000n,0x3000n]);
  const numeric = {instructions:model.instructions.map(i=>({...i,address:Number(i.address)}))};
  await decompileOffThread(numeric,opts,{client});
  assert.deepEqual(lookups,[0x2000n,0x3000n,0x2000n,0x3000n]);
  for (const err of [new AbortError('cancel'), Object.assign(new Error('requires WASM'),{code:'AUTO_WASM_REQUIRED'})]) {
    await assert.rejects(decompileOffThread(model,{...opts, symbolFor:()=>{throw err;}},{client}),e=>e===err);
  }
});
