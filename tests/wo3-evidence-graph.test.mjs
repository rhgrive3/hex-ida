import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgramIndex, EDGE_KINDS, PROVEN_EDGE_KINDS, CANDIDATE_EDGE_KINDS, isProvenEdgeKind } from '../js/program.js';

function makeSymbols(defs) {
  const sorted = defs.slice().sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const names = new Map(sorted.filter((d) => d.name).map((d) => [d.start.toString(), d.name]));
  return {
    functionCount: sorted.length,
    functionAt(addr) {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      for (const d of sorted) if (a >= d.start && a < d.end) return d;
      return null;
    },
    nameAt(addr) {
      const a = typeof addr === 'bigint' ? addr : BigInt(addr);
      return names.get(a.toString()) || null;
    },
  };
}

test('WO-3 L1/L2: proven vs candidate edge kinds, ObjC override fail-closed, vtable unique override', () => {
  const fnTarget = 0x2000n;
  const fnDirect = 0x1000n;
  const fnTail = 0x1200n;
  const fnObjcUnique = 0x1400n;
  const fnObjcOverridden = 0x1600n;
  const fnVtableUnique = 0x1800n;
  const fnVtablePoly = 0x1a00n;
  const fnAddrTaken = 0x1c00n;
  const vtableAddr = 0x7000n;

  const symbols = makeSymbols([
    { start: fnDirect, end: 0x1100n, name: 'direct_caller' },
    { start: fnTail, end: 0x1300n, name: 'tail_caller' },
    { start: fnObjcUnique, end: 0x1500n, name: 'objc_unique' },
    { start: fnObjcOverridden, end: 0x1700n, name: 'objc_overridden' },
    { start: fnVtableUnique, end: 0x1900n, name: 'vt_unique' },
    { start: fnVtablePoly, end: 0x1b00n, name: 'vt_poly' },
    { start: fnAddrTaken, end: 0x1d00n, name: 'addr_taken' },
    { start: fnTarget, end: 0x2100n, name: '-[GameState updateHP:]' },
  ]);

  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x1010n, 0x1220n]),
    callTo: BigUint64Array.from([fnTarget, fnTarget]),
    callKind: Uint8Array.from([0, 1]), // 0=direct, 1=tail
    refFrom: BigUint64Array.from([0x1c10n]),
    refTo: BigUint64Array.from([fnTarget]),
    refKind: Uint8Array.from([0]),
    objcResolvedCalls: [
      { from: fnObjcUnique, to: fnTarget, site: 0x1410n, receiverClass: 'GameState', selector: 'updateHP:', subclassOverrides: false },
      { from: fnObjcOverridden, to: fnTarget, site: 0x1610n, receiverClass: 'GameState', selector: 'updateHP:', subclassOverrides: true },
    ],
    vtables: [{ addr: vtableAddr, className: 'GameState', slots: [fnTarget] }],
    vtableCallSites: [
      { vtableAddr, slotIndex: 0, caller: fnVtableUnique, site: 0x1810n, overrideCount: 1, hierarchyComplete: true },
      { vtableAddr, slotIndex: 0, caller: fnVtablePoly, site: 0x1a10n, overrideCount: 3 },
    ],
  }, symbols);

  // Default callersOf returns ONLY proven edges (direct, tail, indirect-resolved) in ascending address order
  const proven = prog.callersOf(fnTarget);
  assert.deepEqual(
    proven.map((e) => [e.from, e.kind, e.confidence]),
    [
      [fnDirect, 'direct', 'proven'],
      [fnTail, 'tail', 'proven'],
      [fnObjcUnique, 'indirect-resolved', 'proven'],
      [fnVtableUnique, 'indirect-resolved', 'proven'],
    ],
  );
  for (const e of proven) {
    assert.equal(isProvenEdgeKind(e.kind), true);
    assert.ok(e.evidence && e.evidence.site != null && e.evidence.insnAddr === e.evidence.site && typeof e.evidence.how === 'string');
  }

  // Candidate edges require explicit include and carry evidence
  const candidates = prog.callersOf(fnTarget, { include: CANDIDATE_EDGE_KINDS });
  assert.deepEqual(
    candidates.map((e) => [e.from, e.kind, e.confidence]),
    [
      [fnObjcOverridden, 'objc-selector-name', 'candidate'],
      [fnVtablePoly, 'vtable-slot', 'candidate'],
      [fnAddrTaken, 'address-taken', 'candidate'],
    ],
  );
  assert.equal(candidates[1].evidence.vtableAddr, vtableAddr);
  assert.equal(candidates[1].evidence.slotIndex, 0);
  assert.equal(candidates[1].evidence.className, 'GameState');

  // edgesOf supports direction: 'in' | 'out'
  const outEdges = prog.edgesOf(fnDirect, { direction: 'out' });
  assert.equal(outEdges.length, 1);
  assert.equal(outEdges[0].to, fnTarget);
  assert.equal(outEdges[0].kind, EDGE_KINDS.DIRECT);

  // WorkBudget exhaustion sets partial: true, reason: 'budget'
  let units = 1;
  const budget = {
    get exhausted() { return units <= 0; },
    spend(n = 1) { if (units < n) { units = 0; return false; } units -= n; return true; },
  };
  const budgeted = prog.edgesOf(fnTarget, { direction: 'in', include: PROVEN_EDGE_KINDS, budget });
  assert.equal(budgeted.partial, true);
  assert.equal(budgeted.reason, 'budget');
  assert.equal(budgeted.complete, false);
});

test('WO-3 #9933: calleesOf limit<=0 sets queryLimited, unknown functionRange fails closed; callersOf vtableCallSites & msgSend budget', () => {
  const fnA = 0x1000n;
  const fnB = 0x2000n;
  const fnTarget = 0x3000n;
  const fnMsgSend = 0x8000n;
  const fnSelCaller = 0x4000n;
  const selRefAddr = 0x9000n;

  const symbols = makeSymbols([
    { start: fnA, end: 0x1100n, name: 'fn_a' },
    { start: fnB, end: 0x2100n, name: 'fn_b' },
    { start: fnTarget, end: 0x3100n, name: '-[Hero takeDamage:]' },
    { start: fnSelCaller, end: 0x4100n, name: 'sel_caller' },
    { start: fnMsgSend, end: 0x8040n, name: '_objc_msgSend' },
  ]);

  const prog = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x1010n, 0x2010n, 0x4010n]),
    callTo: BigUint64Array.from([fnTarget, fnTarget, fnMsgSend]),
    callKind: Uint8Array.from([0, 0, 0]),
    refFrom: BigUint64Array.from([0x4020n]),
    refTo: BigUint64Array.from([selRefAddr]),
    refKind: Uint8Array.from([0]),
    selRefs: new Map([['takeDamage:', selRefAddr]]),
    // No vtables passed — vtableCallSites alone must still match by target
    vtableCallSites: [
      { target: fnTarget, caller: fnA, site: 0x1030n, uniqueOverride: true },
      { target: fnTarget, caller: fnB, site: 0x2030n, uniqueOverride: true, overrideCount: 3 },
      { target: fnTarget, caller: 0x5000n, site: 0x5010n, uniqueOverride: false, overrideCount: 1 },
      { target: fnTarget, caller: 0x6000n, site: 0x6010n, overrideCount: 1, subclassOverrides: true },
    ],
  }, symbols);

  // calleesOf with limit <= 0 must still set queryLimited=true / complete=false when edges exist
  const zeroLim = prog.calleesOf(fnA, { limit: 0 });
  assert.equal(zeroLim.length, 0);
  assert.equal(zeroLim.queryLimited, true);
  assert.equal(zeroLim.complete, false);

  // calleesOf with unknown function address (functionRange === null) must fail closed to empty
  const unknownOut = prog.calleesOf(0x0500n, { limit: 50 });
  assert.equal(unknownOut.length, 0, 'unknown functionRange must not scan subsequent functions');

  // vtableCallSites works without vtables and enforces strict proven promotion
  const provenVtable = prog.callersOf(fnTarget, { include: [EDGE_KINDS.INDIRECT_RESOLVED] });
  assert.deepEqual(provenVtable.map((e) => e.from), [fnA], 'only unambiguous uniqueOverride promotes to indirect-resolved');

  const candVtable = prog.callersOf(fnTarget, { include: [EDGE_KINDS.VTABLE_SLOT] });
  assert.deepEqual(
    candVtable.map((e) => e.from),
    [fnB, 0x5000n, 0x6000n],
    'contradictory or subclassOverrides vtableCallSites must stay candidate vtable-slot',
  );

  // Indexed ObjC lookup spends budget per matching candidate edge and reports partial=true, reason='budget' on exhaustion
  let units = 0;
  const tightBudget = {
    get exhausted() { return units <= 0; },
    spend(n = 1) { if (units < n) { units = 0; return false; } units -= n; return true; },
  };
  const objcBudgeted = prog.callersOf(fnTarget, { include: [EDGE_KINDS.OBJC_SELECTOR_NAME], budget: tightBudget });
  assert.equal(objcBudgeted.partial, true);
  assert.equal(objcBudgeted.reason, 'budget');
});

test('WO-3: indexed _objcMsgSendIndex finds objc_msgSend$ stub callers after 50,000+ dummy calls within bfsBudget=2048', () => {
  const DUMMY_COUNT = 52000;
  const fnTarget = 0x100000n;
  const fnStub = 0x101000n;
  const fnStubCaller1 = 0x102000n;
  const fnStubCaller2 = 0x103000n;
  const fnDummyCallee = 0x104000n;
  const fnDummyCaller = 0x105000n;

  const symbols = makeSymbols([
    { start: fnTarget, end: 0x100100n, name: '-[LoboEngine tick:]' },
    { start: fnStub, end: 0x101040n, name: '_objc_msgSend$tick:' },
    { start: fnStubCaller1, end: 0x102100n, name: 'lobo_caller_1' },
    { start: fnStubCaller2, end: 0x103100n, name: 'lobo_caller_2' },
    { start: fnDummyCallee, end: 0x104100n, name: 'dummy_callee' },
    { start: fnDummyCaller, end: 0x200000n, name: 'dummy_caller' },
  ]);

  const callFrom = new BigUint64Array(DUMMY_COUNT + 2);
  const callTo = new BigUint64Array(DUMMY_COUNT + 2);
  const callKind = new Uint8Array(DUMMY_COUNT + 2);
  for (let i = 0; i < DUMMY_COUNT; i++) {
    callFrom[i] = fnDummyCaller + BigInt(i * 4);
    callTo[i] = fnDummyCallee;
  }
  callFrom[DUMMY_COUNT] = fnStubCaller1 + 0x10n;
  callTo[DUMMY_COUNT] = fnStub;
  callFrom[DUMMY_COUNT + 1] = fnStubCaller2 + 0x10n;
  callTo[DUMMY_COUNT + 1] = fnStub;

  const prog = new ProgramIndex({
    vmAddr: 0x100000n,
    callFrom,
    callTo,
    callKind,
  }, symbols);

  let budgetUnits = 2048;
  const bfsBudget = {
    get exhausted() { return budgetUnits <= 0; },
    spend(n = 1) { if (budgetUnits < n) { budgetUnits = 0; return false; } budgetUnits -= n; return true; },
  };
  const found = prog.callersOf(fnTarget, { include: [EDGE_KINDS.OBJC_SELECTOR_NAME], budget: bfsBudget });
  assert.equal(found.partial, false, 'indexed stub lookup must not exhaust bfsBudget=2048 across 52,000 dummy calls');
  assert.deepEqual(
    found.map((e) => e.from).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    [fnStubCaller1, fnStubCaller2],
  );
  assert.equal(budgetUnits, 2046, 'must spend exactly 1 unit per matching stub candidate edge');

  // Verify budget exhaustion still triggers when matching stub edges exceed tight budget (1 unit for 2 edges)
  let oneUnit = 1;
  const oneBudget = {
    get exhausted() { return oneUnit <= 0; },
    spend(n = 1) { if (oneUnit < n) { oneUnit = 0; return false; } oneUnit -= n; return true; },
  };
  const partialRes = prog.callersOf(fnTarget, { include: [EDGE_KINDS.OBJC_SELECTOR_NAME], budget: oneBudget });
  assert.equal(partialRes.length, 1);
  assert.equal(partialRes.partial, true);
  assert.equal(partialRes.reason, 'budget');
});
