import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { InvestigationService } from '../js/analysis/investigation-service.js';
import { ProgramIndex } from '../js/program.js';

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
  assert.ok(
    continueKeys.length <= 1,
    `expected at most 1 strings-continue entry in shared cache, got ${continueKeys.length}: ${continueKeys.slice(0, 5).join(', ')}`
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

test('T08-3: panels-base.js bounds app.pinnedCache and program.roleCache with LRU eviction', () => {
  const src = readFileSync(resolve('js/panels-base.js'), 'utf8');
  assert.ok(
    /PINNED_CACHE_MAX_ENTRIES|lruSet\(/.test(src),
    'expected bounded LRU eviction policy for app.pinnedCache in js/panels-base.js'
  );
  assert.ok(
    /ROLE_CACHE_MAX_ENTRIES|lruSet\(/.test(src),
    'expected bounded LRU eviction policy for program.roleCache in js/panels-base.js'
  );
});

test('T08-4: app.js clears _v6AutoDeferTimer on forgetSemantics and openSeq transitions', () => {
  const src = readFileSync(resolve('js/app.js'), 'utf8');
  // Check forgetSemantics(dropCache) clears _v6AutoDeferTimer
  const forgetIdx = src.indexOf('forgetSemantics(dropCache)');
  assert.ok(forgetIdx >= 0, 'forgetSemantics method must exist');
  const forgetBlock = src.slice(forgetIdx, forgetIdx + 1200);
  assert.match(
    forgetBlock,
    /clearTimeout\(this\._v6AutoDeferTimer\)|_clearV6AutoDeferTimer\(\)/,
    'forgetSemantics(true) must clear _v6AutoDeferTimer'
  );

  // Check openSeq transition clears _v6AutoDeferTimer
  const openSeqIdx = src.indexOf('this._openSequence = (this._openSequence || 0) + 1;\n    const openSeq = this._openSequence;');
  assert.ok(openSeqIdx >= 0, 'openFile openSeq transition must exist');
  const openSeqBlock = src.slice(openSeqIdx, openSeqIdx + 600);
  assert.match(
    openSeqBlock,
    /clearTimeout\(this\._v6AutoDeferTimer\)|_clearV6AutoDeferTimer\(\)/,
    'openSeq transition must clear _v6AutoDeferTimer'
  );

  // Check timer callback guards on openSeq and clears reference
  const timerIdx = src.indexOf('this._v6AutoDeferTimer = setTimeout(');
  assert.ok(timerIdx >= 0, 'setTimeout for _v6AutoDeferTimer must exist');
  const timerBlock = src.slice(timerIdx, timerIdx + 320);
  assert.match(
    timerBlock,
    /openSeq\s*===\s*this\._openSequence/,
    '_v6AutoDeferTimer callback must guard on openSeq === this._openSequence'
  );
  assert.match(
    timerBlock,
    /this\._v6AutoDeferTimer\s*=\s*null/,
    '_v6AutoDeferTimer callback must null out timer handle on fire'
  );
});
