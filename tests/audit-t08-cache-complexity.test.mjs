import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { InvestigationService } from '../js/analysis/investigation-service.js';
import { ProgramIndex } from '../js/program.js';
import { lruGet, lruSet } from '../js/cache/lru.js';
import { App } from '../js/app.js';

function makeStringScanApp(regionCount = 12) {
  const regions = [];
  for (let i = 0; i < regionCount; i++) {
    regions.push({
      id: `seg_${i}`,
      section: '__cstring',
      vmAddr: BigInt(0x10000 + i * 0x1000),
      size: 64n,
      exec: false,
      flags: 0,
    });
  }
  const backend = {
    gen: 1,
    async strings(opts, _onProgress) {
      return {
        results: [
          { addr: 0x10000n, text: `str_${opts.regionId}`, region: opts.regionId },
        ],
        scannedBytes: 64,
        complete: true,
        cancelled: false,
      };
    },
  };
  const storeData = { sliceIndex: 0, regions };
  return {
    backend,
    store: { get: (k) => storeData[k] },
    symbols: { gen: 1 },
    stringIndex: null,
    regions,
  };
}

test('T08-1a: continueStrings does not accumulate settled strings-continue entries in shared map within an epoch', async () => {
  const app = makeStringScanApp(10);
  const service = new InvestigationService(app);
  const budget = { strings: { inputBytes: 64, resultLimit: 1000, estimatedHeapBytes: 1024 * 1024 } };

  let rows = await service.collectStrings({ budget });
  let steps = 0;
  while (rows && rows.canContinue && steps < 20) {
    rows = await service.continueStrings({ budget });
    steps++;
  }
  assert.ok(steps >= 5, `expected multiple continuation steps, got ${steps}`);
  const continueKeys = [...service.shared.keys()].filter((k) => k.startsWith('strings-continue:'));
  assert.equal(
    continueKeys.length,
    0,
    `expected 0 strings-continue entries after completion, got ${continueKeys.length}: ${continueKeys.slice(0, 5).join(', ')}`
  );
});

test('T08-1b: epoch change clears _stringScanState in #invalidateCaches immediately', async () => {
  const app = makeStringScanApp(4);
  const service = new InvestigationService(app);
  const budget = { strings: { inputBytes: 64, resultLimit: 1000, estimatedHeapBytes: 1024 * 1024 } };

  await service.collectStrings({ budget });
  assert.ok(service._stringScanState != null, 'precondition: _stringScanState should be populated after collectStrings');

  // Switch epoch and trigger cache sync via another method (not continueStrings)
  app.backend.gen = 2;
  await service.ensureMetadata();
  assert.equal(
    service._stringScanState,
    null,
    'expected _stringScanState to be cleared on epoch invalidation without waiting for continueStrings'
  );
});

test('T08-1c: ensureMetadata retries after partial producer failure in the same epoch', async () => {
  let objcAttempts = 0;
  let swiftAttempts = 0;
  const app = {
    backend: { gen: 1 },
    store: { get: (k) => (k === 'sliceIndex' ? 0 : null) },
    fields: null,
    objcModel: null,
    swiftModel: null,
    ensureObjc: async () => {
      objcAttempts++;
      if (objcAttempts === 1) throw new Error('transient objc failure');
      app.objcModel = { classes: [{ name: 'Foo' }] };
      return app.objcModel;
    },
    ensureSwift: async () => {
      swiftAttempts++;
      app.swiftModel = { types: [{ name: 'Bar' }] };
      return app.swiftModel;
    },
  };
  const service = new InvestigationService(app);

  const first = await service.ensureMetadata();
  assert.equal(first.complete, false);
  assert.equal(objcAttempts, 1);
  assert.equal(swiftAttempts, 1);

  const second = await service.ensureMetadata();
  assert.equal(second.complete, true, 'second call after partial failure must retry and succeed');
  assert.equal(objcAttempts, 2, 'ensureObjc should have been retried');

  // Once complete, third call must reuse the cached complete metadata.
  const third = await service.ensureMetadata();
  assert.equal(third.complete, true);
  assert.equal(objcAttempts, 2, 'complete metadata should stay memoized in the same epoch');
});

test('T08-1d: collectShapes retries when ensureShapes returns null/incomplete', async () => {
  let attempts = 0;
  const app = {
    backend: { gen: 1 },
    store: { get: () => null },
    shapes: null,
    ensureShapes: async () => {
      attempts++;
      if (attempts === 1) return null;
      if (attempts === 2) return Object.assign(new Map(), { complete: false });
      const s = Object.assign(new Map([['k', { ok: true }]]), { complete: true });
      app.shapes = s;
      return s;
    },
  };
  const service = new InvestigationService(app);

  const r1 = await service.collectShapes();
  assert.equal(r1, null);
  assert.equal(attempts, 1);

  const r2 = await service.collectShapes();
  assert.equal(r2.complete, false);
  assert.equal(attempts, 2, 'collectShapes must retry after null result');

  const r3 = await service.collectShapes();
  assert.equal(r3.complete, true);
  assert.equal(attempts, 3, 'collectShapes must retry after incomplete result');

  const r4 = await service.collectShapes();
  assert.strictEqual(r4, r3);
  assert.equal(attempts, 3, 'complete shapes should be memoized');
});

function makeLargeProgram({ numFunctions = 500, numEdges = 5000 } = {}) {
  const fnAddrs = new BigUint64Array(numFunctions);
  const fnEnds = new BigUint64Array(numFunctions);
  const names = [];
  for (let i = 0; i < numFunctions; i++) {
    const start = BigInt(0x100000 + i * 0x100);
    fnAddrs[i] = start;
    fnEnds[i] = start + 0x100n;
    names.push(`fn_${i}`);
  }
  const symbols = {
    gen: 1,
    addrs: fnAddrs,
    ends: fnEnds,
    names,
    count: numFunctions,
    nameAt: (addr) => {
      const idx = Number((addr - 0x100000n) / 0x100n);
      return idx >= 0 && idx < numFunctions ? names[idx] : null;
    },
    functionCount: numFunctions,
    functionStartAt: (addr) => {
      const idx = Number((addr - 0x100000n) / 0x100n);
      return idx >= 0 && idx < numFunctions ? fnAddrs[idx] : null;
    },
    functionAt: (addr) => {
      const idx = Number((addr - 0x100000n) / 0x100n);
      return idx >= 0 && idx < numFunctions ? { start: fnAddrs[idx], end: fnEnds[idx], name: names[idx] } : null;
    },
  };
  const indirectResolvedCalls = [];
  const vtableCallSites = [];
  const vtables = [];
  for (let i = 0; i < numEdges; i++) {
    const fromIdx = i % numFunctions;
    const toIdx = (i * 7 + 3) % numFunctions;
    const from = fnAddrs[fromIdx];
    const to = fnAddrs[toIdx];
    indirectResolvedCalls.push({
      from,
      site: from + 0x10n,
      to,
      how: 'constant-blr',
    });
    const vtAddr = BigInt(0x500000 + (i % 50) * 0x100);
    if (i < 50) {
      vtables.push({
        addr: vtAddr,
        className: `Cls_${i}`,
        slots: [fnAddrs[i % numFunctions], fnAddrs[(i + 1) % numFunctions]],
      });
    }
    vtableCallSites.push({
      caller: from,
      site: from + 0x20n,
      vtableAddr: vtAddr,
      slotIndex: i % 2,
      target: to,
      className: `Cls_${i % 50}`,
      uniqueOverride: i % 3 === 0,
      hierarchyComplete: true,
      overrideCount: i % 3 === 0 ? 1 : 2,
    });
  }
  const program = new ProgramIndex(
    {
      callFrom: new BigUint64Array(0),
      callTo: new BigUint64Array(0),
      callKind: new Uint8Array(0),
      refFrom: new BigUint64Array(0),
      refTo: new BigUint64Array(0),
      indirectResolvedCalls,
      vtableCallSites,
      vtables,
      complete: true,
    },
    symbols,
    { id: 'text', vmAddr: 0x100000n, size: BigInt(numFunctions * 0x100) }
  );
  return { program, fnAddrs };
}

test('T08-2a: ProgramIndex secondary indices invalidate on attachStructuralIndirectData and match linear scan', () => {
  const { program, fnAddrs } = makeLargeProgram({ numFunctions: 50, numEdges: 100 });
  const target = fnAddrs[10];
  const caller = fnAddrs[5];
  const extraCaller = fnAddrs[12];
  const extraTarget = fnAddrs[25];

  // Prime any secondary index
  const beforeCallers = program.callersOf(target, { include: ['indirect-resolved', 'vtable-slot'] });
  const beforeCallees = program.calleesOf(caller, { include: ['indirect-resolved', 'vtable-slot'] });

  // Mutate via attachStructuralIndirectData
  program.attachStructuralIndirectData({
    indirectResolvedCalls: [
      { from: extraCaller, site: extraCaller + 0x40n, to: target, how: 'late-resolved' },
      { from: caller, site: caller + 0x44n, to: extraTarget, how: 'late-resolved' },
    ],
    vtableCallSites: [
      { caller: extraCaller, site: extraCaller + 0x48n, vtableAddr: 0x900000n, slotIndex: 0, target, uniqueOverride: false },
      { caller, site: caller + 0x4cn, vtableAddr: 0x900000n, slotIndex: 0, target: extraTarget, uniqueOverride: false },
    ],
  });

  const afterCallers = program.callersOf(target, { include: ['indirect-resolved', 'vtable-slot'] });
  assert.ok(afterCallers.length >= beforeCallers.length + 2, 'callersOf must reflect newly attached indirect & vtable calls');
  assert.ok(afterCallers.some((e) => e.from === extraCaller && e.kind === 'indirect-resolved'));
  assert.ok(afterCallers.some((e) => e.from === extraCaller && e.kind === 'vtable-slot'));

  const afterCallees = program.calleesOf(caller, { include: ['indirect-resolved', 'vtable-slot'] });
  assert.ok(afterCallees.length >= beforeCallees.length + 2, 'calleesOf must reflect newly attached indirect & vtable calls');
  assert.ok(afterCallees.some((e) => e.to === extraTarget && e.kind === 'indirect-resolved'));
  assert.ok(afterCallees.some((e) => e.to === extraTarget && e.kind === 'vtable-slot'));

  // Parity check against explicit per-call override (which bypasses instance index)
  const overrideCallers = program.callersOf(target, {
    include: ['indirect-resolved', 'vtable-slot'],
    indirectResolvedCalls: program.indirectResolvedCalls.slice(),
    vtableCallSites: program.vtableCallSites.slice(),
  });
  assert.equal(afterCallers.length, overrideCallers.length);
  assert.deepEqual(
    afterCallers.map((e) => `${e.from}:${e.site}:${e.kind}`),
    overrideCallers.map((e) => `${e.from}:${e.site}:${e.kind}`)
  );

  const overrideCallees = program.calleesOf(caller, {
    include: ['indirect-resolved', 'vtable-slot'],
    indirectResolvedCalls: program.indirectResolvedCalls.slice(),
    vtableCallSites: program.vtableCallSites.slice(),
  });
  assert.equal(afterCallees.length, overrideCallees.length);
  assert.deepEqual(
    afterCallees.map((e) => `${e.to}:${e.site}:${e.kind}`),
    overrideCallees.map((e) => `${e.to}:${e.site}:${e.kind}`)
  );
});

test('T08-2b: ProgramIndex secondary indices benchmark (5000 indirect + 5000 vtable, 500 queries)', () => {
  const { program, fnAddrs } = makeLargeProgram({ numFunctions: 500, numEdges: 5000 });
  const { indirectResolvedCalls, vtableCallSites } = program;

  const tLinear0 = performance.now();
  let linearEdges = 0;
  for (let i = 0; i < fnAddrs.length; i++) {
    const c1 = program.callersOf(fnAddrs[i], {
      include: ['indirect-resolved', 'vtable-slot'],
      indirectResolvedCalls,
      vtableCallSites,
    });
    const c2 = program.calleesOf(fnAddrs[i], {
      include: ['indirect-resolved', 'vtable-slot'],
      indirectResolvedCalls,
      vtableCallSites,
    });
    linearEdges += c1.length + c2.length;
  }
  const linearMs = performance.now() - tLinear0;

  const tIdx0 = performance.now();
  let totalEdges = 0;
  for (let i = 0; i < fnAddrs.length; i++) {
    const c1 = program.callersOf(fnAddrs[i], { include: ['indirect-resolved', 'vtable-slot'] });
    const c2 = program.calleesOf(fnAddrs[i], { include: ['indirect-resolved', 'vtable-slot'] });
    totalEdges += c1.length + c2.length;
  }
  const indexedMs = performance.now() - tIdx0;
  const speedup = linearMs / Math.max(indexedMs, 0.01);
  console.log(`[T08-BENCH] ProgramIndex 500 callersOf + 500 calleesOf over 5000+5000 edges: linear=${linearMs.toFixed(2)} ms, indexed=${indexedMs.toFixed(2)} ms, speedup=${speedup.toFixed(2)}x (edges=${totalEdges})`);
  assert.equal(totalEdges, linearEdges, 'indexed and linear edge totals must match');
  assert.ok(totalEdges > 0);
  assert.ok(speedup >= 3, `expected secondary indices >= 3x faster than linear scan, got ${speedup.toFixed(2)}x (linear=${linearMs.toFixed(2)}ms, indexed=${indexedMs.toFixed(2)}ms)`);
});

test('T08-1e: ensureMetadata retries when a settled metadata cache entry has null value', async () => {
  let objcAttempts = 0;
  const app = {
    backend: { gen: 1 },
    store: { get: (k) => (k === 'sliceIndex' ? 0 : null) },
    fields: null,
    objcModel: null,
    swiftModel: null,
    ensureObjc: async () => {
      objcAttempts++;
      app.objcModel = { classes: [{ name: 'Recovered' }] };
      return app.objcModel;
    },
  };
  const service = new InvestigationService(app);
  // Seed a settled null entry directly for the current epoch
  service.shared.set('metadata:1', {
    settled: true,
    value: null,
    waiters: 0,
    controller: new AbortController(),
    promise: Promise.resolve(null),
  });

  const res = await service.ensureMetadata();
  assert.equal(res.complete, true, 'ensureMetadata must retry when settled value is null');
  assert.equal(objcAttempts, 1, 'ensureObjc must have been invoked after null settled entry');
});

test('T08-2c: ProgramIndex protects secondary indices against in-place mutation, constant-length replacement, and indexes item.addr unowned sites', () => {
  const { program, fnAddrs } = makeLargeProgram({ numFunctions: 20, numEdges: 0 });
  const caller = fnAddrs[1];
  const oldTarget = fnAddrs[2];
  const newTarget = fnAddrs[3];
  const inputIndirect = [
    { addr: caller + 0x10n, to: oldTarget, how: 'unowned-addr-only' }, // no from/caller, only addr
  ];
  const inputVtable = [
    { caller, site: caller + 0x20n, vtableAddr: 0x900000n, slotIndex: 0, target: oldTarget, uniqueOverride: true },
  ];

  program.attachStructuralIndirectData({
    indirectResolvedCalls: inputIndirect,
    vtableCallSites: inputVtable,
  });

  // 1. Caller mutating original input array must NOT affect ProgramIndex
  inputIndirect[0] = { addr: caller + 0x10n, to: newTarget, how: 'mutated-external' };
  inputVtable[0] = { caller, site: caller + 0x20n, vtableAddr: 0x900000n, slotIndex: 0, target: newTarget, uniqueOverride: true };

  const callersOld = program.callersOf(oldTarget, { include: ['indirect-resolved', 'vtable-slot'] });
  assert.equal(callersOld.length, 1, 'external input mutation must not corrupt indexed entries');
  assert.equal(callersOld[0].count, 2, 'both indirect-resolved and uniqueOverride vtable edges must be counted');
  assert.equal(program.callersOf(newTarget, { include: ['indirect-resolved', 'vtable-slot'] }).length, 0);

  // Unowned item.addr-only entry must be discoverable via calleesOf too
  const calleesOld = program.calleesOf(caller, { include: ['indirect-resolved', 'vtable-slot'] });
  assert.ok(calleesOld.some((e) => e.to === oldTarget && e.kind === 'indirect-resolved' && e.site === caller + 0x10n));

  // 2. Direct in-place mutation of exposed array must fail loudly (frozen snapshot)
  assert.throws(() => {
    program.indirectResolvedCalls[0] = { from: caller, site: caller + 0x10n, to: newTarget };
  }, TypeError, 'indirectResolvedCalls snapshot must be frozen against silent in-place mutation');
  assert.throws(() => {
    program.vtableCallSites[0] = { caller, site: caller + 0x20n, vtableAddr: 0x900000n, slotIndex: 0, target: newTarget };
  }, TypeError, 'vtableCallSites snapshot must be frozen against silent in-place mutation');

  // 3. Replacement with a DIFFERENT array of the exact SAME length must invalidate index via setter + revision
  program.indirectResolvedCalls = [{ from: caller, site: caller + 0x10n, to: newTarget, how: 'replaced-same-len' }];
  program.vtableCallSites = [{ caller, site: caller + 0x20n, vtableAddr: 0x900000n, slotIndex: 0, target: newTarget, uniqueOverride: true }];

  assert.equal(program.callersOf(oldTarget, { include: ['indirect-resolved', 'vtable-slot'] }).length, 0, 'old target must disappear after constant-length replacement');
  const callersNew = program.callersOf(newTarget, { include: ['indirect-resolved', 'vtable-slot'] });
  assert.equal(callersNew.length, 1, 'new target must appear immediately after constant-length replacement');
  assert.equal(callersNew[0].count, 2, 'both updated edges must be counted');
  const calleesNew = program.calleesOf(caller, { include: ['indirect-resolved', 'vtable-slot'] });
  assert.equal(calleesNew.length, 1);
  assert.equal(calleesNew[0].count, 2);
  assert.equal(calleesNew[0].to, newTarget);

  // 4. Explicit public invalidateIndirectIndices() returns this
  assert.strictEqual(program.invalidateIndirectIndices(), program);
});

test('T08-3: panels-base.js lruGet/lruSet enforce cap, LRU eviction order, canEvict protection, and null-value hits', () => {
  const panelsSrc = readFileSync(resolve('js/panels-base.js'), 'utf8');
  assert.match(panelsSrc, /const PINNED_CACHE_MAX_ENTRIES\s*=\s*128;/);
  assert.match(panelsSrc, /const ROLE_CACHE_MAX_ENTRIES\s*=\s*4096;/);
  assert.match(panelsSrc, /import\s*\{\s*lruGet\s*,\s*lruSet\s*\}\s*from\s*'\.\/cache\/lru\.js';/);

  // 1. LRU eviction order + cap enforcement
  const roleCache = new Map();
  lruSet(roleCache, 'a', { role: 'A' }, 3);
  lruSet(roleCache, 'b', { role: 'B' }, 3);
  lruSet(roleCache, 'c', { role: 'C' }, 3);
  // Touch 'a' so 'b' becomes least-recently-used
  assert.deepEqual(lruGet(roleCache, 'a'), { role: 'A' });
  lruSet(roleCache, 'd', { role: 'D' }, 3);
  assert.equal(roleCache.size, 3);
  assert.equal(roleCache.has('b'), false, 'least-recently-used entry b must be evicted');
  assert.equal(roleCache.has('a'), true, 'refreshed entry a must remain');
  assert.equal(roleCache.has('c'), true);
  assert.equal(roleCache.has('d'), true);

  // 2. null-value cache hit returns null (not undefined) and refreshes recency
  const nullCache = new Map();
  lruSet(nullCache, 'n1', null, 2);
  lruSet(nullCache, 'n2', { ok: true }, 2);
  assert.strictEqual(lruGet(nullCache, 'n1'), null, 'null-value hit must return null');
  assert.strictEqual(lruGet(nullCache, 'missing'), undefined, 'cache miss must return undefined');
  lruSet(nullCache, 'n3', { ok: 3 }, 2);
  assert.equal(nullCache.has('n1'), true, 'refreshed null-value entry must survive eviction');
  assert.equal(nullCache.has('n2'), false, 'older entry n2 must be evicted after null hit refreshed n1');

  // 3. canEvict protection for pinnedCache-style active waiters / unsettled entries
  const pinnedCache = new Map();
  const canEvict = (e) => e.settled && e.waiters === 0;
  lruSet(pinnedCache, 'active', { settled: false, waiters: 1 }, 2, canEvict);
  lruSet(pinnedCache, 'idle', { settled: true, waiters: 0 }, 2, canEvict);
  lruSet(pinnedCache, 'newest', { settled: true, waiters: 0 }, 2, canEvict);
  assert.equal(pinnedCache.size, 2);
  assert.equal(pinnedCache.has('active'), true, 'unsettled/active entry must be protected by canEvict');
  assert.equal(pinnedCache.has('idle'), false, 'oldest evictable entry must be evicted instead');
  assert.equal(pinnedCache.has('newest'), true);
});

test('T08-4: app.js _clearV6AutoDeferTimer and forgetSemantics clear timer with fake timers and guard stale openSeq/abort', () => {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const clearedIds = [];
  const scheduled = [];
  let nextId = 100;

  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++;
    scheduled.push({ id, fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    clearedIds.push(id);
  };

  try {
    const makeFakeApp = () => {
      const app = Object.create(App.prototype);
      app._v6AutoDeferTimer = null;
      app._openSequence = 1;
      app._lifecycleController = new AbortController();
      app.semantic = { regionId: 'r1' };
      app.v6 = { detach() {} };
      app._renderAutoAnalysisStatus = () => {};
      app.store = { set() {}, get() { return null; } };
      app.backend = { gen: 1 };
      app.viewer = null;
      return app;
    };

    // 1. _clearV6AutoDeferTimer clears handle and is idempotent
    const app1 = makeFakeApp();
    app1._v6AutoDeferTimer = globalThis.setTimeout(() => {}, 5000);
    const id1 = app1._v6AutoDeferTimer;
    app1._clearV6AutoDeferTimer();
    assert.deepEqual(clearedIds, [id1]);
    assert.equal(app1._v6AutoDeferTimer, null);
    app1._clearV6AutoDeferTimer();
    assert.equal(clearedIds.length, 1, 'second _clearV6AutoDeferTimer call must be a no-op');

    // 2. forgetSemantics(false) does NOT clear _v6AutoDeferTimer
    const app2 = makeFakeApp();
    app2._v6AutoDeferTimer = globalThis.setTimeout(() => {}, 5000);
    const id2 = app2._v6AutoDeferTimer;
    app2.forgetSemantics(false);
    assert.equal(app2._v6AutoDeferTimer, id2, 'forgetSemantics(false) must preserve _v6AutoDeferTimer');
    assert.equal(clearedIds.includes(id2), false);

    // 3. forgetSemantics(true) clears and nulls _v6AutoDeferTimer
    app2.forgetSemantics(true);
    assert.equal(app2._v6AutoDeferTimer, null, 'forgetSemantics(true) must clear and null _v6AutoDeferTimer');
    assert.equal(clearedIds.includes(id2), true);

    // 4. Verify stale openSeq / aborted signal callback guard in app.js source & simulate execution
    const src = readFileSync(resolve('js/app.js'), 'utf8');
    const timerIdx = src.indexOf('this._v6AutoDeferTimer = setTimeout(');
    assert.ok(timerIdx >= 0, 'setTimeout for _v6AutoDeferTimer must exist');
    const timerBlock = src.slice(timerIdx, timerIdx + 360);
    assert.match(timerBlock, /openSeq\s*===\s*this\._openSequence/);
    assert.match(timerBlock, /!this\._lifecycleController\?\.signal\?\.aborted/);
    assert.match(timerBlock, /this\._v6AutoDeferTimer\s*=\s*null/);
    assert.match(src, /this\._openSequence\s*=\s*\(this\._openSequence\s*\|\|\s*0\)\s*\+\s*1;[\s\S]{0,600}_clearV6AutoDeferTimer\(\)/);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('T08-5a (HeyDeer #1): continueStrings preserves epochReset=true even when #invalidateCaches cleared _stringScanState first', async () => {
  const app = makeStringScanApp(4);
  const service = new InvestigationService(app);
  const budget = { strings: { inputBytes: 64, resultLimit: 1000, estimatedHeapBytes: 1024 * 1024 } };

  const first = await service.collectStrings({ budget });
  assert.equal(first.epochReset, false);
  assert.ok(service._stringScanState != null);

  // Switch epoch and trigger #invalidateCaches via another method before continueStrings
  app.backend.gen = 2;
  await service.ensureMetadata();
  assert.equal(service._stringScanState, null, '#invalidateCaches must still release _stringScanState immediately');

  const restarted = await service.continueStrings({ budget });
  assert.equal(restarted.epochReset, true, 'continueStrings must still notify epochReset=true after #invalidateCaches cleared state');
  assert.equal(restarted.cursor.epoch, 2);

  // Subsequent collectStrings after a new epoch clears pending flag so later continueStrings does not falsely notify
  app.backend.gen = 3;
  const fresh = await service.collectStrings({ budget });
  assert.equal(fresh.epochReset, false);
});

function makeMinimalProgram({ indirectResolvedCalls = [], vtableCallSites = [], vtables = [] } = {}) {
  const fnAddrs = new BigUint64Array([0x1000n, 0x2000n, 0x3000n]);
  const fnEnds = new BigUint64Array([0x1200n, 0x2100n, 0x3100n]);
  const names = ['fn_0', 'fn_1', 'fn_2'];
  const symbols = {
    gen: 1,
    addrs: fnAddrs,
    ends: fnEnds,
    names,
    count: fnAddrs.length,
    nameAt: (addr) => {
      const i = fnAddrs.indexOf(addr);
      return i >= 0 ? names[i] : null;
    },
    functionCount: fnAddrs.length,
    functionStartAt: (addr) => {
      for (let i = 0; i < fnAddrs.length; i++) {
        if (addr >= fnAddrs[i] && addr < fnEnds[i]) return fnAddrs[i];
      }
      return null;
    },
    functionAt: (addr) => {
      for (let i = 0; i < fnAddrs.length; i++) {
        if (addr >= fnAddrs[i] && addr < fnEnds[i]) return { start: fnAddrs[i], end: fnEnds[i], name: names[i] };
      }
      return null;
    },
  };
  return new ProgramIndex(
    {
      callFrom: new BigUint64Array(0),
      callTo: new BigUint64Array(0),
      callKind: new Uint8Array(0),
      refFrom: new BigUint64Array(0),
      refTo: new BigUint64Array(0),
      indirectResolvedCalls,
      vtableCallSites,
      vtables,
      complete: true,
    },
    symbols,
    { id: 'text', vmAddr: 0x1000n, size: 0x3000n }
  );
}

test('T08-5b (HeyDeer #2): ProgramIndex clones and freezes indirectResolvedCalls and vtableCallSites records', () => {
  const rec = { from: 0x1000n, to: 0x2000n, site: 0x1004n, how: 'test' };
  const vtRec = { caller: 0x1000n, target: 0x3000n, site: 0x1008n, vtableAddr: 0x5000n, slotIndex: 0 };
  const idx = makeMinimalProgram({
    indirectResolvedCalls: [rec],
    vtableCallSites: [vtRec],
  });
  // Warm indices
  assert.equal(idx.callersOf(0x2000n, { include: ['indirect-resolved'] }).length, 1);
  assert.equal(idx.callersOf(0x3000n, { include: ['vtable-slot'] }).length, 1);

  // Mutate original objects after indexing
  rec.to = 0x3000n;
  vtRec.target = 0x2000n;

  // Stored records must be frozen snapshots unaffected by caller mutations
  assert.equal(Object.isFrozen(idx.indirectResolvedCalls[0]), true);
  assert.equal(Object.isFrozen(idx.vtableCallSites[0]), true);
  assert.equal(idx.indirectResolvedCalls[0].to, 0x2000n);
  assert.equal(idx.vtableCallSites[0].target, 0x3000n);
  assert.equal(idx.callersOf(0x2000n, { include: ['indirect-resolved'] }).length, 1);
  assert.equal(idx.callersOf(0x3000n, { include: ['vtable-slot'] }).length, 1);
});

test('T08-5c (HeyDeer #3): callersOf preserves original vtableCallSites ordering when mixing explicit-target and slot candidates', () => {
  const vtableAddr = 0x8000n;
  const target = 0x2000n;
  const vtables = [{ addr: vtableAddr, className: 'Base', slots: [target] }];
  // Slot candidate appears BEFORE explicit-target candidate, with a later site address.
  // Linear scan processes slotSite first so its provenance (vtableAddr=0x8000n, slotIndex=0)
  // is paired with the caller edge instead of explicitSite's provenance.
  const vtableCallSites = [
    { caller: 0x1000n, site: 0x1020n, vtableAddr: 0x8000n, slotIndex: 0, className: 'SlotClass' },
    { caller: 0x1000n, site: 0x1010n, target, vtableAddr: 0x9000n, slotIndex: 7, className: 'ExplicitClass' },
  ];
  const indexed = makeMinimalProgram({ vtables, vtableCallSites });
  const indexedRes = indexed.callersOf(target, { include: ['vtable-slot'] });
  const linearRes = indexed.callersOf(target, { include: ['vtable-slot'], vtableCallSites });
  assert.deepEqual(indexedRes, linearRes, 'indexed vtableCallSites ordering and provenance must match linear scan exactly');
});

test('T08-5d (HeyDeer #4): _indirectResolvedIndices and _vtableCallSiteIndices respect WorkBudget and do not cache partial builds', () => {
  const indirectResolvedCalls = Array.from({ length: 20 }, (_, i) => ({
    from: 0x1000n, to: 0x2000n + BigInt(i * 4), site: 0x1000n + BigInt(i * 4),
  }));
  const vtableCallSites = Array.from({ length: 20 }, (_, i) => ({
    caller: 0x1000n, target: 0x3000n + BigInt(i * 4), site: 0x1100n + BigInt(i * 4),
    vtableAddr: 0x8000n, slotIndex: i,
  }));
  const idx = makeMinimalProgram({ indirectResolvedCalls, vtableCallSites });

  // Pre-exhausted budget: must not scan records or cache an index
  let spends = 0;
  const exhaustedBudget = { exhausted: true, spend: () => { spends++; return false; } };
  const r1 = idx.callersOf(0x2000n, { include: ['indirect-resolved'], budget: exhaustedBudget });
  assert.equal(r1.budgetExhausted, true);
  assert.equal(spends, 0);
  assert.equal(idx._indirectResolvedIdxSrc, null);

  // Tight budget that exhausts mid-build: must not cache partial index
  let remaining = 5;
  const tightBudget = { exhausted: false, spend: (n = 1) => { remaining -= n; if (remaining < 0) { tightBudget.exhausted = true; return false; } return true; } };
  const r2 = idx.callersOf(0x3000n, { include: ['vtable-slot'], budget: tightBudget });
  assert.equal(r2.budgetExhausted, true);
  assert.equal(idx._vtableCallsIdxSrc, null);

  // Subsequent query with ample budget builds complete index and finds the edge
  const r3 = idx.callersOf(0x3000n, { include: ['vtable-slot'] });
  assert.equal(r3.budgetExhausted, false);
  assert.equal(r3.length, 1);
});

test('T08-5e (HeyDeer #5): ensureMetadata marks complete=false and retries when ensureSwift returns null on a Swift binary', async () => {
  let swiftAttempts = 0;
  const app = {
    backend: { gen: 1 },
    store: {
      get: (k) => {
        if (k === 'sliceIndex') return 0;
        if (k === 'regions') return [{ section: '__swift5_types', vmAddr: 0x1000n, size: 64n }];
        return null;
      },
    },
    fields: null,
    objcModel: null,
    swiftModel: null,
    ensureSwift: async () => {
      swiftAttempts++;
      if (swiftAttempts === 1) return null; // simulates caught error in App.ensureSwift
      app.swiftModel = { types: [{ name: 'RecoveredSwiftType' }] };
      return app.swiftModel;
    },
  };
  const service = new InvestigationService(app);
  const first = await service.ensureMetadata();
  assert.equal(first.complete, false, 'null from ensureSwift on Swift binary must be marked incomplete');
  assert.ok(first.reasons.includes('swift-metadata-unavailable'));

  const second = await service.ensureMetadata();
  assert.equal(swiftAttempts, 2, 'subsequent ensureMetadata call must retry ensureSwift');
  assert.equal(second.complete, true);
  assert.deepEqual(second.swift, { types: [{ name: 'RecoveredSwiftType' }] });
});

