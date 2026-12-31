import test from 'node:test';
import assert from 'node:assert/strict';
import { NoteStore } from '../js/names.js';
import { App } from '../js/app.js';
import { applyWorkspaceProject } from '../js/workspace.js';
import { setLang, t } from '../js/i18n.js';
import { SymbolIndex } from '../js/symbols.js';
import { PatchSet } from '../js/patch.js';

test('R4-T2-01: dispose clears loading synchronously; a settled open cannot mutate the App again', async (testContext) => {
  for (const settlement of ['disposed-error', 'ordinary-error', 'resolve']) {
    await testContext.test(settlement, async () => {
      const effects = [];
      const state = { fileLoading: false };
      const loadingClasses = new Set();
      let ariaBusy = true;
      let busy = false;
      let resolveOpen;
      let rejectOpen;
      const fakeApp = {
        _lifecycleController: new AbortController(),
        _openSequence: 0,
        store: {
          get: (key) => state[key],
          set(patch) { Object.assign(state, patch); effects.push(['store', patch]); },
        },
        dom: {
          app: {
            classList: {
              add(name) { loadingClasses.add(name); effects.push(['class.add', name]); },
              remove(name) { loadingClasses.delete(name); effects.push(['class.remove', name]); },
            },
            removeAttribute(name) {
              if (name === 'aria-busy') ariaBusy = false;
              effects.push(['removeAttribute', name]);
            },
          },
        },
        backend: {
          gen: 1,
          open: () => new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; }),
          dispose() {
            if (settlement === 'disposed-error') {
              rejectOpen(Object.assign(new Error('Backend has been disposed.'), { code: 'BACKEND_DISPOSED' }));
            }
          },
        },
        flushDeltaSave: async () => false,
        persistAnalysisSession: async () => false,
        setBusy(value) { busy = value; effects.push(['busy', value]); },
        updateChrome() { effects.push(['chrome']); },
        applySlice() { effects.push(['slice']); },
        _resetDeltaReadiness() {},
        _clearV6AutoDeferTimer() {},
        forgetSemantics() {},
      };

      const pending = App.prototype.openFile.call(fakeApp, { name: 'a.bin', size: 64 });
      assert.equal(typeof resolveOpen, 'function', 'open must already be pending at the backend');
      assert.equal(state.fileLoading, true);
      assert.equal(loadingClasses.has('is-file-loading'), true);
      assert.equal(busy, true);

      const beforeDispose = effects.length;
      App.prototype.dispose.call(fakeApp);
      assert.equal(fakeApp._lifecycleController.signal.aborted, true);
      assert.deepEqual(effects.slice(beforeDispose), [
        ['store', { fileLoading: false }],
        ['class.remove', 'is-file-loading'],
        ['removeAttribute', 'aria-busy'],
        ['busy', false],
      ], 'dispose performs exactly one immediate cleanup');
      assert.equal(state.fileLoading, false);
      assert.equal(loadingClasses.has('is-file-loading'), false);
      assert.equal(ariaBusy, false);
      assert.equal(busy, false);

      const afterDispose = effects.length;
      if (settlement === 'ordinary-error') rejectOpen(new Error('late backend error'));
      if (settlement === 'resolve') resolveOpen({ name: 'a.bin', size: 64, slices: [] });
      // A late alertDialog would also make this reject: there is no document in this fixture.
      await assert.doesNotReject(pending);
      assert.deepEqual(effects.slice(afterDispose), [], 'late open must not update store, classes, busy UI, chrome or slice');
    });
  }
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

test('openFile protects failed comment drafts until an explicit, current discard', async (t) => {
  for (const decision of ['stay', 'discard', 'edited', 'aborted', 'saved']) {
    await t.test(decision, async () => {
      const notes = new NoteStore('outgoing', [], { enableSync: false, idb: {
        async putDelta() {
          if (decision !== 'saved') throw new Error('storage full');
          return { revision: 1 };
        },
      } });
      notes.setComment(1n, 'local edit');
      let prompts = 0, opens = 0, captures = 0;
      const app = {
        notes, flushDeltaSave() {}, persistAnalysisSession() {},
        workspace: { autosave() { captures++; } },
        _confirmCommentDiscard() {
          prompts++;
          assert.equal(notes.comment(1n), 'local edit');
          assert.equal(notes.persistenceEntries('comments').size, 0);
          if (decision === 'edited') notes.setComment(1n, 'later edit', { save: false });
          if (decision === 'aborted') app._fileErrorController.abort();
          return decision !== 'stay';
        },
        store: { set() {} }, _clearV6AutoDeferTimer() {}, setBusy() {}, updateChrome() {},
        backend: { async open() { opens++; throw Object.assign(new Error('stop after open'), { stale: true }); } },
      };
      await App.prototype.openFile.call(app, { name: 'next.bin', size: 64 });
      const allowed = decision === 'discard' || decision === 'saved';
      assert.equal(prompts, decision === 'saved' ? 0 : 1);
      assert.equal(opens, allowed ? 1 : 0);
      assert.equal(captures, opens);
      assert.equal(notes.comment(1n), decision === 'edited' ? 'later edit' : 'local edit');
      assert.equal(notes.commentDraftRevision == null, decision === 'saved');
      notes.dispose();
    });
  }
});
