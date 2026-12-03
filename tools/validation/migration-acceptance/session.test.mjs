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
