import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ProgramIndex, KIND } from '../js/program.js';
import { WorkBudget } from '../js/platform/work-budget.js';
import { EVIDENCE, evidenceKind, isIdentifying } from '../js/evidence.js';
import { pinpointFunction } from '../js/pinpoint/location-function.js';
import { goalFromPreset } from '../js/goals.js';
import { computeFactFromCandidateRate } from '../tools/pinpoint/evaluate-wo3.mjs';
import { CORRELATED_EVIDENCE_GROUPS, poolCorrelatedEvidence } from '../tools/pinpoint/fit-evidence.mjs';

test('WO-3 L4/L5: none of the 11 migrated caller sites invoke deprecated allCallersOf', () => {
  const migratedFiles = [
    'js/agent/tools-core.js',
    'js/analysis/query/app-adapter.js',
    'js/analysis/demand-driven-runtime.js',
    'js/analysis/entry-paths.js',
    'js/ui/product-base.js',
    'js/graphview-base.js',
    'js/report-legacy.js',
    'js/auto.js',
    'js/role.js',
    'js/rank.js',
    'js/pinpoint/location-function.js',
  ];
  for (const rel of migratedFiles) {
    const content = fs.readFileSync(rel, 'utf8');
    assert.ok(!/\ballCallersOf\b/.test(content), `${rel} must not call deprecated allCallersOf`);
  }
});

test('WO-3 L6: EVIDENCE table has zero inference entries with id=true; fn-callee-candidate & fn-va-locality-core are id=false', () => {
  assert.equal(EVIDENCE['fn-callee-candidate']?.kind, 'inference');
  assert.equal(EVIDENCE['fn-callee-candidate']?.id, false);
  assert.equal(EVIDENCE['fn-va-locality-core']?.kind, 'inference');
  assert.equal(EVIDENCE['fn-va-locality-core']?.id, false);
  assert.equal(EVIDENCE['fn-callee-match']?.kind, 'inference');
  assert.equal(EVIDENCE['fn-callee-match']?.id, false);

  for (const [code, meta] of Object.entries(EVIDENCE)) {
    if (meta.kind === 'inference') {
      assert.notEqual(meta.id, true, `inference evidence "${code}" must not have id: true`);
    }
  }
});

test('WO-3 L6: Pinpoint BFS emits fn-callee-candidate (inference, id:false) for candidate edges -> fact_from_candidate_rate === 0', async () => {
  const fnSeed = 0x1000n;
  const fnDirectCaller = 0x2000n;
  const fnAddrTakenCaller = 0x3000n;
  const strAddr = 0x8000n;

  const defs = [
    { start: fnSeed, end: 0x1100n, name: 'seed_hp' },
    { start: fnDirectCaller, end: 0x2100n, name: 'direct_caller' },
    { start: fnAddrTakenCaller, end: 0x3100n, name: 'addr_taken_caller' },
  ];
  const symbols = {
    functionCount: defs.length,
    functionAt(addr) {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return defs.find((d) => a >= d.start && a < d.end) || null;
    },
    nameAt(addr) {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return defs.find((d) => d.start === a)?.name || null;
    },
  };
  const kinds = new Uint8Array(0x4000 / 4);
  kinds[0x1000 / 4] = KIND.CALL;
  kinds[0x2000 / 4] = KIND.STORE;

  const program = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x2010n]),
    callTo: BigUint64Array.from([fnSeed]),
    refFrom: BigUint64Array.from([0x3010n]),
    refTo: BigUint64Array.from([fnSeed]),
    refKind: Uint8Array.from([0]),
    kinds,
    kindsCovered: kinds.length,
    words: kinds.length,
  }, symbols);

  const ranked = [{
    addr: fnSeed,
    name: 'seed_hp',
    strings: [{ text: 'HP is low', addr: strAddr, site: 0x1010n, users: 1, score: 15 }],
    reasons: [{ code: 'string-ref', points: 20, detail: { text: 'HP is low', addr: strAddr } }],
    stats: program.statsOf(fnSeed, 0x1100n),
  }];

  const res = await pinpointFunction({
    goal: goalFromPreset('hp'),
    ranked,
    program,
    symbols,
  });

  const directCand = res.candidates.find((c) => c.addr === fnDirectCaller);
  const addrTakenCand = res.candidates.find((c) => c.addr === fnAddrTakenCaller);
  assert.ok(directCand, 'direct caller should be discovered');
  assert.ok(addrTakenCand, 'candidate address-taken caller should be discovered as weak inference');

  const directEv = directCand.evidence.find((e) => e.code === 'fn-callee-match');
  const candEv = addrTakenCand.evidence.find((e) => e.code === 'fn-callee-candidate');
  assert.ok(directEv, 'proven edge must emit fn-callee-match');
  assert.ok(candEv, 'candidate edge must emit fn-callee-candidate');
  assert.equal(evidenceKind(candEv.code), 'inference');
  assert.equal(isIdentifying(candEv.code), false);

  const allEv = res.candidates.flatMap((c) => c.evidence || []);
  const rate = computeFactFromCandidateRate(allEv);
  assert.ok(rate.candidateDerived >= 1, 'denominator candidateDerived must be non-zero');
  assert.equal(rate.rate, 0, 'fact_from_candidate_rate must be 0');
});

test('WO-3 L7: poolCorrelatedEvidence max-pools correlated graph-edge codes without double-counting', () => {
  assert.ok(Array.isArray(CORRELATED_EVIDENCE_GROUPS['call-graph-edge']));
  const pooled = poolCorrelatedEvidence([
    { code: 'fn-callee-match', lr: 2.8, strength: 1 },
    { code: 'fn-callee-candidate', lr: 1.85, strength: 1 },
    { code: 'fn-va-locality-core', lr: 2.2, strength: 1 },
    { code: 'fn-string-ref', lr: 6.0, strength: 1 },
  ]);
  assert.equal(pooled.length, 2);
  assert.deepEqual(pooled.map((x) => x.code).sort(), ['fn-callee-match', 'fn-string-ref']);
});

test('WO-3 #9933: multi-hop BFS preserves pathProven=false across 2nd hop (no candidate->proven promotion), uses baseLr for inheritedLogOdds, and propagates bfsBudget to callersOf', async () => {
  const fnSeed = 0x4000n;
  const fnHop1Cand = 0x5000n;
  const fnHop2Direct = 0x6000n;

  const symbols = {
    functionCount: 100,
    functionAt(addr) {
      const a = BigInt(addr);
      if (a >= fnSeed && a < fnSeed + 0x100n) return { start: fnSeed, end: fnSeed + 0x100n };
      if (a >= fnHop1Cand && a < fnHop1Cand + 0x100n) return { start: fnHop1Cand, end: fnHop1Cand + 0x100n };
      if (a >= fnHop2Direct && a < fnHop2Direct + 0x100n) return { start: fnHop2Direct, end: fnHop2Direct + 0x100n };
      return null;
    },
    nameAt: () => null,
  };

  // fnHop2Direct --(direct)--> fnHop1Cand --(address-taken candidate)--> fnSeed
  const program = new ProgramIndex({
    vmAddr: 0x4000n,
    callFrom: BigUint64Array.from([0x6010n]),
    callTo: BigUint64Array.from([fnHop1Cand]),
    callKind: Uint8Array.from([0]),
    refFrom: BigUint64Array.from([0x5010n]),
    refTo: BigUint64Array.from([fnSeed]),
    refKind: Uint8Array.from([0]),
  }, symbols);

  const goal = goalFromPreset('money');
  const ranked = [{
    addr: fnSeed,
    name: null,
    score: 12,
    reasons: [{ code: 'string-ref', points: 12, detail: 'coin' }],
    strings: [{ addr: 0x9000n, text: 'coin_count %d', score: 0.9, users: 1 }],
  }];

  const res = await pinpointFunction({ goal, ranked, program, symbols, functionCount: 100, maxCallerHops: 3 });
  const hop1 = res.candidates.find((c) => c.addr === fnHop1Cand);
  const hop2 = res.candidates.find((c) => c.addr === fnHop2Direct);
  assert.ok(hop1, '1-hop candidate caller must be discovered');
  assert.ok(hop2, '2-hop caller via candidate path must be discovered');

  const hop1Ev = hop1.evidence.find((e) => e.code === 'fn-callee-candidate');
  const hop2Ev = hop2.evidence.find((e) => e.code === 'fn-callee-candidate');
  assert.ok(hop1Ev, '1-hop address-taken caller must emit fn-callee-candidate');
  assert.ok(hop2Ev, '2-hop caller reached through candidate edge must remain fn-callee-candidate');
  assert.equal(hop2.evidence.some((e) => e.code === 'fn-callee-match'), false, 'must NOT implicitly promote 2-hop candidate path to fn-callee-match');
  assert.equal(hop2Ev.detail?.confidence, 'candidate');
  assert.equal(hop2Ev.detail?.candidate, true);
  // inheritedLogOdds must use baseLr (1.85), so hop2 strength <= hop1.strength * 0.72
  assert.ok(hop2Ev.strength <= hop1Ev.strength * 0.72 + 1e-9, `hop2 strength (${hop2Ev.strength}) must decay using baseLr=1.85 from hop1 (${hop1Ev.strength})`);

  // Verify bfsBudget is forwarded to program.callersOf and exhaustion sets partial=true
  const tinyBudget = new WorkBudget({ maxUnits: 1 });
  const budgetedRes = await pinpointFunction({
    goal,
    ranked,
    program,
    symbols,
    functionCount: 100,
    maxCallerHops: 3,
    callerWorkBudget: tinyBudget,
  });
  assert.equal(budgetedRes.partial, true, 'exhausted callerWorkBudget passed to callersOf must set partial=true');
  assert.equal(tinyBudget.exhausted, true);
});
