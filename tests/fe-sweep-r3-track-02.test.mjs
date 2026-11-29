import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { ProductWorkspace } from '../js/workspace.js';

test('R3-T2-01: restoreLastAnalysisFile does not clobber in-flight user openFile or run after dispose', async () => {
  // Case 1: user starts openFile() while loadLastFile() is pending (fileLoading=true, _openSequence=1, fileInfo still null)
  let resolveLastFile;
  const opened = [];
  const state = { fileInfo: null, fileLoading: false };
  const fakeApp = {
    store: { get: (k) => state[k] },
    _openSequence: 0,
    _lifecycleController: new AbortController(),
    analysisResume: {
      loadLastFile: () => new Promise((resolve) => { resolveLastFile = resolve; }),
    },
    async openFile(file, opts) {
      opened.push({ file, opts });
    },
  };

  const restorePromise = App.prototype.restoreLastAnalysisFile.call(fakeApp);
  // Simulate user starting openFile() before loadLastFile() resolves
  fakeApp._openSequence = 1;
  state.fileLoading = true;
  resolveLastFile({ file: { name: 'stale-previous.bin', size: 64 } });
  const restored = await restorePromise;

  assert.equal(restored, false, 'restoreLastAnalysisFile must abort when user openFile is already in flight');
  assert.equal(opened.length, 0, 'stale restored file must not invoke openFile');

  // Case 2: app is disposed while loadLastFile() is pending
  let resolveDisposed;
  const disposedOpened = [];
  const disposedApp = {
    store: { get: () => null },
    _openSequence: 0,
    _lifecycleController: new AbortController(),
    analysisResume: {
      loadLastFile: () => new Promise((resolve) => { resolveDisposed = resolve; }),
    },
    async openFile(file, opts) {
      disposedOpened.push({ file, opts });
    },
  };

  const p2 = App.prototype.restoreLastAnalysisFile.call(disposedApp);
  disposedApp._lifecycleController.abort('app-disposed');
  resolveDisposed({ file: { name: 'stale-after-dispose.bin', size: 64 } });
  const r2 = await p2;

  assert.equal(r2, false, 'restoreLastAnalysisFile must not run after app dispose');
  assert.equal(disposedOpened.length, 0);
});

test('R3-T2-02: ProductWorkspace.loadBaseline aborts in-flight diff controller and clears busy fields', async () => {
  const info = {
    name: 'current.bin',
    size: 4096,
    format: 'Mach-O',
    slices: [{
      offset: 0,
      size: 4096,
      info: { isArm64: true, architecture: 'arm64', uuid: 'UUID-CURR' },
      capability: { architecture: 'arm64' },
      regions: [],
    }],
  };
  const app = {
    store: {
      get: (k) => {
        if (k === 'fileInfo') return info;
        if (k === 'sliceIndex') return 0;
        if (k === 'architecture') return 'arm64';
        return null;
      },
    },
    backend: {
      gen: 1,
      binaryId: 'bin_sha256_curr',
      contentHash: 'curr',
      ensureBinaryId: async () => 'bin_sha256_curr',
      ensureContentHash: async () => 'curr',
    },
  };

  const ws = new ProductWorkspace(app, { storage: null });
  await ws.bind();

  // Simulate an active diff() in flight
  const inflightController = new AbortController();
  ws.busy = new Promise(() => {});
  ws._busyKey = '{"threshold":0.62}';
  ws._busyJoin = () => ws.busy;
  ws._busyAbortController = inflightController;
  ws.diffState = { matches: [] };

  const fakeBaselineBackend = {
    open: async () => ({
      name: 'baseline.bin',
      size: 4096,
      slices: [{
        offset: 0,
        size: 4096,
        info: { isArm64: true, architecture: 'arm64', uuid: 'UUID-BASE' },
        capability: { architecture: 'arm64' },
        regions: [],
      }],
    }),
    ensureBinaryId: async () => 'bin_sha256_base',
    analyze: async () => ({ funcs: [], names: [], addrs: [], functionStartsComplete: true }),
    dispose() {},
  };

  await ws.loadBaseline({ name: 'baseline.bin', size: 4096 }, { backend: fakeBaselineBackend });

  assert.equal(inflightController.signal.aborted, true, 'in-flight diff AbortController must be aborted when baseline is replaced');
  assert.equal(ws.busy, null);
  assert.equal(ws._busyKey, null);
  assert.equal(ws._busyJoin, null);
  assert.equal(ws._busyAbortController, null);
  assert.equal(ws.diffState, null);
});
