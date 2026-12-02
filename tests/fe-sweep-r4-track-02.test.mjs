import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { applyWorkspaceProject } from '../js/workspace.js';
import { setLang, t } from '../js/i18n.js';
import { SymbolIndex } from '../js/symbols.js';
import { PatchSet } from '../js/patch.js';

test('R4-T2-01: openFile aborts cleanly without error dialog or state mutation when App is disposed mid-open', async () => {
  // Case 1: backend.open rejects with BACKEND_DISPOSED (no err.stale) when dispose() runs mid-open
  let rejectOpen;
  let storeUpdates = 0;
  let applySliceCalls = 0;
  const fakeAppReject = {
    _lifecycleController: new AbortController(),
    _openSequence: 0,
    store: {
      get: () => null,
      set: () => { storeUpdates++; },
    },
    dom: { app: { classList: { add() {}, remove() {} } } },
    backend: {
      gen: 1,
      open: () => new Promise((_resolve, reject) => { rejectOpen = reject; }),
      dispose() {
        const err = new Error('Backend has been disposed.');
        err.code = 'BACKEND_DISPOSED';
        rejectOpen(err);
      },
    },
    flushDeltaSave: async () => false,
    persistAnalysisSession: async () => false,
    setBusy() {},
    updateChrome() {},
    applySlice() { applySliceCalls++; },
    _resetDeltaReadiness() {},
    forgetSemantics() {},
  };

  const pReject = App.prototype.openFile.call(fakeAppReject, { name: 'a.bin', size: 64 });
  const updatesBeforeDispose = storeUpdates;
  App.prototype.dispose.call(fakeAppReject);
  await pReject;

  assert.equal(fakeAppReject._lifecycleController.signal.aborted, true);
  assert.equal(storeUpdates, updatesBeforeDispose, 'finally block must not mutate store after dispose');
  assert.equal(applySliceCalls, 0);

  // Case 2: backend.open resolves just as dispose() runs
  let resolveOpen;
  let applySliceCalls2 = 0;
  const fakeAppResolve = {
    _lifecycleController: new AbortController(),
    _openSequence: 0,
    store: {
      get: () => null,
      set() {},
    },
    dom: { app: { classList: { add() {}, remove() {} } } },
    backend: {
      gen: 1,
      open: () => new Promise((resolve) => { resolveOpen = resolve; }),
      dispose() {},
    },
    flushDeltaSave: async () => false,
    persistAnalysisSession: async () => false,
    setBusy() {},
    updateChrome() {},
    applySlice() { applySliceCalls2++; },
    _resetDeltaReadiness() {},
    forgetSemantics() {},
  };

  const pResolve = App.prototype.openFile.call(fakeAppResolve, { name: 'b.bin', size: 64 });
  App.prototype.dispose.call(fakeAppResolve);
  resolveOpen({ name: 'b.bin', size: 64, slices: [] });
  await pResolve;

  assert.equal(applySliceCalls2, 0, 'resolved open must not applySlice on a disposed App');
});

test('R4-T2-02: restoreNavigation and _applyDeltaRecord resolve fileInfo.raw when regionId is raw', () => {
  const rawRegion = { id: 'raw', name: 'Whole file (raw)', vmAddr: 0n, size: 4096n, zerofill: false };
  const textRegion = { id: 'sec-0', name: '__text', vmAddr: 0x1000n, size: 512n, zerofill: false };
  const state = {
    regions: [textRegion],
    fileInfo: { raw: rawRegion },
    currentRegion: textRegion,
  };
  const selected = [];
  const modes = [];
  const jumped = [];
  const flashed = [];

  const fakeApp = {
    store: {
      get: (k) => state[k],
      set: (patch) => Object.assign(state, patch),
    },
    selectRegion(region) {
      selected.push(region);
      state.currentRegion = region;
    },
    setMode(mode) { modes.push(mode); },
    viewer: { goToAddress(addr) { jumped.push(addr); return true; } },
    flash(addr) { flashed.push(addr); },
    updateChrome() {},
  };

  App.prototype.restoreNavigation.call(fakeApp, { regionId: 'raw', addr: 0x80n, mode: 'hex' });
  assert.equal(selected.length, 1);
  assert.equal(selected[0], rawRegion, 'restoreNavigation must fall back to fileInfo.raw');
  assert.deepEqual(modes, ['hex']);
  assert.deepEqual(jumped, [0x80n]);
  assert.deepEqual(flashed, [0x80n]);

  // _applyDeltaRecord with resume.lastRegionId === 'raw'
  selected.length = 0;
  state.currentRegion = textRegion;
  const applied = App.prototype._applyDeltaRecord.call(
    fakeApp,
    { delta: {}, resume: { lastRegionId: 'raw' } },
    { restoreNavigation: true },
  );
  assert.equal(applied, true);
  assert.equal(selected.length, 1);
  assert.equal(selected[0], rawRegion, '_applyDeltaRecord must restore fileInfo.raw when lastRegionId is raw');
});

test('R4-T2-03: applyWorkspaceProject skips zerofill regions when restoring navigation.currentFunction', () => {
  const bssRegion = { id: 'bss', name: '__bss', vmAddr: 0x2000n, size: 0x100n, zerofill: true };
  const textRegion = { id: 'text', name: '__text', vmAddr: 0x1000n, size: 0x100n, zerofill: false };
  const jumped = [];
  const notes = {
    id: 'test-notes',
    names: new Map(),
    comments: new Map(),
    types: new Map(),
    vars: new Map(),
    structs: [],
    dirty: false,
    nameEntries: () => [],
    save: () => true,
  };
  const fakeApp = {
    notes,
    patches: new PatchSet(),
    store: {
      get: (k) => (k === 'regions' ? [textRegion, bssRegion] : null),
    },
    goToAddress(addr, opts) { jumped.push({ addr, opts }); return true; },
  };

  applyWorkspaceProject(fakeApp, {
    user: { names: [], comments: [], types: [], vars: [], structs: [], patches: [] },
    navigation: { currentFunction: 0x2010n, history: [] },
  });

  assert.equal(jumped.length, 0, 'zerofill address must be silently skipped instead of invoking goToAddress');
});

test('R4-T2-04: applyLabels re-formats stRight row status in the active language (with and without save error)', () => {
  const prevDocument = globalThis.document;
  globalThis.document = {
    querySelectorAll: () => [],
    title: '',
  };
  try {
    const stRight = { textContent: '1 / 100 行', title: '' };
    const fakeApp = {
      prefs: { explain: true },
      _saveErrorActive: false,
      _saveErrorBadgeText: '',
      _lastSaveError: null,
      dom: {
        explain: { setAttribute() {} },
        stRight,
        integrityBanner: { hidden: true },
      },
      store: {
        get: (k) => {
          if (k === 'fileInfo') return { name: 'app.bin' };
          if (k === 'currentRegion') return { id: 'sec-0', name: '__text', vmAddr: 0x1000n, size: 400n };
          return null;
        },
        set() {},
      },
      viewer: {
        totalRows: 100,
        totalRowsBig: 100n,
        topRow: () => 0n,
      },
      updateChrome() {},
      _renderAutoAnalysisStatus() {},
      currentSlice: () => null,
    };

    setLang('en');
    App.prototype.applyLabels.call(fakeApp);
    assert.equal(stRight.textContent, t('status.rowOf', { cur: '1', total: '100' }));
    assert.ok(!stRight.textContent.includes('行'), 'Japanese row suffix must not remain after switching to English');

    // Now test with active save error switching back to Japanese
    fakeApp._saveErrorActive = true;
    fakeApp._saveErrorBadgeText = t('status.saveFailed');
    stRight.textContent = `${t('status.rowOf', { cur: '1', total: '100' })} · ${t('status.saveFailed')}`;

    setLang('ja');
    App.prototype.applyLabels.call(fakeApp);
    assert.equal(
      stRight.textContent,
      `${t('status.rowOf', { cur: '1', total: '100' })} · ${t('status.saveFailed')}`,
    );
    assert.ok(!stRight.textContent.includes('Row'), 'English row prefix must not remain after switching to Japanese');
  } finally {
    setLang('ja');
    globalThis.document = prevDocument;
  }
});

test('R4-T2-05: applyWorkspaceProject and onAutoNamedBatch call syncSymbolsStore after mutating symbols', () => {
  // Part 1: applyWorkspaceProject
  const sym = new SymbolIndex({ funcs: [0x1000n], names: ['sub_1000'], addrs: [0x1000n], regions: [] });
  let syncCalls = 0;
  let lastSyncedGen = -1;
  const notes = {
    id: 'test-notes-2',
    names: new Map(),
    comments: new Map(),
    types: new Map(),
    vars: new Map(),
    structs: [],
    dirty: false,
    nameEntries() { return [...this.names.entries()].map(([addr, name]) => ({ addr: BigInt(addr), name })); },
    save: () => true,
  };
  const fakeApp = {
    notes,
    symbols: sym,
    patches: new PatchSet(),
    viewer: { setSymbols() {}, invalidate() {} },
    store: { get: () => null },
    syncSymbolsStore() {
      syncCalls++;
      lastSyncedGen = this.symbols.gen;
    },
  };

  applyWorkspaceProject(fakeApp, {
    user: {
      names: [{ address: 0x1000n, value: 'login_handler' }],
      comments: [],
      types: [],
      vars: [],
      structs: [],
      patches: [],
    },
    navigation: { history: [] },
  });

  assert.equal(syncCalls, 1, 'applyWorkspaceProject must call app.syncSymbolsStore()');
  assert.equal(lastSyncedGen, sym.gen);

  // Part 2: onAutoNamedBatch in _buildV6AutoProviders
  const sym2 = new SymbolIndex({ funcs: [0x2000n], names: [], addrs: [], regions: [] });
  let batchSyncCalls = 0;
  const fakeApp2 = {
    _isEphemeralMode() { return false; },
    backend: { gen: 3 },
    symbols: sym2,
    notes: null,
    viewer: { setSymbols() {}, invalidate() {} },
    v6Workbench: { _autoAnalysisConfig: {} },
    store: {
      get: (k) => {
        if (k === 'sliceIndex') return 0;
        if (k === 'fileInfo') return null;
        return null;
      },
    },
    syncSymbolsStore() { batchSyncCalls++; },
  };
  const providers = App.prototype._buildV6AutoProviders.call(fakeApp2, 3, 0);
  const accepted = providers.onAutoNamedBatch([{ vaHex: '0x2000', newName: 'crypto_init', score: 950 }]);

  assert.equal(accepted.length, 1);
  assert.equal(batchSyncCalls, 1, 'onAutoNamedBatch must call this.syncSymbolsStore() when names are added');
});
