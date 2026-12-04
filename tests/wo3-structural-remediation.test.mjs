import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgramIndex, EDGE_KINDS } from '../js/program.js';
import {
  EVIDENCE,
  VERDICT,
  evidence,
  fuse,
  poolCorrelatedEvidence,
} from '../js/evidence.js';
import { rankAndDecideFieldCandidates } from '../js/pinpoint/rank-core.js';
import { pinpointLocation, pinpointFunction } from '../js/pinpoint/location-function.js';
import { matchField, parseGoal, goalFromPreset } from '../js/goals.js';
import { learnVendors, vendorOf } from '../js/vendors.js';
import { computeFactFromCandidateRate, evaluateLeaveOneBinaryOut } from '../tools/pinpoint/evaluate-wo3.mjs';
import { poolCorrelatedEvidence as fitPoolCorrelatedEvidence } from '../tools/pinpoint/fit-evidence.mjs';

test('1a/1b/1c: ProgramIndex proven vs candidate fail-closed & calleesOf limit<=0 probe', () => {
  const fnTarget = 0x1000n;
  const fnObjcOmitted = 0x1200n;
  const fnObjcExplicitFalse = 0x1400n;
  const fnVtableNoComplete = 0x1600n;
  const fnVtableComplete = 0x1800n;
  const vtableAddr = 0x5000n;

  const symbols = {
    functions: [
      { start: fnTarget, end: 0x1100n, name: '-[Target doWork]' },
      { start: fnObjcOmitted, end: 0x1300n, name: 'callerOmitted' },
      { start: fnObjcExplicitFalse, end: 0x1500n, name: 'callerExplicitFalse' },
      { start: fnVtableNoComplete, end: 0x1700n, name: 'vtableNoComplete' },
      { start: fnVtableComplete, end: 0x1900n, name: 'vtableComplete' },
    ],
    byName: new Map([['-[Target doWork]', fnTarget]]),
    functionAt: (addr) => {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return [
        { start: fnTarget, end: 0x1100n, name: '-[Target doWork]' },
        { start: fnObjcOmitted, end: 0x1300n, name: 'callerOmitted' },
        { start: fnObjcExplicitFalse, end: 0x1500n, name: 'callerExplicitFalse' },
        { start: fnVtableNoComplete, end: 0x1700n, name: 'vtableNoComplete' },
        { start: fnVtableComplete, end: 0x1900n, name: 'vtableComplete' },
      ].find((f) => a >= f.start && a < f.end) || null;
    },
  };

  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x1420n]),
    callTo: BigUint64Array.from([fnTarget]),
    callKind: Uint8Array.from([0]),
    objcResolvedCalls: [
      // subclassOverrides omitted -> must stay candidate
      { from: fnObjcOmitted, to: fnTarget, site: 0x1210n, receiverClass: 'Target', selector: 'doWork' },
      // subclassOverrides: false -> proven indirect-resolved
      { from: fnObjcExplicitFalse, to: fnTarget, site: 0x1410n, receiverClass: 'Target', selector: 'doWork', subclassOverrides: false },
    ],
    vtables: [{ addr: vtableAddr, className: 'Target', slots: [fnTarget] }],
    vtableCallSites: [
      // hierarchyComplete missing -> must stay candidate vtable-slot
      { vtableAddr, slotIndex: 0, caller: fnVtableNoComplete, site: 0x1610n, overrideCount: 1 },
      // hierarchyComplete: true && overrideCount: 1 -> proven indirect-resolved
      { vtableAddr, slotIndex: 0, caller: fnVtableComplete, site: 0x1810n, overrideCount: 1, hierarchyComplete: true },
    ],
  }, symbols, { vmAddr: 0x1000n, size: 0x5000n });

  const provenCallers = prog.callersOf(fnTarget, { limit: 50, include: EDGE_KINDS.PROVEN });
  const provenAddrs = new Set(provenCallers.filter((e) => e.from != null).map((e) => e.from.toString()));
  assert.equal(provenAddrs.has(fnObjcOmitted.toString()), false, 'omitted subclassOverrides must NOT be proven');
  assert.equal(provenAddrs.has(fnVtableNoComplete.toString()), false, 'vtable without hierarchyComplete:true must NOT be proven');
  assert.equal(provenAddrs.has(fnObjcExplicitFalse.toString()), true);
  assert.equal(provenAddrs.has(fnVtableComplete.toString()), true);

  // 1c: calleesOf limit <= 0 must report queryLimited: true when callees exist
  const zeroLimit = prog.calleesOf(fnObjcExplicitFalse, { limit: 0 });
  assert.equal(zeroLimit.length, 0);
  assert.equal(zeroLimit.queryLimited, true, 'calleesOf(limit=0) must set queryLimited=true when callees exist');
});

test('2a/2b: provenance independence (sourceKey & correlated pooling), role-verb-selector family, counter-evidence preservation', () => {
  // 2a: Same string sourceKey across fn-string-ref + fn-string-exclusive keeps only strongest single piece
  const fSameSrc = fuse([
    evidence('fn-string-ref', 1, { text: 'hp_drain', sourceKey: 'string:hp_drain' }),
    evidence('fn-string-exclusive', 1, { text: 'hp_drain', sourceKey: 'string:hp_drain' }, 8),
  ], { candidates: 200 });
  const fBestOnlySrc = fuse([
    evidence('fn-string-exclusive', 1, { text: 'hp_drain', sourceKey: 'string:hp_drain' }, 8),
  ], { candidates: 200 });
  assert.equal(fSameSrc.logOdds, fBestOnlySrc.logOdds, 'duplicate sourceKey must not double-count');

  // 2b: role-verb-selector in FAMILY.NAME; call-graph-edge correlated codes pool in fuse() & preserve counter-evidence
  assert.equal(EVIDENCE['role-verb-selector'].family, 'usage');
  assert.equal(EVIDENCE['fn-callee-match'].kind, 'inference');
  assert.equal(EVIDENCE['fn-callee-match'].id, false);
  assert.equal(EVIDENCE['fn-caller-match'].kind, 'inference');
  assert.equal(EVIDENCE['fn-caller-match'].id, false);
  assert.strictEqual(poolCorrelatedEvidence, fitPoolCorrelatedEvidence, 'training & prod must share poolCorrelatedEvidence');

  const pooled = poolCorrelatedEvidence([
    evidence('fn-callee-match', 1),
    evidence('fn-callee-candidate', 1),
    evidence('fn-va-locality-core', 1),
    evidence('fn-too-large', 1), // counter-evidence lr=0.45 < 1
  ]);
  assert.equal(pooled.length, 2, 'correlated positive codes collapse to 1 while counter-evidence is preserved');
  assert.ok(pooled.some((e) => e.code === 'fn-too-large' && e.lr < 1));

  // Verify fuse() also pools call-graph-edge and respects GROUP.METADATA cap
  const fCorr = fuse([
    evidence('fn-callee-match', 1),
    evidence('fn-callee-candidate', 1),
    evidence('fn-va-locality-core', 1),
  ], { candidates: 200 });
  const fBestOnly = fuse([evidence('fn-callee-match', 1)], { candidates: 200 });
  assert.equal(fCorr.logOdds, fBestOnly.logOdds, 'fuse() must pool call-graph-edge correlated codes');

  const fMeta = fuse([
    evidence('field-name-exact-spelling', 1),
    evidence('accessor-name', 1),
    evidence('role-verb-selector', 1),
    evidence('field-class-match', 1),
  ], { candidates: 200 });
  const maxMetaGain = Math.log(9600);
  const priorLo = Math.log((1 / 240) / (1 - 1 / 240));
  assert.ok(fMeta.logOdds - priorLo <= maxMetaGain + 1e-9, 'GROUP.METADATA cap must bound metadata log-odds gain');
});

test('3a/3b: unverified contender upper bound prevents premature confirmed on budgetExhausted; scanAccess abort returns VERDICT.NONE', async () => {
  // 3a: budgetExhausted with threatening unverified contender -> must NOT confirm
  const candTop = {
    key: 'top',
    verified: true,
    evidence: [
      evidence('field-name-asked', 1),
      evidence('storage-consistent', 1),
      evidence('getter-verified', 1),
      evidence('rmw-verified', 1),
    ],
  };
  const candRivalReachable = {
    key: 'rival1',
    verified: false,
    evidence: [
      evidence('field-name-strong', 1),
      evidence('field-class-match', 1),
    ],
  };
  const blockedRes = rankAndDecideFieldCandidates([candTop, candRivalReachable], 200, {
    budgetExhausted: true,
    unverifiedContenderCount: 1,
  });
  assert.notEqual(blockedRes.verdict, VERDICT.CONFIRMED, 'must not confirm when unverified contender can overtake');
  assert.ok(blockedRes.missing.includes('unverified-contender'));
  assert.ok(blockedRes.missing.includes('verification-budget'));

  // When unverified contender is far below and cannot threaten top (unverifiedContenderCount: 0), CONFIRMED is allowed (not uniformly suppressed)
  const candRivalWeak = {
    key: 'rivalWeak',
    verified: false,
    evidence: [evidence('field-name-weak', 1)],
  };
  const allowedRes = rankAndDecideFieldCandidates([candTop, candRivalWeak], 200, {
    budgetExhausted: false,
    unverifiedContenderCount: 0,
  });
  assert.equal(allowedRes.verdict, VERDICT.CONFIRMED, 'must not uniformly suppress confirmed when no contender can overtake');

  // 3b: scanAccess throwing AbortError must return VERDICT.NONE (never undefined / VERDICT.UNKNOWN)
  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  const locRes = await pinpointLocation({
    goal: goalFromPreset('hp'),
    fields: { classCount: 1, classes: new Map([['Player', { name: 'Player', ivars: [{ name: 'hp', offset: 8, type: 'i' }], methods: [], classMethods: [] }]]) },
    strings: [],
    scanAccess: async () => { throw abortErr; },
  });
  assert.equal(locRes.verdict, VERDICT.NONE, 'scanAccess abort must yield VERDICT.NONE');
});

test('4: verifyFormula distinguishes immediate constant match (fn-formula-imm-match) from arithmetic computation (fn-formula-verified)', async () => {
  const goal = goalFromPreset('damage');
  const fnImmOnly = 0x2000n;
  const fnWithArith = 0x3000n;

  const baseProgram = {
    stringRefsTo: () => [],
    callersOf: () => [],
    calleesOf: () => [],
    functionRange: () => null,
  };

  // Immediate compare only (no arithmetic instruction)
  const resImm = await pinpointFunction({
    goal,
    program: baseProgram,
    ranked: [{
      addr: fnImmOnly,
      name: 'fn_imm',
      strings: [{ text: 'damage * 100', addr: 0x8000n, site: 0x2010n, users: 1, score: 15 }],
      reasons: [{ code: 'string-ref', points: 20, detail: { text: 'damage * 100', addr: 0x8000n } }],
    }],
    analyze: async (addr) => {
      if (addr === fnImmOnly) {
        return {
          instructions: [
            { mnemonic: 'cmp', ops: [{ k: 'reg', reg: 'w0' }, { k: 'imm', value: 100 }] },
            { mnemonic: 'ret', ops: [] },
          ],
        };
      }
      return null;
    },
  });
  const cImm = resImm.candidates.find((c) => c.addr === fnImmOnly);
  assert.ok(cImm, 'fnImmOnly candidate must exist');
  assert.ok(cImm.evidence.some((e) => e.code === 'fn-formula-imm-match'), 'cmp-only must emit fn-formula-imm-match');
  assert.equal(cImm.evidence.some((e) => e.code === 'fn-formula-verified'), false, 'cmp-only must NOT emit fn-formula-verified');

  // With arithmetic instruction (sub)
  const resArith = await pinpointFunction({
    goal,
    program: baseProgram,
    ranked: [{
      addr: fnWithArith,
      name: 'fn_arith',
      strings: [{ text: 'damage * 100', addr: 0x8000n, site: 0x3010n, users: 1, score: 15 }],
      reasons: [{ code: 'string-ref', points: 20, detail: { text: 'damage * 100', addr: 0x8000n } }],
    }],
    analyze: async (addr) => {
      if (addr === fnWithArith) {
        return {
          instructions: [
            { mnemonic: 'sub', ops: [{ k: 'reg', reg: 'w0' }, { k: 'reg', reg: 'w0' }, { k: 'imm', value: 100 }] },
            { mnemonic: 'ret', ops: [] },
          ],
        };
      }
      return null;
    },
  });
  const cArith = resArith.candidates.find((c) => c.addr === fnWithArith);
  assert.ok(cArith, 'fnWithArith candidate must exist');
  assert.ok(cArith.evidence.some((e) => e.code === 'fn-formula-verified'), 'arithmetic formula must emit fn-formula-verified');
});

test('5a/5b: general Hungarian prefix field matching (no mMinor -> _appVersionMinor hijack) & 2-char vendor prefix corroboration', () => {
  // 5a: General Hungarian prefixes must not get words:true / 0.95 against unrelated multi-word fields
  for (const [query, wrongField] of [
    ['mMinor', '_appVersionMinor'],
    ['kTimeout', '_sessionTimeout'],
    ['sInstance', '_sharedInstance'],
    ['bEnabled', '_isEnabled'],
    ['fScale', '_maxScale'],
  ]) {
    const goal = parseGoal(query);
    const mWrong = matchField(goal, wrongField);
    assert.ok(!mWrong || (!mWrong.words && mWrong.score < 0.4), `${query} must not strongly match ${wrongField} (got ${JSON.stringify(mWrong)})`);
    const mExact = matchField(goal, query);
    assert.ok(mExact && mExact.exact && mExact.score >= 1.0, `${query} must exact-match itself`);
  }

  // 5b: Single uncorroborated HSCore / hsChatLower / MAPlayer must not trigger Helpshift / AppLovin MAX
  assert.equal(vendorOf('HSCore'), null, 'uncorroborated HSCore must be null');
  assert.equal(vendorOf('hsChatLower'), null, 'lowercase hsChatLower must be null');
  assert.equal(vendorOf('MAPlayer'), null, 'uncorroborated MAPlayer must be null');

  const singleHsLearned = learnVendors(['HSCore', 'GameController', 'BattleManager']);
  assert.equal(vendorOf('HSCore', singleHsLearned), null, 'single HS class in binary must not trigger Helpshift');

  const multiHsLearned = learnVendors(['HSChat', 'HSSDK', 'HSSession']);
  assert.equal(vendorOf('HSChat', multiHsLearned)?.vendor, 'Helpshift');
  const multiMaLearned = learnVendors(['MABanner', 'MARewarded', 'MAInterstitial']);
  assert.equal(vendorOf('MABanner', multiMaLearned)?.vendor, 'AppLovin MAX');
});

test('6/7/8/9: LOBO production-path metrics (precision + decisionRate) & zero-denominator guard for fact_from_candidate_rate', () => {
  // 9: Zero denominator must NOT report rate: 0 / PASS
  const zeroDenom = computeFactFromCandidateRate([
    { edgeKind: 'direct', code: 'fn-callee-match', evidenceKind: 'inference', id: false },
  ]);
  assert.equal(zeroDenom.candidateDerived, 0);
  assert.equal(zeroDenom.rate, null);
  assert.equal(zeroDenom.status, 'NOT_MEASURED');
  assert.equal(zeroDenom.measured, false);

  // 6/7/8: LOBO evaluation uses production fuse() + decide() and outputs precision + decisionRate
  const makeBin = (bin) => Array.from({ length: 6 }, (_, i) => ({
    binary: bin,
    goal: `goal_${i}`,
    priorCandidates: 200,
    candidates: [
      {
        id: `${bin}_pos_${i}`,
        isPositive: true,
        verified: true,
        evidence: [
          { code: 'fn-name-exact' },
          { code: 'storage-consistent' },
          { code: 'fn-writes-field' },
          { code: 'fn-formula-verified' },
        ],
      },
      { id: `${bin}_neg1_${i}`, isPositive: false, evidence: [{ code: 'fn-numeric' }] },
      { id: `${bin}_neg2_${i}`, isPositive: false, evidence: [{ code: 'fn-called-often' }] },
    ],
  }));
  const records = [...makeBin('BinA'), ...makeBin('BinB'), ...makeBin('BinC')];
  const lobo = evaluateLeaveOneBinaryOut(records, {
    evidenceOutputs: [{ edgeKind: 'objc-selector-name', code: 'fn-callee-candidate', evidenceKind: 'inference', id: false }],
  });
  assert.equal(lobo.holdoutAggregate.top1, 1);
  assert.equal(lobo.holdoutAggregate.confirmedCount, 18);
  assert.equal(lobo.holdoutAggregate.confirmedPrecision, 1);
  assert.equal(lobo.holdoutAggregate.decisionRate, 1);
  assert.equal(lobo.holdoutAggregate.falseConfidentCount, 0);
  assert.equal(lobo.fact_from_candidate_status, 'PASS');
  assert.equal(lobo.fact_from_candidate_rate, 0);
});

test('Red-Team regressions: sourceKey strongest-wins across id flags, poolCorrelatedEvidence->fuse provenance, pinpointFunction rank13/budget guard, multi-word Hungarian prefixes, fuse familyCaps', async () => {
  // 2c: Weak id:true must NOT shadow strong id:false sharing the same sourceKey
  const fOrder = fuse([
    evidence('fn-owner-class', 1, { sourceKey: 'shared:X' }),
    evidence('role-verb-selector', 1, { sourceKey: 'shared:X' }),
  ], { candidates: 200 });
  const fStrongOnly = fuse([
    evidence('role-verb-selector', 1, { sourceKey: 'shared:X' }),
  ], { candidates: 200 });
  assert.equal(fOrder.logOdds, fStrongOnly.logOdds, 'strongest LR must win sourceKey regardless of id flag');

  // 2d: poolCorrelatedEvidence() output can be passed directly into fuse() without WeakMap provenance failure
  const pooledForFuse = poolCorrelatedEvidence([
    evidence('fn-callee-match', 1),
    evidence('fn-caller-write-target', 1),
    evidence('fn-too-large', 1),
  ]);
  const fAfterPool = fuse(pooledForFuse, { candidates: 200 });
  assert.ok(Number.isFinite(fAfterPool.logOdds), 'fuse(poolCorrelatedEvidence(...)) must succeed');

  // 3c: pinpointFunction with budget exhaustion leaving unverified rank-2 contender must NOT emit CONFIRMED
  const goalHp = goalFromPreset('hp');
  const fn1 = 0x1000n;
  const fn2 = 0x2000n;
  const pfRes = await pinpointFunction({
    goal: goalHp,
    program: {
      stringRefsTo: () => [],
      callersOf: () => [],
      calleesOf: () => [],
      functionRange: () => null,
    },
    ranked: [
      {
        addr: fn1,
        name: 'setHp',
        strings: [{ text: 'hp * 100', addr: 0x8000n, site: 0x1010n, users: 1, score: 20 }],
        reasons: [
          { code: 'name-exact', points: 25 },
          { code: 'string-ref', points: 20, detail: { text: 'hp * 100', addr: 0x8000n } },
        ],
      },
      {
        addr: fn2,
        name: 'updateHp',
        strings: [{ text: 'hp * 100', addr: 0x8000n, site: 0x2010n, users: 1, score: 20 }],
        reasons: [
          { code: 'name-exact', points: 25 },
          { code: 'string-ref', points: 20, detail: { text: 'hp * 100', addr: 0x8000n } },
        ],
      },
    ],
    budget: { left: 1 },
    analyze: async (addr) => {
      if (addr === fn1) {
        return {
          instructions: [
            { mnemonic: 'sub', ops: [{ k: 'reg', reg: 'w0' }, { k: 'reg', reg: 'w0' }, { k: 'imm', value: 100 }] },
            { mnemonic: 'ret', ops: [] },
          ],
        };
      }
      return null;
    },
  });
  assert.notEqual(pfRes.verdict, VERDICT.CONFIRMED, 'pinpointFunction must not confirm when budget leaves threatening contender unverified');

  // 5c: Multi-word Hungarian prefix identifiers must not be hijacked by unrelated longer fields
  for (const [query, wrongField] of [
    ['mMaxHp', '_appMaxHp'],
    ['mPlayerLevel', '_defaultPlayerLevel'],
    ['kMaxRetryCount', '_httpMaxRetryCount'],
  ]) {
    const g = parseGoal(query);
    const m = matchField(g, wrongField);
    assert.ok(!m || (!m.words && m.score < 0.4), `${query} must not strongly match ${wrongField} (got ${JSON.stringify(m)})`);
  }

  // 6b: fuse() respects opts.familyCaps
  const fDefaultCap = fuse([evidence('fn-writes-field', 1), evidence('fn-formula-verified', 1)], { candidates: 200 });
  const fTightCap = fuse([evidence('fn-writes-field', 1), evidence('fn-formula-verified', 1)], { candidates: 200, familyCaps: { verified: 10 } });
  assert.ok(fTightCap.logOdds < fDefaultCap.logOdds, 'opts.familyCaps must bound family log-odds contribution');
});

test('Evidence-graph integration: all 3 candidate edge kinds (address-taken, objc-selector-name, vtable-slot) produce non-zero denominator with fact_from_candidate_rate === 0', async () => {
  const fnSeed = 0x1000n;
  const fnAddrTaken = 0x2000n;
  const fnObjcCand = 0x3000n;
  const fnVtableCand = 0x4000n;
  const vtableAddr = 0x9000n;
  const defs = [
    { start: fnSeed, end: 0x1100n, name: 'seed_hp' },
    { start: fnAddrTaken, end: 0x2100n, name: 'caller_addr_taken' },
    { start: fnObjcCand, end: 0x3100n, name: 'caller_objc_cand' },
    { start: fnVtableCand, end: 0x4100n, name: 'caller_vtable_cand' },
  ];
  const symbols = {
    functionCount: defs.length,
    functions: defs,
    functionAt: (addr) => {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return defs.find((d) => a >= d.start && a < d.end) || null;
    },
    nameAt: (addr) => {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return defs.find((d) => d.start === a)?.name || null;
    },
  };
  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    refFrom: BigUint64Array.from([0x2010n]),
    refTo: BigUint64Array.from([fnSeed]),
    refKind: Uint8Array.from([0]),
    objcResolvedCalls: [
      { from: fnObjcCand, to: fnSeed, site: 0x3010n, receiverClass: 'Player', selector: 'updateHP:', subclassOverrides: true },
    ],
    kinds: new Uint8Array(0x5000 / 4),
    kindsCovered: 0x5000 / 4,
    words: 0x5000 / 4,
    vtables: [{ addr: vtableAddr, className: 'Player', slots: [fnSeed] }],
    vtableCallSites: [
      { vtableAddr, slotIndex: 0, caller: fnVtableCand, site: 0x4010n, overrideCount: 2 },
    ],
  }, symbols, { vmAddr: 0x1000n, size: 0x5000n });

  const res = await pinpointFunction({
    goal: goalFromPreset('hp'),
    program: prog,
    symbols,
    ranked: [{
      addr: fnSeed,
      name: 'seed_hp',
      strings: [{ text: 'HP is low', addr: 0x8000n, site: 0x1010n, users: 1, score: 15 }],
      reasons: [{ code: 'string-ref', points: 20, detail: { text: 'HP is low', addr: 0x8000n } }],
    }],
  });
  const allEv = res.candidates.flatMap((c) => c.evidence || []);
  const rate = computeFactFromCandidateRate(allEv);
  assert.ok(rate.candidateDerived >= 3, `expected >=3 candidate-derived items across all 3 kinds, got ${rate.candidateDerived}`);
  assert.equal(rate.measured, true);
  assert.equal(rate.status, 'PASS');
  assert.equal(rate.rate, 0);
});

test('11: Swift offset:null semantic candidate preserves unknown physical offset, blocks false ObjC confirmed, and caps own verdict', async () => {
  const { FieldIndex } = await import('../js/fields.js');
  const { buildAccessProvenEvidence } = await import('../js/pinpoint/evidence-build.js');
  const { pinpointField } = await import('../js/pinpoint.js');

  // 11a: FieldIndex must never coerce offset:null to offset 0
  const idx = new FieldIndex({
    classes: [{
      name: 'SwiftOwner',
      instanceSize: 64,
      ivars: [{ name: 'containerViewController', offset: null, size: 8, type: { kind: 'pointer', raw: '@' } }],
    }],
  });
  assert.equal(idx.fieldAt('SwiftOwner', 0), null, 'offset:null must not be indexed at physical offset 0');

  // 11b: buildAccessProvenEvidence rejects null offset fail-closed
  const rejectedProof = buildAccessProvenEvidence({
    accessProven: true,
    proofId: 'swift:SwiftOwner#null',
    provenance: { producer: 'test', language: 'swift' },
    className: 'SwiftOwner',
    offset: null,
    loads: 2,
    stores: 1,
  }, { hasIntentMatch: true });
  assert.equal(rejectedProof, null, 'buildAccessProvenEvidence must fail closed when offset is null');

  // 11c: Swift offset:null stored property participates as semantic rival and blocks false confirmed on ObjC ivar
  const objcFields = new FieldIndex({
    classes: [{
      name: 'PAGPlayableAd',
      instanceSize: 64,
      ivars: [{
        name: '_containerViewController',
        offset: 0x18,
        size: 8,
        type: { kind: 'pointer', raw: '@' },
        precomputedProof: {
          accessProven: true,
          proofId: 'objc:PAGPlayableAd#0x18',
          provenance: { producer: 'objc-getter', language: 'objc' },
          className: 'PAGPlayableAd',
          offset: 0x18,
          loads: 2,
          stores: 1,
        },
      }],
    }],
  });
  const swiftModel = {
    types: [{
      kind: 'class',
      qualifiedName: 'UnityAds.WebViewAppSheetPresenterWithOverlayCheck',
      name: 'WebViewAppSheetPresenterWithOverlayCheck',
      fields: [{ name: 'containerViewController', offset: null, mangledType: 'So16UIViewControllerCSg' }],
    }],
  };
  const goal = parseGoal('containerViewController');
  const res = await pinpointField({
    goal,
    fields: objcFields,
    swiftModel,
    limit: 20,
  });
  const swiftCand = res.candidates.find((c) => c.source === 'swift');
  assert.ok(swiftCand, 'Swift offset:null field must appear as a semantic candidate');
  assert.equal(swiftCand.offset, null, 'Swift candidate must preserve offset: null without fabricating 0');
  assert.equal(swiftCand.physicalOffsetKnown, false, 'Swift candidate must carry physicalOffsetKnown: false');
  assert.notEqual(res.verdict, VERDICT.CONFIRMED, 'ObjC rival must not be confirmed while Swift offset:null exact-name rival exists');
  assert.ok(res.missing.includes('unverified-rival') || res.missing.includes('no-physical-offset'), 'missing must record unverified-rival or no-physical-offset');

  // 11d: When Swift offset:null candidate itself is top-1, it must never reach confirmed
  const soloRes = await pinpointField({
    goal,
    fields: new FieldIndex({ classes: [] }),
    swiftModel,
    limit: 10,
  });
  assert.equal(soloRes.top?.source, 'swift');
  assert.equal(soloRes.top?.offset, null);
  assert.equal(soloRes.top?.physicalOffsetKnown, false);
  assert.notEqual(soloRes.verdict, VERDICT.CONFIRMED, 'Swift offset:null top-1 must never be confirmed');
  assert.ok(soloRes.missing.includes('no-physical-offset'), 'missing must record no-physical-offset');
});

test('12: candidate-edge audit separates natural_product_query vs synthetic_seed and fails closed on MISSING_BINARY / NOT_MEASURED', async () => {
  const { aggregateStatuses, runCandidateEdgeAudit } = await import('../tools/pinpoint/audit-candidate-edges.mjs');

  assert.equal(aggregateStatuses(['PASS', 'MISSING_BINARY']), 'MISSING_BINARY');
  assert.equal(aggregateStatuses(['PASS', 'NOT_MEASURED']), 'NOT_MEASURED');
  assert.equal(aggregateStatuses(['FAIL', 'NOT_MEASURED']), 'FAIL');
  assert.equal(aggregateStatuses(['MISSING_BINARY', 'FAIL']), 'MISSING_BINARY');
  assert.equal(aggregateStatuses([]), 'NOT_MEASURED');

  // Missing fixture directory -> MISSING_BINARY, never PASS
  const missingReport = await runCandidateEdgeAudit({
    mode: 'both',
    targets: [{ id: 'nonexistent', file: 'does-not-exist.bin' }],
    fixturesDir: '/tmp/nonexistent-hex-ida-fixtures-dir',
  });
  assert.equal(missingReport.schemaVersion, 2);
  assert.equal(missingReport.status, 'MISSING_BINARY');
  assert.equal(missingReport.modes.natural_product_query.status, 'MISSING_BINARY');
  assert.equal(missingReport.modes.synthetic_seed.status, 'MISSING_BINARY');
  assert.equal(missingReport.modes.natural_product_query.rate, null);

  // evaluateLeaveOneBinaryOut preserves separate modes and propagates MISSING_BINARY / NOT_MEASURED
  const loboWithMissing = evaluateLeaveOneBinaryOut([], { candidateEdgeAudit: missingReport });
  assert.equal(loboWithMissing.fact_from_candidate_status, 'MISSING_BINARY');
  assert.equal(loboWithMissing.fact_from_candidate_rate, null);
  assert.ok(loboWithMissing.fact_from_candidate_modes?.natural_product_query);
  assert.ok(loboWithMissing.fact_from_candidate_modes?.synthetic_seed);
});

test('13: C++ offset:null semantic candidate prevents cross-language/cross-class false confirmed on ObjC ivar', async () => {
  const { FieldIndex } = await import('../js/fields.js');
  const { pinpointField } = await import('../js/pinpoint.js');

  const objcFields = new FieldIndex({
    classes: [{
      name: 'GACAppCheckAPIService',
      instanceSize: 64,
      ivars: [{
        name: '_APIKey',
        offset: 0x10,
        size: 8,
        type: { kind: 'pointer', raw: '@' },
        precomputedProof: {
          accessProven: true,
          proofId: 'objc:GACAppCheckAPIService#0x10',
          provenance: { producer: 'objc-getter', language: 'objc' },
          className: 'GACAppCheckAPIService',
          offset: 0x10,
          loads: 2,
          stores: 1,
        },
      }],
    }],
  });
  const cxxMembers = [{
    className: 'firebase::AppOptions',
    name: 'api_key',
    offset: null,
    size: null,
    source: 'cxx',
  }];
  const goal = parseGoal('api_key');
  const res = await pinpointField({
    goal,
    fields: objcFields,
    cxxMembers,
    limit: 20,
  });
  const cxxCand = res.candidates.find((c) => c.source === 'cxx');
  assert.ok(cxxCand, 'C++ offset:null member must participate as a semantic candidate');
  assert.equal(cxxCand.offset, null, 'C++ candidate must preserve offset: null without fabricating 0');
  assert.equal(cxxCand.physicalOffsetKnown, false, 'C++ candidate must carry physicalOffsetKnown: false');
  assert.notEqual(res.verdict, VERDICT.CONFIRMED, 'ObjC ivar must not be falsely confirmed when C++ exact-name rival exists');
  assert.ok(res.missing.includes('unverified-rival') || res.missing.includes('no-physical-offset'), 'missing must record unverified-rival or no-physical-offset');
});
