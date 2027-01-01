import test from 'node:test';
import assert from 'node:assert/strict';

import { App } from '../js/app.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { SymbolIndex } from '../js/symbols.js';
import { getFallbackCount, getFallbackCounts, resetAllTelemetry } from '../js/core/wasm-telemetry.js';

const SKIPPED_REASON_CODE = 'objc_method_recovery:skipped_file_too_large';
const ERROR_REASON_CODE = 'objc_method_recovery:error';
const SIXTY_FOUR_MIB = 64 * 1024 * 1024;

function makeMockAppForProgram(file) {
  const regions = [
    { id: 'text', section: '__text', segment: '__TEXT', vmAddr: 0x1000n, size: 0x100n, exec: true, fileOffset: 0 },
    { id: 'cls', section: '__objc_classlist', segment: '__DATA_CONST', vmAddr: 0x2000n, size: 8n, exec: false, fileOffset: 0x100 },
  ];
  const storeState = new Map([
    ['regions', regions],
    ['file', file],
    ['fileInfo', { formatId: 'macho', slices: [{ name: 'arm64', info: { textVM: 0x1000n, architecture: 'arm64' } }] }],
    ['architecture', 'arm64'],
    ['currentRegion', regions[0]],
  ]);
  const app = Object.create(App.prototype);
  app.store = { get: (k) => storeState.get(k) };
  app.backend = {
    gen: 1,
    scanProgram: async () => ({
      cancelled: false,
      callFrom: [],
      callTo: [],
      refFrom: [],
      refTo: [],
      kinds: [],
    }),
  };
  app.symbols = new SymbolIndex({
    addrs: new BigUint64Array([0x1000n]),
    kinds: new Uint8Array([0]),
    flags: new Uint8Array([1]),
    names: ['_fn0'],
    funcs: new BigUint64Array([0x1000n]),
    regions,
  });
  app.analysisResumeReady = null;
  app.program = null;
  app.programScan = null;
  app.programKey = null;
  app.programBusy = null;
  app.programBusyEpoch = -1;
  app.swiftModel = { skipped: true };
  app.ensureFunctions = async () => app.symbols;
  app.programRegions = () => [regions[0]];
  app.codeRegion = () => regions[0];
  app.currentSlice = () => ({ info: { textVM: 0x1000n, architecture: 'arm64' } });
  return app;
}

function makeSliceFile(size) {
  const state = { arrayBufferCalls: 0, sliceCalls: 0, bytesSliced: 0 };
  const file = {
    size,
    slice(start = 0, end = size) {
      state.sliceCalls += 1;
      const len = Math.max(0, Math.min(size, Number(end)) - Math.max(0, Number(start)));
      state.bytesSliced += len;
      return {
        async arrayBuffer() {
          return new ArrayBuffer(len);
        },
      };
    },
    arrayBuffer: async () => {
      state.arrayBufferCalls += 1;
      return new ArrayBuffer(0);
    },
  };
  return { file, state };
}

test('AUD-D / WO-5: reads ObjC sections via RangeReader without whole-file arrayBuffer when file exceeds 64 MiB', async () => {
  resetAllTelemetry();
  const { file: largeFile, state } = makeSliceFile(SIXTY_FOUR_MIB + 1);
  const app = makeMockAppForProgram(largeFile);
  await app.ensureProgram();

  assert.equal(state.arrayBufferCalls, 0, 'must never call whole-file arrayBuffer() for > 64 MiB file');
  assert.ok(state.sliceCalls >= 1, 'should read ObjC metadata via RangeReader slice() for > 64 MiB file');
  assert.ok(state.bytesSliced <= 64 * 1024, `should read bounded page (<= 64 KiB), got ${state.bytesSliced}`);
  assert.equal(getFallbackCount(SKIPPED_REASON_CODE), 0);
  assert.equal(getFallbackCount(ERROR_REASON_CODE), 0);
  assert.equal(getFallbackCounts()[SKIPPED_REASON_CODE] ?? 0, 0);
});

test('AUD-D / WO-5: reads ObjC sections via RangeReader at 64 MiB boundary and for small files without fallback', async () => {
  resetAllTelemetry();
  const { file: boundaryFile, state: boundaryState } = makeSliceFile(SIXTY_FOUR_MIB);
  const appAtLimit = makeMockAppForProgram(boundaryFile);
  await appAtLimit.ensureProgram();

  assert.equal(boundaryState.arrayBufferCalls, 0, 'must use RangeReader slice() instead of whole-file arrayBuffer at 64 MiB boundary');
  assert.ok(boundaryState.sliceCalls >= 1, 'should read via slice() at exact 64 MiB boundary');
  assert.equal(getFallbackCount(SKIPPED_REASON_CODE), 0);
  assert.equal(getFallbackCount(ERROR_REASON_CODE), 0);

  const { file: smallFile, state: smallState } = makeSliceFile(1024);
  const appSmall = makeMockAppForProgram(smallFile);
  await appSmall.ensureProgram();

  assert.equal(smallState.arrayBufferCalls, 0, 'must use RangeReader slice() for small file');
  assert.ok(smallState.sliceCalls >= 1, 'should read via slice() for small file');
  assert.equal(getFallbackCount(SKIPPED_REASON_CODE), 0);
  assert.equal(getFallbackCount(ERROR_REASON_CODE), 0);
});

test('WO-5: installed shared production program producer uses RangeReader for a 170 MiB file', async () => {
  resetAllTelemetry();
  const { file, state } = makeSliceFile(170 * 1024 * 1024);
  const app = makeMockAppForProgram(file);
  installSharedAppArtifacts(app);
  const result = await app.ensureProgram();
  assert.ok(result, 'shared program producer must return a program');
  assert.equal(state.arrayBufferCalls, 0);
  assert.ok(state.sliceCalls >= 1, 'shared producer must actually read metadata');
  assert.ok(state.bytesSliced <= 64 * 1024);
  assert.equal(getFallbackCount(ERROR_REASON_CODE), 0);
});

test('WO-5: shared program rejects results if file changes during metadata I/O', async () => {
  const { file } = makeSliceFile(170 * 1024 * 1024);
  const app = makeMockAppForProgram(file);
  const storeGet = app.store.get;
  let currentFile = file;
  app.store.get = key => key === 'file' ? currentFile : storeGet(key);
  let notifyStarted, releaseRead;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const wait = new Promise(resolve => { releaseRead = resolve; });
  const slice = file.slice;
  file.slice = (...args) => {
    const part = slice(...args);
    return { async arrayBuffer() { notifyStarted(); await wait; return part.arrayBuffer(); } };
  };
  installSharedAppArtifacts(app);
  const oldSymbols = app.symbols;
  const oldGen = oldSymbols.gen;
  const pending = app.ensureProgram();
  const rejected = assert.rejects(pending, error => error.stale === true || error.name === 'AbortError');
  await started;
  currentFile = makeSliceFile(170 * 1024 * 1024).file;
  releaseRead();
  await rejected;
  assert.equal(app.program, null, 'old program must not be published');
  assert.equal(oldSymbols.gen, oldGen, 'stale metadata must not change symbols');
  assert.ok(await app.ensureProgram(), 'new file must be independently analyzable');
});

test('WO-5: completed shared program cache is bound to the actual backing file', async () => {
  let currentFile = makeSliceFile(170 * 1024 * 1024).file;
  const app = makeMockAppForProgram(currentFile);
  const storeGet = app.store.get;
  app.store.get = key => key === 'file' ? currentFile : storeGet(key);
  app.symbols.functionStartsComplete = true;
  let scans = 0;
  app.backend.scanProgram = async regionId => {
    scans++;
    return { regionId, vmAddr: 0x1000n, cancelled: false,
      callFrom: [], callTo: [], refFrom: [], refTo: [], refKind: [], kinds: new Uint8Array(64), words: 64 };
  };
  installSharedAppArtifacts(app);
  const first = await app.ensureProgram();
  assert.equal(first.completeness.complete, true);
  assert.strictEqual(await app.ensureProgram(), first, 'same source must reuse the complete result');
  assert.equal(scans, 1);
  currentFile = makeSliceFile(170 * 1024 * 1024).file;
  const next = await app.ensureProgram();
  assert.notStrictEqual(next, first, 'a replaced file must not reuse a completed program');
  assert.equal(scans, 2);
});

test('WO-5: Swift resume wait cannot switch a pending consumer to a different file', async () => {
  const { file } = makeSliceFile(170 * 1024 * 1024);
  const app = makeMockAppForProgram(file);
  const get = app.store.get;
  let currentFile = file;
  app.store.get = key => key === 'file' ? currentFile : get(key);
  let release;
  app.analysisResumeReady = new Promise(resolve => { release = resolve; });
  const pending = app.ensureSwift();
  const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  currentFile = makeSliceFile(170 * 1024 * 1024).file;
  release();
  await rejected;
});

for (const [label, mutate] of [
  ['slice', state => { state.sliceIndex++; }],
  ['patch version', (state, app) => { app.patches.version++; }],
  ['backend', (state, app) => { app.backend = { ...app.backend }; }],
]) {
  function makeSourceSwitchApp() {
    const { file } = makeSliceFile(170 * 1024 * 1024);
    const app = makeMockAppForProgram(file);
    const state = { sliceIndex: 0 };
    const get = app.store.get;
    app.store.get = key => key === 'sliceIndex' ? state.sliceIndex : get(key);
    app.patches = { version: 0, size: 0 };
    app.symbols.functionStartsComplete = true;
    let scans = 0;
    app.backend.scanProgram = async regionId => {
      scans++;
      return { regionId, vmAddr: 0x1000n, words: 64, kinds: new Uint8Array(64) };
    };
    installSharedAppArtifacts(app);
    return { app, state, scans: () => scans };
  }
  test(`WO-5: completed program cache cannot cross a ${label} switch`, async () => {
    const { app, state, scans } = makeSourceSwitchApp();
    const first = await app.ensureProgram();
    assert.equal(first.completeness.complete, true);
    assert.strictEqual(await app.ensureProgram(), first);
    mutate(state, app);
    const second = await app.ensureProgram();
    assert.notStrictEqual(second, first);
    assert.equal(second.completeness.complete, true);
    assert.equal(scans(), 2);
  });
  test(`WO-5: pending scan cannot publish across a ${label} switch`, async () => {
    const { app, state } = makeSourceSwitchApp();
    let notify, release;
    const started = new Promise(resolve => { notify = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const scan = app.backend.scanProgram;
    app.backend.scanProgram = async (...args) => { notify(); await gate; return scan(...args); };
    const pending = app.ensureProgram();
    const rejected = assert.rejects(pending, error => error.stale === true || error.name === 'AbortError');
    await started;
    mutate(state, app);
    release();
    await rejected;
    assert.equal(app.program, null);
    assert.equal((await app.ensureProgram()).completeness.complete, true);
  });
}

function makeProgressFixture() {
  const state = { file: {}, sliceIndex: 0 };
  const regions = [
    { id: 'text', section: '__text', vmAddr: 0x1000n, size: 0x100n, exec: true },
    { id: 'str', section: '__cstring', vmAddr: 0x2000n, size: 0x100n, cstrings: true, exec: false },
  ];
  const app = {
    store: { get: k => k === 'regions' ? regions : k === 'architecture' ? 'arm64' : state[k] },
    backend: { file: state.file, gen: 1 },
    symbols: new SymbolIndex({ funcs: BigUint64Array.of(0x1000n), regions, functionStartsComplete: true }),
    patches: { version: 0, size: 0 },
    ensureFunctions: async () => {},
  };
  app.backend.scanProgram = async () => ({
    regionId: 'text', vmAddr: 0x1000n, words: 64, kindsCovered: 64, kinds: new Uint8Array(64),
  });
  app.backend.strings = async () => ({
    complete: true, scannedBytes: 256, results: [{ addr: 0x2000n, text: 'current' }],
  });
  installSharedAppArtifacts(app);
  return { app, state };
}
for (const producer of ['program', 'strings']) {
  for (const [label, mutate] of [
    ['file', (app, state) => { app.backend.file = state.file = {}; }],
    ['slice', (_app, state) => { state.sliceIndex++; }],
    ['patch', app => { app.patches.version++; }],
    ['epoch', app => { app.backend.gen++; }],
  ]) {
    test(`WO-5: ${producer} suppresses retired ${label} progress before and after replacement`, async () => {
      const { app, state } = makeProgressFixture();
      const method = producer === 'program' ? 'ensureProgram' : 'ensureStrings';
      const operation = producer === 'program' ? 'scanProgram' : 'strings';
      const original = app.backend[operation];
      let emit, started, release;
      const entered = new Promise(r => { started = r; });
      const gate = new Promise(r => { release = r; });
      let calls = 0;
      app.backend[operation] = async (arg, progress) => {
        if (++calls === 1) { emit = progress; started(); await gate; }
        return original(arg);
      };
      const oldProgress = [], newProgress = [];
      const old = app[method]({ onProgress: p => oldProgress.push(p) });
      const rejected = assert.rejects(old, e => e.stale === true || e.name === 'AbortError');
      await entered;
      emit({ done: 1, all: 4 });
      assert.equal(oldProgress.length, 1, 'live progress must still be delivered');
      mutate(app, state);
      emit({ done: 2, all: 4 });
      assert.equal(oldProgress.length, 1, 'switch alone retires progress, even before replacement request');
      const next = await app[method]({ onProgress: p => newProgress.push(p) });
      emit({ done: 3, all: 4 });
      release();
      await rejected;
      assert.equal(oldProgress.length, 1);
      assert.equal(newProgress.length, 0);
      assert.strictEqual(await app[method](), next);
      assert.equal(calls, 2);
    });
  }
}
test('WO-5: discovery callbacks stop at discovery boundary and scan callbacks stop on symbol refinement', async () => {
  const { app } = makeProgressFixture();
  let discoveryProgress, scanProgress, start, releaseDiscovery, releaseScan, enteredScan;
  const discoveryStarted = new Promise(r => { start = r; });
  const scanStarted = new Promise(r => { enteredScan = r; });
  const discoveryGate = new Promise(r => { releaseDiscovery = r; });
  const scanGate = new Promise(r => { releaseScan = r; });
  app.ensureFunctions = async (_region, opts) => {
    discoveryProgress = opts.onProgress; start(); await discoveryGate;
  };
  const scan = app.backend.scanProgram;
  app.backend.scanProgram = async (arg, progress) => {
    scanProgress = progress; enteredScan(); await scanGate; return scan(arg);
  };
  const events = [];
  const pending = app.ensureProgram({ onProgress: p => events.push(p) });
  const rejected = assert.rejects(pending, e => e.stale === true);
  await discoveryStarted;
  discoveryProgress({ done: 1, all: 2 });
  releaseDiscovery();
  await scanStarted;
  discoveryProgress({ done: 2, all: 2 });
  scanProgress({ done: 1, all: 2 });
  assert.equal(events.length, 2);
  app.symbols.gen++;
  scanProgress({ done: 2, all: 2 });
  releaseScan();
  await rejected;
  assert.equal(events.length, 2);
});
test('WO-5: progress observer switching source prevents delivery to later observers', async () => {
  const { app, state } = makeProgressFixture();
  let emit, start, release;
  const entered = new Promise(r => { start = r; });
  const gate = new Promise(r => { release = r; });
  const scan = app.backend.scanProgram;
  app.backend.scanProgram = async (arg, progress) => { emit = progress; start(); await gate; return scan(arg); };
  const first = app.ensureProgram({ onProgress: () => { state.file = {}; } });
  const firstRejected = assert.rejects(first, e => e.stale === true);
  await entered;
  let observed = 0;
  const second = app.ensureProgram({ onProgress: () => { observed++; } });
  const secondRejected = assert.rejects(second, e => e.stale === true);
  emit({ done: 1, all: 2 });
  release();
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(observed, 0);
});

test('REG-SWIFT-POINTER-PASS: one scope per Swift producer, released before model reuse', async () => {
  const app = makeMockAppForProgram(makeSliceFile(65536).file);
  app.swiftModel = null;
  app.store.get('regions').push({ id:'swift', section:'__swift5_types', vmAddr:0x3000n, size:4n, fileOffset:512 });
  let starts = 0, releases = 0;
  app.backend.readAt = async (_addr, length) => ({ found:true, bytes:new Uint8Array(length) });
  app.backend.beginSwiftPointerPass = (slice, signal) => {
    starts++;
    assert.equal(signal.aborted, false);
    return { release:() => { releases++; } };
  };
  const [a,b] = await Promise.all([app.ensureSwift(),app.ensureSwift()]);
  assert.ok(a);
  assert.strictEqual(a,b);
  assert.strictEqual(await app.ensureSwift(),a);
  assert.deepEqual([starts,releases], [1,1]);
});
