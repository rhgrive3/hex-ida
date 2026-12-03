import assert from 'node:assert/strict';
import test from 'node:test';
import { App } from '../../../js/app.js';
import { installSharedAppArtifacts } from '../../../js/analysis/shared-app-artifacts.js';
import { SymbolIndex } from '../../../js/symbols.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  // Reuse the region ID across bindings, as can happen on two slices/files.
  const region = { id: 'text', vmAddr: 0x1000n, size: 0x100n, exec: true };
  const state = { file: {}, sliceIndex: 0, architecture: 'arm64', fileInfo: { formatId: 'macho' } };
  const entered = deferred();
  const finish = deferred();
  const saved = [];
  function scan(start) {
    return {
      regionId: region.id, vmAddr: region.vmAddr,
      callFrom: BigUint64Array.of(start + 4n), callTo: BigUint64Array.of(start + 8n),
      words: 64, kinds: new Uint8Array(64), kindsCovered: 64,
    };
  }
  const app = Object.assign(Object.create(App.prototype), {
    store: { get: (key) => key === 'regions' ? [region, { section: '__swift5_types' }] : state[key] },
    backend: { file: state.file, gen: 1, scanProgram: async () => scan(region.vmAddr) },
    symbols: new SymbolIndex({ funcs: BigUint64Array.of(region.vmAddr), regions: [region], functionStartsComplete: true }),
    currentSlice: () => ({ capability: { architecture: 'arm64' } }),
    codeRegion: () => region,
    programRegions: () => [region],
    ensureFunctions: async () => {},
    ensureSwift: async () => { entered.resolve(); await finish.promise; },
    persistAnalysisSession: () => { saved.push(app.program); },
  });
  return { app, state, entered, finish, saved, scan };
}

async function checkTransition(transition, waitAtScan = false) {
  const { app, state, entered, finish, saved, scan } = fixture();
  if (waitAtScan) {
    app.backend.scanProgram = async () => {
      entered.resolve();
      await finish.promise;
      return scan(0x1000n);
    };
  }
  const old = app.ensureProgram().catch((error) => {
    if (error.stale || error.name === 'AbortError' || error.code === 'analysis-snapshot-stale') return null;
    throw error;
  });
  const pending = await Promise.race([entered.promise.then(() => true), old.then(() => false)]);
  if (!pending) {
    assert.ok(!waitAtScan, 'the current producer must reach the scan');
    // Once enrichment is detached from this producer, exercise the remaining
    // asynchronous boundary instead of requiring a retired implementation.
    return checkTransition(transition, true);
  }

  app.backend.gen++;
  if (transition === 'file') app.backend.file = state.file = {};
  if (transition === 'slice') state.sliceIndex++;
  app.program = app.programScan = app.programKey = null;
  saved.length = 0;
  finish.resolve();

  assert.ok(await old == null, 'the stale caller must never receive an old graph');
  assert.ok(app.program == null, 'old data must not repopulate the current graph');
  assert.ok(app.programScan == null, 'old input must not repopulate the current scan');
  assert.equal(saved.length, 0, 'the stale graph must never reach persistence');
}

for (const transition of ['file', 'slice', 'generation']) {
  test(`late result from the old ${transition} cannot publish or save a graph`,
    { timeout: 5000 }, () => checkTransition(transition));
}

test('browser-installed producer drops a late scan, and the new slice stays readable', { timeout: 5000 }, async () => {
  const { app, state, entered, finish, scan } = fixture();
  // This case pauses the scan itself, independent of when a candidate adds
  // Apple metadata enrichment to the shared producer.
  app.ensureSwift = async () => {};
  let calls = 0;
  app.backend.scanProgram = async () => {
    if (++calls === 1) {
      entered.resolve();
      await finish.promise;
      return scan(0x1000n);
    }
    return scan(0x1040n);
  };
  installSharedAppArtifacts(app);
  const old = app.ensureProgram();
  const oldOutcome = old.then((result) => ({ result }), (error) => ({ error }));
  await Promise.race([entered.promise, oldOutcome.then(() => assert.fail('scan was never reached'))]);

  app.backend.gen++;
  state.sliceIndex++;
  const current = app.ensureProgram();
  finish.resolve();
  const [outcome, published] = await Promise.all([oldOutcome, current]);
  assert.ok(outcome.result == null, 'the old caller must not receive an old graph');
  assert.strictEqual(app.program, published);
  assert.deepEqual([...published.callFrom], [0x1044n]);
});

function sharedFixture() {
  const state = fixture();
  state.app.ensureSwift = async () => {};
  installSharedAppArtifacts(state.app);
  return state;
}

test('a late file-A scan and progress cannot overwrite published file B', { timeout: 5000 }, async () => {
  const { app, state, entered, finish, scan } = sharedFixture();
  const fileA = state.file;
  const oldProgress = [];
  let emitOldProgress;
  app.backend.scanProgram = (id, progress) => {
    if (state.file !== fileA) return Promise.resolve(scan(0x1040n));
    emitOldProgress = progress;
    entered.resolve();
    return finish.promise;
  };
  const old = app.ensureProgram({ onProgress: (event) => oldProgress.push(event) });
  const oldOutcome = old.then((value) => ({ value }), (error) => ({ error }));
  await Promise.race([entered.promise, oldOutcome.then(() => assert.fail('file A did not start scanning'))]);

  app.backend.gen++;
  app.backend.file = state.file = {};
  const current = await app.ensureProgram();
  const progressBefore = oldProgress.length;
  emitOldProgress({ done: 1, all: 1 });
  finish.resolve(scan(0x1000n));
  assert.ok((await oldOutcome).value == null);
  assert.deepEqual([...current.callFrom], [0x1044n]);
  assert.strictEqual(app.program, current);
  assert.equal(oldProgress.length, progressBefore, 'retired progress must be detached');
});

test('aborting one waiter preserves the shared scan for a second waiter', { timeout: 5000 }, async () => {
  const { app, entered, finish, scan } = sharedFixture();
  const cancel = new AbortController();
  let scans = 0;
  let underlyingCancels = 0;
  app.backend.scanProgram = () => {
    scans++;
    entered.resolve();
    return Object.assign(finish.promise, { cancel() { underlyingCancels++; } });
  };
  const first = app.ensureProgram({ signal: cancel.signal });
  const aborted = assert.rejects(first, { name: 'AbortError' });
  await entered.promise;
  const second = app.ensureProgram();
  cancel.abort();
  await aborted;
  finish.resolve(scan(0x1000n));

  const published = await second;
  assert.strictEqual(app.program, published);
  assert.deepEqual([...published.callFrom], [0x1004n]);
  assert.equal(scans, 1);
  assert.equal(underlyingCancels, 0);
});

test('a first scan failure is partial and the same generation can retry', { timeout: 5000 }, async () => {
  const { app, scan } = sharedFixture();
  let scans = 0;
  app.backend.scanProgram = async () => {
    if (++scans === 1) throw new Error('transient I/O failure');
    return scan(0x1040n);
  };
  const failed = await app.ensureProgram();
  assert.equal(failed?.completeness?.complete, false);
  assert.ok(failed.completeness.reasons.some((reason) => reason.includes('scan-failed')));
  const recovered = await app.ensureProgram();
  assert.equal(recovered?.completeness?.complete, true);
  assert.deepEqual([...recovered.callFrom], [0x1044n]);
  assert.strictEqual(await app.ensureProgram(), recovered);
  assert.equal(scans, 2);
});
