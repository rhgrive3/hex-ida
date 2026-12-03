import test from 'node:test';
import assert from 'node:assert/strict';

import { ProgramIndex, KIND } from '../js/program.js';
import { GOALS, goalFromPreset, dedupeGoalCategories, goalLabel } from '../js/goals.js';
import { pinpointFunction } from '../js/pinpoint/location-function.js';
import {
  createPinpointEvidenceStore,
  recordPinpointEvidence,
} from '../js/analysis/pinpoint-evidence-store.js';

function makeSymbols(entries) {
  const sorted = entries.slice().sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return {
    gen: 7,
    functionCount: sorted.length,
    functionStartAt(addr) {
      const a = BigInt(addr);
      for (const fn of sorted) {
        if (a >= fn.start && a < fn.end) return fn.start;
      }
      return null;
    },
    functionAt(addr) {
      const a = BigInt(addr);
      for (const fn of sorted) {
        if (a >= fn.start && a < fn.end) return fn;
      }
      return null;
    },
    nameAt(addr) {
      const a = BigInt(addr);
      for (const fn of sorted) {
        if (fn.start === a) return fn.name || null;
      }
      return null;
    },
  };
}

test('L4: indirectCallersOf resolves address-taken, objc-selector, and vtable with completeness & edgeKind', () => {
  const fnTarget = 0x1000n;
  const fnAddrTaken = 0x2000n;
  const fnObjcStubCaller = 0x3000n;
  const fnObjcSelrefCaller = 0x3400n;
  const fnVtableCtor = 0x4000n;
  const fnVtableBlrCaller = 0x4400n;
  const stubMsgSendFoo = 0x9000n;
  const symMsgSend = 0x9100n;
  const selRefFoo = 0x8000n;
  const vtableAddr = 0x7000n;

  const symbols = makeSymbols([
    { start: fnTarget, end: 0x1100n, name: '-[Player takeDamage:]' },
    { start: fnAddrTaken, end: 0x2100n, name: null },
    { start: fnObjcStubCaller, end: 0x3100n, name: null },
    { start: fnObjcSelrefCaller, end: 0x3500n, name: null },
    { start: fnVtableCtor, end: 0x4100n, name: null },
    { start: fnVtableBlrCaller, end: 0x4500n, name: null },
    { start: stubMsgSendFoo, end: 0x9020n, name: '_objc_msgSend$takeDamage:' },
    { start: symMsgSend, end: 0x9120n, name: '_objc_msgSend' },
  ]);

  const program = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x3020n, 0x3430n]),
    callTo: BigUint64Array.from([stubMsgSendFoo, symMsgSend]),
    refFrom: BigUint64Array.from([0x2010n, 0x3410n, 0x4010n]),
    refTo: BigUint64Array.from([fnTarget, selRefFoo, vtableAddr]),
    refKind: Uint8Array.from([0, 1, 0]),
    selRefs: new Map([['takeDamage:', [selRefFoo]]]),
    vtables: [{ addr: vtableAddr, slots: [0x1111n, fnTarget] }],
    vtableCallSites: [{ vtableAddr, slotIndex: 1, caller: fnVtableBlrCaller, site: 0x4420n }],
  }, symbols, { vmAddr: 0x1000n, size: 0x9000n });

  // WO-3: default indirectCallersOf returns proven indirect-resolved only (none here)
  const provenIndirect = program.indirectCallersOf(fnTarget, 50);
  assert.equal(provenIndirect.length, 0);

  // Explicit candidate include returns canonical WO-3 candidate kinds with evidence
  const indirect = program.callersOf(fnTarget, { limit: 50, include: program.edgeKinds.CANDIDATE });
  assert.equal(indirect.complete, true);
  assert.equal(indirect.capped, false);

  const byAddr = new Map(indirect.map((e) => [e.addr.toString(), e]));
  assert.equal(byAddr.get(fnAddrTaken.toString())?.kind, 'address-taken');
  assert.equal(byAddr.get(fnObjcStubCaller.toString())?.kind, 'objc-selector-name');
  assert.equal(byAddr.get(fnObjcSelrefCaller.toString())?.kind, 'objc-selector-name');
  assert.equal(byAddr.get(fnVtableCtor.toString())?.kind, 'vtable-slot');
  assert.equal(byAddr.get(fnVtableBlrCaller.toString())?.kind, 'vtable-slot');

  // Completeness on limited query
  const limited = program.callersOf(fnTarget, { limit: 2, include: program.edgeKinds.CANDIDATE });
  assert.equal(limited.length, 2);
  assert.equal(limited.complete, false);
  assert.equal(limited.queryLimited, true);
  assert.equal(limited.incompleteReason, 'query-limit');
});

test('L4: multi-hop BFS (string -> relay -> relay -> indirect blr -> write fn) ranks write fn in top 3', async () => {
  const goal = goalFromPreset('hp');
  const fnLog = 0x1000n;       // hop 0: string-only relay (no store/RMW)
  const fnRelay = 0x2000n;     // hop 1: direct caller of fnLog (no store/RMW)
  const fnWrite = 0x3000n;     // hop 2: indirect caller (address-taken/blr) with clamped RMW!
  const fnOtherLog = 0x4000n;  // another string-only relay
  const strAddr = 0x8000n;

  const symbols = makeSymbols([
    { start: fnLog, end: 0x1080n, name: null },
    { start: fnRelay, end: 0x2080n, name: null },
    { start: fnWrite, end: 0x3080n, name: null },
    { start: fnOtherLog, end: 0x4080n, name: null },
  ]);

  // Build kinds array: fnLog/fnRelay/fnOtherLog have 0 stores; fnWrite has stores!
  const wordsCount = 0x4000 / 4;
  const kinds = new Uint8Array(wordsCount);
  // fnWrite at 0x3000 (word offset 0x2000/4 = 2048): mark store + indcall
  kinds[0x2000 / 4] = KIND.LOAD;
  kinds[0x2004 / 4] = KIND.ARITH;
  kinds[0x2008 / 4] = KIND.STORE;
  kinds[0x200c / 4] = KIND.INDCALL;
  // fnLog at 0x1000 (word offset 0): load + call only, no store
  kinds[0] = KIND.LOAD;
  kinds[1] = KIND.CALL;

  const program = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from([0x2020n]),
    callTo: BigUint64Array.from([fnLog]),
    refFrom: BigUint64Array.from([0x3010n]),
    refTo: BigUint64Array.from([fnRelay]),
    refKind: Uint8Array.from([0]), // fnWrite takes address of fnRelay (blr indirect call)
    indirectResolvedCalls: [{ from: fnWrite, to: fnRelay, site: 0x3010n, how: 'blr-const' }],
    kinds,
    kindsCovered: wordsCount,
    words: wordsCount,
  }, symbols, { vmAddr: 0x1000n, size: 0x4000n });

  const ranked = [
    {
      addr: fnLog,
      name: null,
      strings: [{ text: 'HP is low', addr: strAddr, site: 0x1010n, users: 1, score: 15 }],
      reasons: [{ code: 'string-ref', points: 20, detail: { text: 'HP is low', addr: strAddr } }],
      stats: program.statsOf(fnLog, 0x1080n),
    },
    {
      addr: fnOtherLog,
      name: null,
      strings: [{ text: 'HP display', addr: strAddr + 0x20n, site: 0x4010n, users: 2, score: 12 }],
      reasons: [{ code: 'string-ref', points: 16, detail: { text: 'HP display', addr: strAddr + 0x20n } }],
      stats: program.statsOf(fnOtherLog, 0x4080n),
    },
  ];

  const analyze = async (addr) => {
    const a = BigInt(addr);
    if (a === fnWrite) {
      return {
        instructions: [
          { address: 0x3000n, mnemonic: 'ldr', operands: 'w8, [x0, #0x20]', memory: { kind: 'load', base: 'x0', disp: 0x20 } },
          { address: 0x3004n, mnemonic: 'sub', operands: 'w8, w8, w1' },
          { address: 0x3008n, mnemonic: 'cmp', operands: 'w8, #0' },
          { address: 0x300cn, mnemonic: 'csel', operands: 'w8, wzr, w8, lt' },
          { address: 0x3010n, mnemonic: 'str', operands: 'w8, [x0, #0x20]', memory: { kind: 'store', base: 'x0', disp: 0x20 } },
        ],
      };
    }
    return {
      instructions: [
        { address: a, mnemonic: 'adrp', operands: 'x0, #0x8000' },
        { address: a + 4n, mnemonic: 'ret', operands: '' },
      ],
    };
  };

  const store = createPinpointEvidenceStore();
  const res = await pinpointFunction({
    goal,
    ranked,
    program,
    symbols,
    analyze,
    evidenceStore: store,
    epoch: 7,
  });

  const top3Addrs = res.candidates.slice(0, 3).map((c) => c.addr);
  assert.ok(top3Addrs.includes(fnWrite), `expected write function 0x3000 in top 3, got ${top3Addrs.map((x) => '0x' + x.toString(16))}`);
  const writeIdx = res.candidates.findIndex((c) => c.addr === fnWrite);
  const logIdx = res.candidates.findIndex((c) => c.addr === fnLog);
  assert.ok(writeIdx < logIdx, 'write function should rank above string-only relay');

  // Verify evidence store contract
  const entries = store.list();
  assert.ok(entries.length > 0);
  const writeEntry = store.get(fnWrite.toString());
  assert.ok(writeEntry);
  assert.equal(writeEntry.address, fnWrite);
  assert.equal(writeEntry.goalId, 'hp');
  assert.equal(writeEntry.epoch, 7);
  assert.equal(typeof writeEntry.score, 'number');
  assert.ok(writeEntry.reasons.some((r) => r.kind === 'indirect-caller' && r.hop === 2));
  assert.ok(writeEntry.reasons.some((r) => r.kind === 'rmw' || r.kind === 'store'));
});

test('L4: caller BFS budget exceedance sets partial=true with reason code and deduplicates addresses & categories', async () => {
  const goal = goalFromPreset('money');
  const fnSeed = 0x1000n;
  const callers = [0x2000n, 0x2100n, 0x2200n, 0x2300n, 0x2400n];
  const symbols = makeSymbols([
    { start: fnSeed, end: 0x1040n, name: null },
    ...callers.map((a) => ({ start: a, end: a + 0x40n, name: null })),
  ]);

  const program = new ProgramIndex({
    vmAddr: 0x1000n,
    callFrom: BigUint64Array.from(callers.map((a) => a + 0x10n)),
    callTo: BigUint64Array.from(callers.map(() => fnSeed)),
  }, symbols, { vmAddr: 0x1000n, size: 0x2000n });

  // Duplicate fnSeed in ranked to verify deduplication
  const ranked = [
    { addr: fnSeed, name: null, strings: [{ text: 'coin', addr: 0x9000n, users: 1, score: 10 }], reasons: [{ code: 'string-ref', points: 10, detail: { text: 'coin' } }] },
    { addr: fnSeed, name: null, strings: [{ text: 'gold', addr: 0x9020n, users: 1, score: 10 }], reasons: [{ code: 'string-ref', points: 10, detail: { text: 'gold' } }] },
  ];

  const res = await pinpointFunction({
    goal,
    ranked,
    program,
    symbols,
    callerNodeBudget: 2,
  });

  assert.equal(res.partial, true);
  assert.equal(res.partialReason, 'caller-node-budget');
  const addrs = res.candidates.map((c) => c.addr.toString());
  assert.equal(new Set(addrs).size, addrs.length, 'candidates must have zero duplicate function addresses');

  // Category deduplication
  const withDups = [...GOALS, GOALS[0], { ...GOALS[1], id: 'dup_attack_id' }];
  const deduped = dedupeGoalCategories(withDups);
  assert.equal(deduped.length, GOALS.length);
  const labels = deduped.map((g) => goalLabel(g));
  assert.equal(new Set(labels).size, labels.length);
});

test('L4: pinpointEvidence store clear() resets previous search and handles get/list contract', () => {
  const store = createPinpointEvidenceStore();
  recordPinpointEvidence(store, {
    goal: goalFromPreset('hp'),
    query: 'HP',
    epoch: 1,
    candidates: [{ addr: 0x1000n, score: 3.5, evidence: [] }],
  });
  assert.equal(store.list().length, 1);
  assert.equal(store.get('4096')?.score, 3.5);

  // Next search clears previous results
  recordPinpointEvidence(store, {
    goal: { free: true, text: 'custom query' },
    query: 'custom query',
    epoch: 2,
    candidates: [{ addr: 0x2000n, score: 4.2, evidence: [] }],
  });
  assert.equal(store.list().length, 1);
  assert.equal(store.get('4096'), null);
  assert.equal(store.get('8192')?.goalId, null);
  assert.equal(store.get('8192')?.query, 'custom query');
  assert.equal(store.get('8192')?.rank, 1);
  assert.equal(store.get('8192')?.epoch, 2);

  store.clear();
  assert.deepEqual(store.list(), []);
});
