import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { App } from '../js/app.js';
import { questionGateFor } from '../js/analysis/producer-wait.js';
import { PatchSet } from '../js/patch.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { SymbolIndex } from '../js/symbols.js';
import { ProgramIndex } from '../js/program.js';
import { AnalysisResumeStore, captureAppAnalysisState, applyAppAnalysisState } from '../js/cache/analysis-resume.js';

function sourceApp() {
  const regions = [{ id:'text', section:'.text', exec:true, vmAddr:0x1000n, size:0x100n }];
  const symbols = new SymbolIndex({
    addrs:new BigUint64Array([0x1000n]), kinds:new Uint8Array([0]), names:['_start'], flags:new Uint8Array([1]),
    funcs:new BigUint64Array([0x1000n, 0x1040n]), funcEnds:new BigUint64Array([0x1030n, 0x1070n]), regions,
    functionStartsComplete:true, allSeedsExact:true,
  });
  symbols.functionDiscovery = { complete:true, attempted:true, reasons:[] };
  symbols.guessed = true;
  symbols.functionTopologyRevision = 3;
  symbols.functionTopologyEnds.set('4096', 0x1020n);
  const programScan = {
    regions, vmAddr:0x1000n,
    callFrom:new BigUint64Array([0x1008n]), callTo:new BigUint64Array([0x1040n]), callCount:1,
    refFrom:new BigUint64Array([0x1010n]), refTo:new BigUint64Array([0x1080n]), refKind:new Uint8Array([1]), refCount:1,
    kinds:new Uint8Array([1, 2]), kindsCovered:2, words:2, callsCapped:false, refsCapped:false,
    completeness:{ complete:true, reasons:[] },
  };
  const shapes = new Map([['target:obj:4', { key:'target:obj:4', offset:4, events:2, amountFrom:new Map(), usedAgainst:new Map(), sites:[] }]]);
  Object.defineProperties(shapes, {
    complete:{ value:true, enumerable:false, configurable:true },
    capped:{ value:false, enumerable:false, configurable:true },
    unsupported:{ value:false, enumerable:false, configurable:true },
    incompleteReason:{ value:null, enumerable:false, configurable:true },
  });
  return {
    symbols, programScan, programKey:'text', program:new ProgramIndex(programScan, symbols, regions[0]), shapes,
    stringIndex:{ items:[{ addr:0x1080n, text:'hello' }], complete:true },
    schemas:[{ id:'schema-1', columns:2 }],
    autoReport:{ report:{ stats:{ functions:2, calls:1 } }, key:'text', gen:symbols.gen, snapshotId:'snap-1' },
    lastGoal:{ id:'save-data' },
    store:{ get:(key) => key === 'regions' ? regions : null },
    notes:{ nameEntries:() => [] }, viewer:{ setSymbols(value){ this.value=value; } }, updateChrome(){ this.updated=true; },
    codeRegion(){ return regions[0]; },
  };
}

function targetApp() {
  const regions = [{ id:'text', section:'.text', exec:true, vmAddr:0x1000n, size:0x100n }];
  return {
    symbols:null, program:null, programScan:null, programKey:null, shapes:null, stringIndex:null, schemas:null, autoReport:null, lastGoal:null,
    store:{ get:(key) => key === 'regions' ? regions : null },
    notes:{ nameEntries:() => [] }, viewer:{ setSymbols(value){ this.value=value; } }, updateChrome(){ this.updated=true; },
    codeRegion(){ return regions[0]; },
  };
}

function checkpointFixture() {
  const data = sourceApp();
  const state = { file:{}, fileInfo:{}, sliceIndex:0, regions:data.store.get('regions') };
  const writes = [];
  const app = Object.assign(Object.create(App.prototype), data, {
    backend:{ gen:1, binaryId:'bin' },
    store:{ get:key => state[key] },
    patches:new PatchSet(),
    analysisResume:{ async save(id, slice, patch) { writes.push(structuredClone(patch)); return true; } },
    _lifecycleController:new AbortController(),
    scheduleDeltaSave() {},
  });
  return { app, state, writes };
}

test('REG-QUESTION-CHECKPOINT: collect completed phases and capture only once after the last question', async () => {
  const { app, writes } = checkpointFixture();
  let captures = 0;
  const names = app.symbols.names;
  Object.defineProperty(app.symbols, 'names', { get() { ++captures; return names; } });
  const gate = questionGateFor(app);
  const first = deferredResume(), last = deferredResume();
  const ask = gate.run(() => first.promise), overlap = gate.run(() => last.promise);
  const symbols = app.persistAnalysisSession(['symbols'], { automatic:true });
  app.stringIndex = null;
  await app.ensureStrings();
  const graph = app.persistAnalysisSession(['symbols','programScan','programKey'], { automatic:true });
  first.resolve();
  await ask;
  assert.equal(captures, 0, 'no symbol projection while a question is running');
  assert.equal(writes.length, 0);
  names[0] = '_latest';
  last.resolve();
  await overlap;
  assert.deepEqual(await Promise.all([symbols,graph]), [true,true]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].symbols.names[0], '_latest');
  assert.equal(writes[0].programScan.callCount, 1);
  assert.deepEqual(writes[0].stringIndexV2, app.stringIndex);
  assert.equal(Object.hasOwn(writes[0], 'shapes'), false);
  assert.equal(await app.persistAnalysisSession(['shapes'], { automatic:true }), true);
  assert.equal(writes.length, 2, 'background checkpoints continue without another question');
});

test('REG-QUESTION-CHECKPOINT: stage completion requests a full save, explicit and page-hide saves stay immediate', async () => {
  const { app, writes } = checkpointFixture();
  const hold = deferredResume();
  const asked = questionGateFor(app).run(() => hold.promise);
  const providers = app._buildV6AutoProviders(1, 0);
  const batch = app.persistAnalysisSession(['symbols'], { automatic:true });
  providers.onStageComplete('names', {});
  await Promise.resolve();
  assert.equal(writes.length, 0);
  const partial = app.persistAnalysisSession(['lastGoal']);
  assert.equal(writes.length, 1);
  assert.equal(await partial, true);
  assert.equal(Object.hasOwn(writes[0], 'symbols'), false);
  hold.resolve();
  await asked;
  assert.equal(await batch, true);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].programScan.callCount, 1);
  const next = deferredResume();
  const asking = questionGateFor(app).run(() => next.promise);
  const pending = app.persistAnalysisSession(['symbols'], { automatic:true });
  const immediate = app.persistAnalysisSession();
  assert.equal(writes.length, 3);
  assert.equal(await immediate, true);
  next.resolve();
  await asking;
  await pending;
  assert.equal(writes.length, 3, 'full save superseded the pending batch');
});

test('REG-QUESTION-CHECKPOINT: no delayed capture across source changes or disposal', async () => {
  const changes = [
    ({app}) => { ++app.backend.gen; },
    ({app}) => { app.backend.binaryId = 'other'; },
    ({app}) => { app.analysisResume = { ...app.analysisResume }; },
    ({state}) => { state.fileInfo = {}; },
    ({state}) => { state.file = {}; },
    ({state}) => { state.sliceIndex = 1; },
    ({app}) => { app.patches.add(4n,[0],[1]); },
    ({app}) => { app._lifecycleController.abort(); },
  ];
  for (const change of changes) for (const replace of [false, true]) {
    const fixture = checkpointFixture();
    const { app, writes } = fixture;
    const hold = deferredResume();
    const asked = questionGateFor(app).run(() => hold.promise);
    const old = app.persistAnalysisSession(['symbols'], { automatic:true });
    change(fixture);
    const current = replace && app.persistAnalysisSession(['schemas'], { automatic:true });
    hold.resolve();
    await asked;
    assert.equal(await old, false, String(change));
    const valid = replace && !app._lifecycleController.signal.aborted;
    assert.equal(await current, valid, String(change));
    assert.equal(writes.length, valid ? 1 : 0, String(change));
    assert.equal(writes.some(write => Object.hasOwn(write, 'symbols')), false);
  }
});

test('analysis resume snapshot survives structured clone with typed arrays, BigInt and Map evidence', () => {
  const snapshot = captureAppAnalysisState(sourceApp());
  const cloned = structuredClone(snapshot);
  assert.equal(cloned.symbols.funcs[1], 0x1040n);
  assert.equal(cloned.programScan.callTo[0], 0x1040n);
  assert.equal(cloned.shapes.entries[0][1].amountFrom instanceof Map, true);
  assert.equal(cloned.autoReport.report.stats.functions, 2);
});

test('analysis resume rebuilds SymbolIndex, ProgramIndex and shape metadata', () => {
  const snapshot = structuredClone(captureAppAnalysisState(sourceApp()));
  const app = targetApp();
  assert.equal(applyAppAnalysisState(app, snapshot), true);
  assert.equal(app.symbols instanceof SymbolIndex, true);
  assert.equal(app.symbols.functionCount, 2);
  assert.equal(app.symbols.functionTopologyRevision, 3);
  assert.equal(app.program instanceof ProgramIndex, true);
  assert.equal(app.program.calleesOf(0x1000n, 0x1030n)[0].addr, 0x1040n);
  assert.equal(app.shapes instanceof Map, true);
  assert.equal(app.shapes.complete, true);
  assert.equal(app.stringIndex.items[0].text, 'hello');
  assert.equal(app.autoReport.snapshotId, 'snap-1');
});

test('field-scoped checkpoints only replace completed analysis phases', () => {
  const app = sourceApp();
  const checkpoint = captureAppAnalysisState(app, ['shapes', 'lastGoal']);
  assert.equal(Object.hasOwn(checkpoint, 'shapes'), true);
  assert.equal(Object.hasOwn(checkpoint, 'lastGoal'), true);
  assert.equal(Object.hasOwn(checkpoint, 'symbols'), false);
  assert.equal(Object.hasOwn(checkpoint, 'programScan'), false);
});

test('REG-RESUME-LIVE-REPORT: a report holding functions clears stored autoReport instead of leaving a stale one', async () => {
  const app = sourceApp();
  const tree = { nodes:new Map(), getChildren:() => [] };
  app.autoReport = { report:{ stats:{ functions:2 }, wasmAnalysis:{ virtualTree:tree } }, key:'text' };
  assert.throws(() => structuredClone(app.autoReport), { name:'DataCloneError' });
  const checkpoint = structuredClone(captureAppAnalysisState(app, ['autoReport', 'lastGoal']));
  assert.equal(Object.hasOwn(checkpoint, 'autoReport'), true);
  assert.equal(checkpoint.autoReport, null);
  assert.equal(checkpoint.lastGoal.id, 'save-data');
  assert.equal(structuredClone(captureAppAnalysisState(app)).symbols.funcs[1], 0x1040n);

  // Round-trip: a newer live-tree report + new lastGoal must NOT retain the previous report.
  const store = new AnalysisResumeStore({ indexedDB: createKeyValueIndexedDB(), analysisIdentity: 'reg-live-report' });
  assert.equal(await store.save('bin', 0, captureAppAnalysisState({
    autoReport: { report:{ stats:{ functions:1 } }, key:'text', snapshotId:'snap-old' },
    lastGoal: { id:'old-goal', text:'HP' },
  }, ['autoReport', 'lastGoal'])), true);
  assert.equal(await store.save('bin', 0, captureAppAnalysisState({
    autoReport: { report:{ stats:{ functions:2 }, wasmAnalysis:{ virtualTree:tree } }, key:'text', snapshotId:'snap-new' },
    lastGoal: { id:'new-goal', text:'Damage' },
  }, ['autoReport', 'lastGoal'])), true);
  const loaded = await store.load('bin', 0);
  assert.equal(Object.hasOwn(loaded, 'autoReport'), true);
  assert.equal(loaded.autoReport, null);
  const restored = { autoReport: null, lastGoal: null, updateChrome() {} };
  applyAppAnalysisState(restored, loaded);
  assert.equal(restored.autoReport, null);
  assert.equal(restored.lastGoal.id, 'new-goal');

  // Plain data stays, and an explicit clear still reaches the store.
  app.autoReport.report.wasmAnalysis.virtualTree = null;
  assert.equal(structuredClone(captureAppAnalysisState(app, ['autoReport'])).autoReport.report.stats.functions, 2);
  app.autoReport = null;
  assert.equal(captureAppAnalysisState(app, ['autoReport']).autoReport, null);
});

test('resume store fails soft when IndexedDB is unavailable and app hooks checkpoint each expensive phase', async () => {
  const store = new AnalysisResumeStore({ indexedDB:null });
  assert.equal(await store.load('bin', 0), null);
  assert.equal(await store.save('bin', 0, { shapes:{} }), false);
  const appSource = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const panelSource = fs.readFileSync(new URL('../js/ui/panels/investigation.js', import.meta.url), 'utf8');
  for (const phase of ["['symbols']", "['symbols', 'programScan', 'programKey']", "['shapes']", "['schemas']", "['strings']"]) {
    assert.equal(appSource.includes(`persistAnalysisSession(${phase}, { automatic:true })`), true, `missing checkpoint ${phase}`);
  }
  assert.match(appSource, /restoreLastAnalysisFile\(\)/);
  assert.match(appSource, /saveLastFile\(file/);
  assert.match(panelSource, /persistAnalysisSession\?\.\(\['autoReport', 'lastGoal'\]\)/);
});


function createKeyValueIndexedDB() {
  const records = new Map();
  let created = false;
  function request(result, tx = null) {
    const req = { result:undefined, error:null, onsuccess:null, onerror:null };
    queueMicrotask(() => {
      req.result = result;
      req.onsuccess?.();
      if (tx) queueMicrotask(() => tx.oncomplete?.());
    });
    return req;
  }
  const db = {
    objectStoreNames:{ contains:() => created },
    createObjectStore(){ created = true; return {}; },
    close(){},
    transaction(){
      const tx = { error:null, oncomplete:null, onabort:null, onerror:null };
      tx.objectStore = () => ({
        get(key){ return request(records.has(key) ? structuredClone(records.get(key)) : undefined, tx); },
        put(value, key){ records.set(key, structuredClone(value)); return request(key, tx); },
        delete(key){ records.delete(key); return request(undefined, tx); },
        openKeyCursor(){
          const keys = [...records.keys()];
          let index = 0;
          const req = { result:undefined, error:null, onsuccess:null, onerror:null };
          const step = () => queueMicrotask(() => {
            if (index >= keys.length) {
              req.result = null;
              req.onsuccess?.();
              queueMicrotask(() => tx.oncomplete?.());
              return;
            }
            const key = keys[index++];
            req.result = {
              primaryKey:key,
              delete(){ records.delete(key); },
              continue(){ step(); },
            };
            req.onsuccess?.();
          });
          step();
          return req;
        },
      });
      return tx;
    },
  };
  return {
    records,
    open(){
      const req = { result:db, error:null, onupgradeneeded:null, onsuccess:null, onerror:null, onblocked:null };
      queueMicrotask(() => {
        if (!created) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

test('REG-DEVICE-STRING-RESUME: reopening the same build must not serve pre-filter ELF metadata', async () => {
  const indexedDB = createKeyValueIndexedDB();
  const options = { indexedDB, analysisIdentity:'same-build', storage:null };
  const dynstr = { id:'dyn', section:'.dynstr', size:32n, vmAddr:0x1000n, stringMetadata:true, cstrings:false };
  const payload = { id:'data', section:'.rodata', size:32n, vmAddr:0x2000n, cstrings:true };
  const oldRows = Object.assign([{ addr:0x1001n, text:'libc.so.6', region:{ ...dynstr, stringMetadata:false, cstrings:true } }], { complete:true });
  await new AnalysisResumeStore(options).put('session:elf:0', {
    schemaVersion:2, analysisIdentity:'same-build', binaryId:'elf', sliceIndex:0,
    stringIndex:oldRows, lastGoal:{ id:'keep' },
  });
  const requested = [];
  const state = { fileInfo:{ name:'prog.elf' }, sliceIndex:0, regions:[dynstr, payload] };
  const app = Object.assign(Object.create(App.prototype), targetApp(), {
    analysisResume:new AnalysisResumeStore(options),
    store:{ get:key => state[key] },
    backend:{ gen:1, binaryId:'elf', async strings(request) {
      requested.push(request.regionId);
      return { complete:true, scannedBytes:request.maxBytes, results:[{ addr:0x2000n, text:'libc.so.6' }] };
    } },
  });
  installSharedAppArtifacts(app);
  assert.equal(await app.restoreAnalysisSession('elf', 0), true);
  assert.equal(app.lastGoal.id, 'keep');
  const rows = await app.ensureStrings();
  assert.deepEqual(rows.map(row => [row.addr, row.text]), [[0x2000n, 'libc.so.6']], 'only the genuine payload literal survives');
  assert.deepEqual(requested, ['data']);
  assert.equal(await app.persistAnalysisSession(['strings']), true);
  // An older tab preserves unknown fields while merging its own stale rows.
  const current = await app.analysisResume.get('session:elf:0');
  await app.analysisResume.put('session:elf:0', { ...current, stringIndex:oldRows });
  app.stringIndex = null;
  app.analysisResume = new AnalysisResumeStore(options);
  assert.equal(await app.restoreAnalysisSession('elf', 0), true);
  assert.deepEqual(app.stringIndex, rows);
  assert.equal(app.lastGoal.id, 'keep');
});

test('REG-DEVICE-STRING-RESUME: discard legacy cursors even across independent saves, retain current raw rows', async () => {
  const store = new AnalysisResumeStore({ indexedDB:createKeyValueIndexedDB(), analysisIdentity:'same-build' });
  const cursor = { regionIndex:1, byteOffset:64, acceptedInRegion:1, epoch:1, sliceIndex:0 };
  const partial = Object.assign([{ addr:1n, text:'libc.so.6' }], { complete:false, canContinue:true, cursor });
  const legacy = { schemaVersion:2, analysisIdentity:'same-build', binaryId:'bin', sliceIndex:0, stringIndex:partial };
  const app = targetApp();
  assert.equal(applyAppAnalysisState(app, structuredClone(legacy)), false);
  assert.equal(app.stringIndex, null);
  await store.put('session:bin:0', legacy);
  assert.equal(Object.hasOwn(await store.load('bin', 0), 'stringIndex'), false);
  await store.save('bin', 0, captureAppAnalysisState(sourceApp(), ['symbols']));
  assert.equal(Object.hasOwn(await store.get('session:bin:0'), 'stringIndex'), false);
  assert.equal(applyAppAnalysisState(app, await store.load('bin', 0)), true);
  assert.equal(app.symbols.functionCount, 2);
  assert.equal(app.stringIndex, null);

  const raw = Object.assign([{ addr:1n, text:'libc.so.6', region:{ id:'raw', vmAddr:0n } }], { complete:false, canContinue:true, cursor });
  await store.save('bin', 0, captureAppAnalysisState({ stringIndex:raw }, ['strings']));
  await store.save('bin', 0, captureAppAnalysisState(sourceApp(), ['lastGoal']));
  assert.equal(applyAppAnalysisState(app, await store.load('bin', 0)), true);
  assert.deepEqual(app.stringIndex, raw);
  assert.equal(app.lastGoal.id, 'save-data');
});

test('analysis identity rollover cannot bless stale phase data during the first new save', async () => {
  const indexedDB = createKeyValueIndexedDB();
  const oldStore = new AnalysisResumeStore({ indexedDB, analysisIdentity:'build-old', storage:null });
  await oldStore.save('bin-a', 0, captureAppAnalysisState(sourceApp(), ['strings', 'lastGoal']));

  const newStore = new AnalysisResumeStore({ indexedDB, analysisIdentity:'build-new', storage:null });
  await newStore.save('bin-a', 0, { lastGoal:{ id:'new' } });
  const restored = await newStore.load('bin-a', 0);
  assert.equal(restored.lastGoal.id, 'new');
  assert.equal(Object.hasOwn(restored, 'stringIndex'), false, 'old-build phase data must not survive a new-build partial checkpoint');
  const app = targetApp();
  assert.equal(applyAppAnalysisState(app, restored), true);
  assert.equal(app.stringIndex, null);
});

test('corrupt compound snapshot is rejected atomically without partially replacing live analysis state', () => {
  const source = sourceApp();
  const snapshot = structuredClone(captureAppAnalysisState(source));
  snapshot.programScan.callFrom = { length:1 };
  const app = targetApp();
  const sentinelSymbols = source.symbols;
  app.symbols = sentinelSymbols;
  app.stringIndex = { items:[{ text:'live' }] };
  assert.equal(applyAppAnalysisState(app, snapshot), false);
  assert.equal(app.symbols, sentinelSymbols);
  assert.equal(app.stringIndex.items[0].text, 'live');
  assert.equal(app.program, null);
});

test('last binary and session survive a fresh store instance and metadata update avoids losing the saved file', async () => {
  const indexedDB = createKeyValueIndexedDB();
  let persistCalls = 0;
  const storage = { persisted:async () => false, persist:async () => { persistCalls++; return true; } };
  const store = new AnalysisResumeStore({ indexedDB, analysisIdentity:'build-a', storage });
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const file = {
    name:'game.bin', type:'application/octet-stream', size:bytes.byteLength, lastModified:123,
    slice(start, end, type){ return new Blob([bytes.slice(start, end)], { type }); },
  };
  assert.equal(await store.saveLastFile(file, { sliceIndex:0 }), true);
  assert.equal(await store.updateLastFileMeta({ binaryId:'hash-a', sliceIndex:0 }), true);
  await store.save('hash-a', 0, { lastGoal:{ id:'resume-me' } });

  const reloaded = new AnalysisResumeStore({ indexedDB, analysisIdentity:'build-a', storage });
  const savedFile = await reloaded.loadLastFile();
  const savedSession = await reloaded.load('hash-a', 0);
  assert.equal(savedFile.name, 'game.bin');
  assert.equal(savedFile.binaryId, 'hash-a');
  assert.equal(savedFile.size, 4);
  assert.equal(savedSession.lastGoal.id, 'resume-me');
  assert.equal(persistCalls, 1);
});

function deferredResume() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function swiftWarmupFixture(analysisResumeReady, swiftModel = null) {
  let regionReads = 0;
  const app = Object.assign(Object.create(App.prototype), {
    analysisResumeReady,
    backend: { gen: 1 },
    store: {
      get(key) {
        if (key !== 'regions') return null;
        regionReads++;
        return [];
      },
    },
    swiftModel,
    swiftRuntime: swiftModel ? {} : null,
  });
  return { app, regionReads: () => regionReads };
}

test('Swift warmup cannot read metadata or settle while analysis resume is pending', async () => {
  const ready = deferredResume();
  const { app, regionReads } = swiftWarmupFixture(ready.promise);
  let settled = false;
  const warmup = app.ensureSwift().then((result) => { settled = true; return result; });
  try {
    await Promise.resolve();
    assert.equal(regionReads(), 0, 'metadata discovery waits for resume');
    assert.equal(settled, false);
  } finally {
    ready.resolve(true);
  }
  assert.equal(await warmup, null, 'binary with no Swift regions needs no model');
  assert.equal(regionReads(), 1, 'warmup proceeds after resume completes');
});

test('Swift warmup returns the model restored during the checkpoint, not the previous model', async () => {
  const ready = deferredResume();
  const priorModel = { name: 'previous' };
  const restoredModel = { name: 'restored' };
  const { app, regionReads } = swiftWarmupFixture(ready.promise, priorModel);
  const warmup = app.ensureSwift();
  app.swiftModel = restoredModel;
  ready.resolve(true);
  assert.equal(await warmup, restoredModel);
  assert.equal(regionReads(), 0, 'a restored model does not start redundant discovery');
});

test('Swift warmup still checks metadata after a rejected resume or without a checkpoint', async () => {
  const ready = deferredResume();
  // Keep a deliberately rejected fixture promise handled even if the product
  // ever stops waiting on it; the warmup assertion still requires recovery.
  void ready.promise.catch(() => {});
  const failed = swiftWarmupFixture(ready.promise);
  const warmup = failed.app.ensureSwift();
  try {
    await Promise.resolve();
    assert.equal(failed.regionReads(), 0);
  } finally {
    ready.reject(new Error('resume unavailable'));
  }
  assert.equal(await warmup, null);
  assert.equal(failed.regionReads(), 1);

  const absent = swiftWarmupFixture(undefined);
  assert.equal(await absent.app.ensureSwift(), null);
  assert.equal(absent.regionReads(), 1);
});

test('app preserves last-file metadata update wiring for the active binary and slice', () => {
  const appSource = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(appSource, /updateLastFileMeta\(\{ binaryId, sliceIndex \}\)/);
});

test('REG-AUTO-RETRY: discard a failed zero-region scan on reopen, keep a partial success', () => {
  const snapshot = structuredClone(captureAppAnalysisState(sourceApp()));
  snapshot.programScan.completeness = { complete:false, regionCount:0, expectedRegionCount:1, reasons:['text:program-scan-failed'] };
  const app = targetApp();
  assert.equal(applyAppAnalysisState(app, snapshot), true);
  assert.equal(app.program, null);
  assert.equal(app.programScan, null);
  assert.equal(app.programKey, null);
  assert.equal(app.symbols.functionCount, 2);
  snapshot.programScan.completeness = { complete:false, regionCount:1, expectedRegionCount:2, reasons:['other:program-scan-failed'] };
  assert.equal(applyAppAnalysisState(app, snapshot), true);
  assert.equal(app.program.callCount, 1);
  assert.equal(app.program.completeness.complete, false);
  assert.equal(app.program.graphCompleteness.callsComplete, false);
  assert.equal(app.program.graphCompleteness.refsComplete, false);
});

test('REG-PATCH-RESTORE: checkpoint stamps follow effective bytes across delta application', async () => {
  const {PatchSet} = await import('../js/patch.js');
  const {artifactSourceGeneration} = await import('../js/program.js');
  const {bindCheckpointSource} = await import('../js/cache/analysis-resume.js');
  const source = sourceApp();
  source.patches = new PatchSet();
  source.patches.add(4n,[0],[1]);
  source.stringIndex = [];
  for (const index of [source.stringIndex,source.program]) {
    Object.defineProperty(index,'__hexSourceGeneration',{value:artifactSourceGeneration(source)});
  }
  const snapshot = structuredClone(captureAppAnalysisState(source));
  const app = targetApp();
  app.patches = new PatchSet();
  assert.equal(applyAppAnalysisState(app,snapshot),true);
  const indexes = [app.stringIndex,app.program];
  for (const index of indexes) assert.notEqual(index.__hexSourceGeneration,artifactSourceGeneration(app));
  app.patches.add(4n,[0],[1]);
  for (const index of indexes) {
    bindCheckpointSource(app,index);
    assert.equal(index.__hexSourceGeneration,artifactSourceGeneration(app));
  }
  app.patches.clear();
  app.patches.add(4n,[0],[1]);
  for (const index of indexes) assert.equal(index.__hexSourceGeneration,artifactSourceGeneration(app));
  app.patches.add(4n,[0],[2]);
  for (const index of indexes) {
    bindCheckpointSource(app,index);
    assert.notEqual(index.__hexSourceGeneration,artifactSourceGeneration(app));
  }
  app.backend = {gen:2};
  app.patches.add(4n,[0],[1]);
  for (const index of indexes) {
    bindCheckpointSource(app,index);
    assert.notEqual(index.__hexSourceGeneration,artifactSourceGeneration(app));
  }
});

test('REG-QUESTION-CHECKPOINT: a question can start in the turn that scheduled the save', async () => {
  const { app, writes } = checkpointFixture();
  const pending = app.persistAnalysisSession(['symbols'], { automatic:true });
  await questionGateFor(app).run(async () => {
    await Promise.resolve();
    assert.equal(writes.length, 0);
  });
  assert.equal(await pending, true);
  assert.equal(writes.length, 1);
});

test('REG-QUESTION-CHECKPOINT: a failed full save leaves the current automatic checkpoint pending', async () => {
  const { app, writes } = checkpointFixture();
  const save = app.analysisResume.save;
  let attempts = 0, batch;
  app.analysisResume.save = (...args) => ++attempts === 1 ? false : save(...args);
  await questionGateFor(app).run(async () => {
    batch = app.persistAnalysisSession(['symbols'], { automatic:true });
    assert.equal(await app.persistAnalysisSession(), false);
    assert.equal(attempts, 1);
  });
  assert.equal(await batch, true);
  assert.equal(attempts, 2);
  assert.equal(writes[0].symbols.names[0], app.symbols.names[0]);
});
