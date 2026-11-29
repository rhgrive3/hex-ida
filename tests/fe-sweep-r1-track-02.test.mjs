import test from 'node:test';
import assert from 'node:assert/strict';

import { App } from '../js/app.js';
import {
  ProductWorkspace,
  applyWorkspaceProject,
  binaryIdentity,
} from '../js/workspace.js';
import { createHexProject } from '../js/project/index.js';
import { PatchSet } from '../js/patch.js';
import { t, setLang, lang } from '../js/i18n.js';

function makeClassList() {
  const set = new Set();
  return {
    add: (...cls) => { for (const c of cls) set.add(c); },
    remove: (...cls) => { for (const c of cls) set.delete(c); },
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) set.delete(c);
        else set.add(c);
      } else if (force) set.add(c);
      else set.delete(c);
    },
    contains: (c) => set.has(c),
  };
}

function makeMockStore(initial = {}) {
  const data = { ...initial };
  return {
    get: (k) => data[k],
    set: (patch) => Object.assign(data, patch),
    _data: data,
  };
}

test('T2-01: resetDeltaSession aborts state wipe if file/slice changes during async remove', async () => {
  const app = Object.create(App.prototype);
  app._deltaSaveTimer = null;
  app._applyingDelta = false;
  app._undoStack = [{ type: 'name' }];
  app._redoStack = [];
  app.backend = { gen: 1, contentHash: 'a'.repeat(64) };
  app.store = makeMockStore({
    fileInfo: { name: 'a.bin', size: 100, slices: [] },
    sliceIndex: 0,
    currentRegion: null,
  });

  let notesCleared = 0;
  let bookmarksCleared = 0;
  app.notes = { clear: () => { notesCleared++; } };
  app.bookmarks = { clear: () => { bookmarksCleared++; } };
  app.patches = { clear: () => {} };
  app.symbols = null;
  app.navigation = { reset: () => {} };
  app.updateChrome = () => {};

  let resolveRemove;
  app.deltaSession = {
    remove: () => new Promise((r) => { resolveRemove = r; }),
  };

  const p = app.resetDeltaSession();
  // Simulate switching to another binary before remove resolves
  app.backend.gen = 2;
  resolveRemove();
  const ok = await p;

  assert.equal(ok, false);
  assert.equal(notesCleared, 0, 'must not clear new file notes');
  assert.equal(bookmarksCleared, 0, 'must not clear new file bookmarks');
  assert.equal(app._undoStack.length, 1, 'must not clear new file undo stack');
});

test('T2-02: persistAnalysisSession aborts if epoch or fileInfo changes during ensureBinaryId', async () => {
  const app = Object.create(App.prototype);
  app.sampleOpen = false;
  app._syncAutoReportWasmAnalysis = () => {};
  const infoA = { name: 'a.bin', size: 100 };
  const infoB = { name: 'b.bin', size: 200 };
  app.store = makeMockStore({ fileInfo: infoA, sliceIndex: 0 });

  let resolveId;
  app.backend = {
    gen: 1,
    binaryId: null,
    ensureBinaryId: () => new Promise((r) => { resolveId = r; }),
  };
  let saveCalls = 0;
  app.analysisResume = {
    save: async () => { saveCalls++; return true; },
  };

  const p = app.persistAnalysisSession();
  // Switch to another file with the same sliceIndex=0 before ensureBinaryId resolves
  app.backend.gen = 2;
  app.store.set({ fileInfo: infoB, sliceIndex: 0 });
  resolveId('bin_sha256_' + 'a'.repeat(64));

  const saved = await p;
  assert.equal(saved, false);
  assert.equal(saveCalls, 0, 'stale persistAnalysisSession must not write across file switch');
});

test('T2-03: onKey guards IME composing, modifier keys on single-key shortcuts, and browser keys during fileLoading', () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    querySelector: () => null,
    getElementById: () => null,
  };
  try {
    const app = Object.create(App.prototype);
    let popoverClosed = 0;
    let explainToggled = 0;
    let scrolledPages = 0;
    app.store = makeMockStore({ fileLoading: false, currentRegion: { id: 'r0' } });
    app.prefs = { explain: true };
    app.v6 = {
      getActivePopoverKind: () => 'inspect',
      closeActivePopover: () => { popoverClosed++; },
    };
    app.viewer = {
      highlightedReg: null,
      rangeMode: false,
      selectionRange: () => null,
      scrollByPages: () => { scrolledPages++; },
      extendByPages: () => {},
    };
    app.setExplain = () => { explainToggled++; };

    // 1. IME composing Escape must NOT close popover
    let prevented = false;
    app.onKey({
      defaultPrevented: false,
      isComposing: true,
      key: 'Escape',
      target: { tagName: 'INPUT' },
      preventDefault: () => { prevented = true; },
    });
    assert.equal(popoverClosed, 0);
    assert.equal(prevented, false);

    // 2. Ctrl+Space (IME switch) and Ctrl+E / Alt+E must NOT trigger viewer single-key shortcuts
    for (const ev of [
      { key: ' ', ctrlKey: true, metaKey: false, altKey: false },
      { key: 'e', ctrlKey: true, metaKey: false, altKey: false },
      { key: 'e', ctrlKey: false, metaKey: false, altKey: true },
    ]) {
      let p = false;
      app.onKey({
        defaultPrevented: false,
        isComposing: false,
        target: null,
        preventDefault: () => { p = true; },
        ...ev,
      });
      assert.equal(p, false, `modifier shortcut ${ev.key} must not be prevented`);
    }
    assert.equal(scrolledPages, 0);
    assert.equal(explainToggled, 0);

    // 3. During fileLoading, browser keys (Cmd+R, F5, Tab) are NOT prevented, while app shortcuts (Cmd+F) ARE prevented
    app.store.set({ fileLoading: true });
    let reloadPrevented = false;
    app.onKey({
      defaultPrevented: false,
      key: 'r',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      target: null,
      preventDefault: () => { reloadPrevented = true; },
    });
    assert.equal(reloadPrevented, false, 'Cmd+R must not be blocked during fileLoading');

    let f5Prevented = false;
    app.onKey({
      defaultPrevented: false,
      key: 'F5',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      target: null,
      preventDefault: () => { f5Prevented = true; },
    });
    assert.equal(f5Prevented, false, 'F5 must not be blocked during fileLoading');

    let findPrevented = false;
    app.onKey({
      defaultPrevented: false,
      key: 'f',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      target: null,
      preventDefault: () => { findPrevented = true; },
    });
    assert.equal(findPrevented, true, 'Cmd+F app shortcut must still be prevented during fileLoading');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('T2-04: ProductWorkspace._resetBoundState avoids flushing mismatched live binary into old key and aborts active diff', async () => {
  const hashA = 'bin_sha256_' + '1'.repeat(64);
  const hashB = 'bin_sha256_' + '2'.repeat(64);
  const state = new Map([
    ['file', { name: 'a.bin', size: 1024 }],
    ['fileInfo', { name: 'a.bin', size: 1024, slices: [{ offset: 0n, size: 1024n, info: { uuid: 'U-A', architecture: 'arm64' } }] }],
    ['sliceIndex', 0],
    ['architecture', 'arm64'],
  ]);
  const app = {
    store: {
      get: (k) => state.get(k),
      set: (obj) => { for (const [k, v] of Object.entries(obj)) state.set(k, v); },
    },
    backend: { gen: 1, binaryId: hashA, contentHash: hashA, ensureBinaryId: async () => app.backend.binaryId },
    notes: { id: 'n1', names: new Map([['4096', 'old_name']]), comments: new Map(), types: new Map(), vars: new Map(), structs: [], nameEntries: () => [] },
    patches: new PatchSet(),
    prefs: { lang: 'ja', explain: true, textSize: 'm' },
    navigation: { entries: [], index: -1, limit: 40, bookmarks: [] },
    bookmarks: { list: () => [] },
  };

  const saved = [];
  const idb = {
    async saveProject(key, payload) { saved.push({ key, payload }); },
    async loadProject() { return null; },
    async flush() {},
  };

  const ws = new ProductWorkspace(app, { idb, storage: null, autosaveDebounceMs: 200 });
  await ws.bind();
  const keyA = ws._localKey(ws.identity);

  // Schedule debounced autosave on binary A
  ws.autosave();

  // Switch live app state to binary B without invalidating first, then bind binary B
  app.backend.binaryId = hashB;
  app.backend.contentHash = hashB;
  app.notes.names.clear();
  app.notes.names.set('8192', 'new_binary_b_name');
  state.set('fileInfo', { name: 'b.bin', size: 2048, slices: [{ offset: 0n, size: 2048n, info: { uuid: 'U-B', architecture: 'arm64' } }] });

  await ws.bind();
  await ws.flushAutosave();

  assert.equal(saved.filter((x) => x.key === keyA).length, 0, 'must not flush binary B state into binary A key');

  // Verify active diff AbortController is aborted on invalidate()
  let aborted = false;
  ws._busyAbortController = new AbortController();
  ws._busyAbortController.signal.addEventListener('abort', () => { aborted = true; });
  ws.busy = Promise.resolve(null);
  ws.invalidate();
  assert.equal(aborted, true, 'invalidate() must abort in-flight diff controller');
  assert.equal(ws.busy, null);
  assert.equal(ws._busyAbortController, null);
});

test('T2-05: _presentationMatchesFunction handles BigInt rows and rejects unselected (-1) rows', () => {
  const app = Object.create(App.prototype);
  app.symbols = {
    functionAt: (addr) => {
      const a = BigInt(addr);
      if (a >= 0x1000n && a < 0x1100n) return { start: 0x1000n };
      if (a >= 0x2000n && a < 0x2100n) return { start: 0x2000n };
      return null;
    },
  };
  app.viewer = {
    rowAddress: (row) => (BigInt(row) === 10n ? 0x1004n : 0x2004n),
  };

  app.store = makeMockStore({ selectedRow: -1 });
  assert.equal(app._presentationMatchesFunction(0x1000n), false, 'unselected row (-1) must not match stale function');

  app.store = makeMockStore({ selectedRow: 10n });
  assert.equal(app._presentationMatchesFunction(0x1000n), true, 'matching BigInt row must return true');
  assert.equal(app._presentationMatchesFunction(0x2000n), false, 'non-matching BigInt row must return false');
});

test('T2-06: App.dispose clears tracked timers and disposes workspace, viewer, and backend', async () => {
  const app = Object.create(App.prototype);
  app._lifecycleController = new AbortController();
  app._unsubAutoAnalysisStatus = () => {};
  app._resetDeltaReadiness = () => {};
  app.noteAttachController = new AbortController();
  app.notes = { dispose: () => {} };
  app.forgetSemantics = () => {};

  const disposed = [];
  app.workspace = { dispose: () => disposed.push('workspace') };
  app.v6 = { dispose: () => disposed.push('v6') };
  app.viewer = { dispose: () => disposed.push('viewer') };
  app.backend = { dispose: () => disposed.push('backend') };

  let timerFired = false;
  app._welcomeTimer = setTimeout(() => { timerFired = true; }, 10);
  app._resizeTimer = setTimeout(() => { timerFired = true; }, 10);
  app._sampleGuideTimer = setTimeout(() => { timerFired = true; }, 10);

  app.dispose();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(timerFired, false, 'all tracked timers must be cancelled on dispose');
  assert.deepEqual(disposed, ['workspace', 'v6', 'viewer', 'backend']);
  assert.equal(app._lifecycleController.signal.aborted, true);
});

test('T2-07: onTopChange and updateSelectionBar handle null rowAddress without throwing', () => {
  const app = Object.create(App.prototype);
  app._saveErrorActive = false;
  app.store = makeMockStore({ currentAddress: 0x1000n });
  app.dom = {
    addrCur: { textContent: '' },
    stRight: { textContent: '' },
    selbar: { hidden: true },
    select: { setAttribute: () => {} },
    selCount: { textContent: '' },
    selRange: { textContent: '' },
  };
  app.viewer = {
    totalRows: 10,
    rangeMode: true,
    selectionRange: () => ({ start: 0, end: 5, count: 6 }),
    rowAddress: () => null,
  };

  assert.doesNotThrow(() => app.onTopChange(0, null));
  assert.equal(app.dom.addrCur.textContent, '—');

  assert.doesNotThrow(() => app.updateSelectionBar());
  assert.equal(app.dom.selRange.textContent, '—–—');
});

test('T2-08: applyWorkspaceProject tolerates missing project.user without TypeError', () => {
  const app = {
    store: makeMockStore({ regions: [] }),
    notes: {
      id: 'n1',
      names: new Map(),
      comments: new Map(),
      types: new Map(),
      vars: new Map(),
      structs: [],
      dirty: false,
      nameEntries: () => [],
      save: () => true,
    },
    patches: new PatchSet(),
    prefs: { lang: 'ja', explain: true, textSize: 'm' },
    navigation: { entries: [], index: -1, limit: 40, bookmarks: [], snapshot: () => ({}) },
    bookmarks: { list: () => [], restore: () => {} },
  };

  assert.doesNotThrow(() => applyWorkspaceProject(app, { navigation: {}, findings: {} }));
});

test('T2-09: applyWorkspaceProject rollback restores navigation UI and avoids leaking settings on save failure', () => {
  let langSetCalls = 0;
  let navOnChangeCalls = [];
  const app = {
    store: makeMockStore({ regions: [] }),
    notes: {
      id: 'n1',
      names: new Map(),
      comments: new Map(),
      types: new Map(),
      vars: new Map(),
      structs: [],
      dirty: false,
      lastSaveError: { code: 'QUOTA_EXCEEDED' },
      nameEntries: () => [],
      save: () => false,
    },
    patches: new PatchSet(),
    prefs: { lang: 'ja', explain: true, textSize: 'm' },
    setLanguage: () => { langSetCalls++; },
    setExplain: () => { langSetCalls++; },
    setTextSize: () => { langSetCalls++; },
    navigation: {
      entries: [{ key: 'orig' }],
      index: 0,
      limit: 40,
      bookmarks: [],
      snapshot: () => ({ entries: app.navigation.entries, index: app.navigation.index }),
      onChange: (snap) => navOnChangeCalls.push(snap),
    },
    bookmarks: { list: () => [], restore: () => {} },
  };

  const incoming = createHexProject({
    binary: { hash: 'bin_sha256_' + 'a'.repeat(64), metadata: {} },
    analysisSettings: { language: 'en', explain: false, textSize: 'xl' },
    navigation: { history: [{ key: 'new1' }, { key: 'new2' }], cursorIndex: 1 },
  });

  assert.throws(() => applyWorkspaceProject(app, incoming), /QUOTA_EXCEEDED/);
  assert.equal(langSetCalls, 0, 'settings side effects must not run before notes.save succeeds');
  assert.equal(app.navigation.entries[0].key, 'orig');
  assert.equal(navOnChangeCalls.at(-1).entries[0].key, 'orig', 'rollback must notify navigation.onChange');
});

test('T2-10: applyTextSize does not throw when uiRoot() returns null', () => {
  const prevRoot = globalThis.__HEX_UI_ROOT__;
  const prevDoc = globalThis.document;
  delete globalThis.__HEX_UI_ROOT__;
  globalThis.document = undefined;
  try {
    const app = Object.create(App.prototype);
    let measured = false;
    app.viewer = { measure: () => { measured = true; } };
    assert.doesNotThrow(() => app.applyTextSize('l'));
    assert.equal(measured, true);
  } finally {
    if (prevRoot !== undefined) globalThis.__HEX_UI_ROOT__ = prevRoot;
    globalThis.document = prevDoc;
  }
});

test('T2-11: applySlice does not expose raw {arch} placeholder when architecture is null', () => {
  setLang('ja');
  const prevDoc = globalThis.document;
  const toastNodes = [];
  const makeNode = () => ({
    className: '',
    textContent: '',
    classList: makeClassList(),
    setAttribute: () => {},
    append: (...nodes) => toastNodes.push(...nodes),
    remove: () => {},
    querySelector: () => null,
  });
  const overlays = makeNode();
  globalThis.document = {
    createElement: () => makeNode(),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    body: overlays,
  };
  try {
    const app = Object.create(App.prototype);
    app.backend = { gen: 1, analyze: () => new Promise(() => {}), probe: async () => {} };
    app.store = makeMockStore({});
    app.viewer = { setRelocations: () => {}, setMode: () => {} };
    app.navigation = { reset: () => {} };
    app.preferredMode = 'asm';
    app._renderIntegrityBanner = () => {};
    app.updateModeUI = () => {};
    app.pickDefaultRegion = () => null;
    app.selectRegion = () => {};
    app.syncSymbolsStore = () => {};

    const info = {
      slices: [{
        capability: { architecture: null, canDisassemble: false },
        info: { isArm64: false },
        regions: [],
      }],
    };
    app.applySlice(0, info);
    assert.ok(toastNodes.length > 0);
    assert.doesNotMatch(toastNodes[0].textContent, /\{arch\}/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('T2-12: applyLabels re-translates visible integrity banner and active save error badge on language switch', () => {
  const prevDoc = globalThis.document;
  const prevRoot = globalThis.__HEX_UI_ROOT__;
  globalThis.document = {
    querySelectorAll: () => [],
    title: '',
  };
  try {
    setLang('ja');
    const app = Object.create(App.prototype);
    const info = { name: 'broken.bin', truncated: true, warnings: ['eof'], slices: [] };
    app.store = makeMockStore({ fileInfo: info, sliceIndex: -1 });
    app.prefs = { explain: true };
    const stClass = makeClassList();
    app.dom = {
      explain: { setAttribute: () => {} },
      integrityBanner: { hidden: false, textContent: '', ownerDocument: null },
      stRight: { textContent: `1 / 10 · ${t('status.saveFailed')}`, title: '', classList: stClass },
    };
    app._saveErrorActive = true;
    app._lastSaveError = { code: 'QUOTA_EXCEEDED' };
    app._saveErrorBadgeText = t('status.saveFailed');
    app.updateChrome = () => {};
    app._renderAutoAnalysisStatus = () => {};

    // Render initially in ja
    app._renderIntegrityBanner(info, null);
    assert.ok(app.dom.integrityBanner.textContent.includes(t('err.truncatedBannerTitle')));

    // Switch to en and re-apply labels
    setLang('en');
    assert.equal(lang(), 'en');
    app.applyLabels();

    assert.ok(app.dom.integrityBanner.textContent.includes(t('err.truncatedBannerTitle')));
    assert.equal(app.dom.stRight.textContent, `1 / 10 · ${t('status.saveFailed')}`);
    assert.ok(app.dom.stRight.title.length > 0);
  } finally {
    setLang('ja');
    globalThis.document = prevDoc;
    if (prevRoot !== undefined) globalThis.__HEX_UI_ROOT__ = prevRoot;
  }
});
