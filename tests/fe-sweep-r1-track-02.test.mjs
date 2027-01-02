import test from 'node:test';
import assert from 'node:assert/strict';

import { App } from '../js/app.js';
import {
  ProductWorkspace,
  applyWorkspaceProject,
  binaryIdentity,
} from '../js/workspace.js';
import { createHexProject, parseHexProject } from '../js/project/index.js';
import { formatProjectError } from '../js/project/errors.js';
import { PatchSet } from '../js/patch.js';
import { DeltaSessionStore, BookmarkStore } from '../js/cache/delta-session.js';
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

import { readFileSync } from 'node:fs';
import { NoteStore } from '../js/names.js';

function resetHarness(idb = null) {
  const app = Object.create(App.prototype);
  app.store = makeMockStore({fileInfo:{name:'qa.bin',size:100},sliceIndex:-1});
  app.backend = {gen:1,contentHash:'a'.repeat(64)};
  app.notes = new NoteStore('qa-reset',[],{memoryOnly:true});
  app.patches = new PatchSet();
  app._undoStack=[]; app._redoStack=[];
  app.updateChrome=()=>{};
  app._currentDeltaKey=()=>'qa-A';
  app.deltaSession={remove:async()=>true};
  const rows=new Map();
  const storage={getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v)};
  app.workspace=new ProductWorkspace(app,{storage,idb});
  return app;
}
for (const mode of ['local','queued']) {
  test('reset persists an empty project mirror on reopen: '+mode, async()=>{
    const rows=new Map();
    const idb=mode==='queued'?{loadProject:async k=>rows.get(k),saveProject:async(k,v)=>{rows.set(k,v);}}:null;
    const app=resetHarness(idb);
    await app.workspace.bind();
    app.notes.setName(16n,'qaName'); app.notes.setComment(16n,'qaComment');
    assert.equal(app.workspace.autosave({immediate:true}),true);
    if(idb) await app.workspace.flushAutosave();
    const before=await app.workspace._loadLocal(app.workspace.identity);
    assert.equal(before.user.names.length,1);
    assert.equal(await app.resetDeltaSession(),true);
    // No outgoing autosave on an abrupt reload. Real workspace restore,
    // not an assertion on the already-cleared in-memory maps.
    await app.workspace.bind();
    assert.equal(app.notes.count,0);
    const after=await app.workspace._loadLocal(app.workspace.identity);
    assert.equal(after.user.names.length+after.user.comments.length,0);
  });
}
test('reset confirmation stays pinned to the same file, generation, slice and notes',async()=>{
  const src=readFileSync(new URL('../js/ui/product-base.js',import.meta.url),'utf8');
  const start=src.indexOf('async function resetDeltaFromProduct(');
  const body=src.slice(start,src.indexOf('\nfunction renderDiff(',start));
  for(const change of ['cancel','file','epoch','slice','notes','loading','workspace','workspace-revision','workspace-sequence','unchanged']){
    const app=resetHarness();
    let go,calls=0;
    app.resetDeltaSession=async()=>{calls++;return true;};
    const run=new Function('guardFileLoading','confirmActionDialog','text','toast','formatProjectError','i18nLang',
      body+';return resetDeltaFromProduct;')(()=>false,()=>new Promise(r=>{go=r;}),(ja,en)=>en,()=>{},()=>'',()=>'en');
    const pending=run(app);
    if(change==='file')app.store.set({fileInfo:{name:'other.bin',size:100}});
    if(change==='epoch')app.backend.gen++;
    if(change==='slice')app.store.set({sliceIndex:2});
    if(change==='notes')app.notes={};
    if(change==='loading')app.store.set({fileLoading:true});
    if(change==='workspace')app.workspace={};
    if(change==='workspace-revision')app.workspace.bindingRevision++;
    if(change==='workspace-sequence')app.workspace.bindSequence++;
    go(change!=='cancel');
    assert.equal(await pending,change==='unchanged',change);
    assert.equal(calls,Number(change==='unchanged'),change);
  }
});
test('unbound mirror fails closed before deleting any edits; failed IDB write is not success',async()=>{
  const app=resetHarness({loadProject:async()=>null,saveProject:async()=>{throw Error('fixture: full');}});
  let deletes=0;
  app.deltaSession.remove=async()=>{deletes++;return true;};
  app.notes.setComment(16n,'keep');
  assert.equal(await app.resetDeltaSession(),false);
  assert.equal(deletes,0);
  assert.equal(app.notes.count,1);
  await app.workspace.bind();
  await assert.rejects(app.resetDeltaSession(),{code:'HEX_RESET_PERSISTENCE'});
});
test('reset waits for the actual note tombstone, not a queued-success flag or disposal',async()=>{
  for (const result of ['ok','fail','disposedFail']){
    const app=resetHarness();
    let finish,started;
    const startedPromise=new Promise(r=>{started=r;});
    app.notes=new NoteStore('qa-A',[],{enableSync:false,idb:{
      clearStore:()=>new Promise((r,j)=>{finish=result==='ok'?r:()=>j(Error('fixture: write failed'));started();})
    }});
    await app.workspace.bind();
    let settled=false;
    const pending=app.resetDeltaSession().finally(()=>{settled=true;});
    await startedPromise; assert.equal(settled,false);
    if(result==='disposedFail')app.notes.dispose();
    finish({revision:1});
    if(result==='ok')assert.equal(await pending,true);
    else await assert.rejects(pending,{code:'HEX_RESET_PERSISTENCE'});
  }
});
test('same-key pagehide cannot requeue pre-clear delta during remove; different-file state is untouched',async()=>{
  const app=resetHarness(); await app.workspace.bind();
  app._deltaReadyEpoch=app.backend.gen;app._deltaReadySlice=-1;
  app.notes.setName(16n,'old');
  let done, writes=0;
  app.deltaSession={remove:()=>new Promise(r=>{done=r;}),save:async()=>{writes++;return true;}};
  const pending=app.resetDeltaSession();
  assert.equal(await app.flushDeltaSave(),false);
  assert.equal(app.scheduleDeltaSave(),false);
  assert.equal(await app.resetDeltaSession(),false);
  const n=new NoteStore('qa-B',[],{memoryOnly:true});
  n.setComment(12n,'other');
  app.notes=n;
  done(true);
  assert.equal(await pending,false);
  assert.equal(writes,0); assert.equal(n.count,1);
});
test('normal outgoing immediate save followed by B then A is clean; B keeps its own notes',async()=>{
  const app=resetHarness();
  const open=async h=>{
    app.backend={gen:app.backend.gen+1,contentHash:h.repeat(64)};
    app.store.set({fileInfo:{name:h+'.bin',size:100},sliceIndex:-1});
    app.notes=new NoteStore('qa-'+h,[],{memoryOnly:true});
    await app.workspace.bind();
  };
  await open('a');app.notes.setName(16n,'old');app.workspace.autosave({immediate:true});
  await app.resetDeltaSession();
  app.workspace.autosave({immediate:true}); // openFile saves outgoing A prior to changing backend
  await open('b');app.notes.setComment(12n,'other');app.workspace.autosave({immediate:true});
  await open('a'); assert.equal(app.notes.count,0);
  await open('b'); assert.equal(app.notes.comment(12n),'other');
});
test('only a rebind of the resetting identity waits for the same-key durable mirror',async()=>{
  const rows=new Map();let release,start,delay=false;
  const started=new Promise(r=>{start=r;});
  const idb={loadProject:async k=>rows.get(k),saveProject:async(k,v)=>{
    if(delay){delay=false;start();await new Promise(r=>{release=r;});}
    rows.set(k,v);
  }};
  const app=resetHarness(idb);
  const open=async h=>{
    app.backend={gen:app.backend.gen+1,contentHash:h.repeat(64)};
    app.store.set({fileInfo:{name:h+'.bin',size:100},sliceIndex:-1});
    app.notes=new NoteStore('qa-'+h,[],{memoryOnly:true});
    await app.workspace.bind();
  };
  await open('a');
  app.notes.setName(16n,'old');app.notes.setComment(16n,'old');
  app.workspace.autosave({immediate:true});await app.workspace.flushAutosave();
  delay=true; const resetting=app.resetDeltaSession(); await started;
  app.workspace.autosave({immediate:true}); // outgoing A
  await open('b'); // unrelated B is not blocked
  let rebound=false;const opening=open('a').then(()=>{rebound=true;});
  await new Promise(setImmediate); const loadedBeforeCommit=rebound;
  release();assert.equal(await resetting,true);await opening;
  assert.equal(loadedBeforeCommit,false);
  assert.equal(app.notes.count,0);
  app.workspace.autosave({immediate:true});await app.workspace.flushAutosave();
  await open('a');assert.equal(app.notes.count,0);
});
test('fresh edits after live reset can save before a delayed receipt',async()=>{
  let release,started;
  const wait=new Promise(r=>{started=r;});
  const app=resetHarness({loadProject:async()=>null,saveProject:()=>new Promise(r=>{release=r;started();})});
  await app.workspace.bind();
  let payload=null;
  app.deltaSession={remove:async()=>true,save:async(k,record)=>{payload=record;return true;}};
  app._captureDeltaRecord=()=>({noteCount:app.notes.count});
  app.notes.setName(16n,'old');
  const reset=app.resetDeltaSession();await wait;
  assert.equal(app.notes.count,0);app.notes.setComment(16n,'fresh');
  assert.equal(app.scheduleDeltaSave(),true);
  assert.equal(await app.flushDeltaSave(),true);
  assert.deepEqual(payload,{noteCount:1});
  release();assert.equal(await reset,true);
});

function pendingEditableReset() {
  const app = resetHarness();
  const rows = new Map();
  const storage = {
    get length() { return rows.size; },
    key: (i) => [...rows.keys()][i] ?? null,
    getItem: (k) => rows.get(k) ?? null,
    setItem: (k, v) => rows.set(k, v),
    removeItem: (k) => rows.delete(k),
  };
  const saved = new DeltaSessionStore({ indexedDB: null, localStorage: storage });
  app.deltaSession = saved;
  app._currentDeltaKey = () => 'qa-' + app.backend.contentHash[0];
  app._deltaReadyEpoch = app.backend.gen;
  app._deltaReadySlice = -1;
  return { app, saved, storage };
}
function resetSignal() {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  return { pending, release };
}
async function resetProbe(action, { stage = 'opening', fault = false } = {}) {
  const { app, saved, storage } = pendingEditableReset();
  await app.workspace.bind();
  app.notes.setComment(16n, 'old');
  app._undoStack.push({type:'comment'});
  assert.equal(await app.flushDeltaSave(), true);
  const blocked = resetSignal(), entered = resetSignal();
  if (stage === 'opening') {
    const open = saved._openDb.bind(saved);
    let hold = true;
    saved._openDb = async () => {
      if (hold) {
        hold = false;
        entered.release();
        await blocked.pending;
      }
      return open();
    };
  } else {
    // Simulate a committed deletion whose acknowledgement is delayed past
    // the user edit. The subsequent real store write must repair the copy.
    const remove = saved.remove.bind(saved);
    saved.remove = async (...args) => {
      const success = await remove(...args);
      entered.release();
      await blocked.pending;
      return success;
    };
  }
  const result = app.resetDeltaSession().then(value => ({ value }), error => ({ error:error.code }));
  await entered.pending;
  if (fault) storage.setItem = () => { throw Error('fixture: storage read-only'); };
  const outgoing = await action({ app, saved });
  blocked.release();
  return { app, saved, result: await result, outgoing };
}

for (const [label, action, verify] of [
  ['new comment', app => app.notes.setComment(17n, 'new'), r => r.delta.comments[17] === 'new'],
  ['same-address replacement', app => app.notes.setComment(16n, 'updated'), r => r.delta.comments[16] === 'updated'],
  ['ordinary patch', app => app.patches.add(4, new Uint8Array([1]), new Uint8Array([2])), r => r.delta.patches[0].offset === 4n],
  ['project annotation', app => app.projectAnnotations = [{ id:'new', address:'16', text:'new' }], r => r.delta.projectAnnotations[0]?.text === 'new'],
]) test('reset never clears a pending ' + label, async () => {
  const { app, saved, result } = await resetProbe(({app}) => {action(app);});
  assert.deepEqual(result, {error:'HEX_RESET_NEW_EDITS_SAVED'});
  assert.equal(app._undoStack.length, 1);
  const persisted = await saved.load('qa-a');
  assert.ok(verify(persisted));
});
test('reset repairs an already committed delete from the intact current edits', async () => {
  const { app, saved, result } = await resetProbe(({app}) => {
    app.notes.setComment(17n, 'after durable delete');
  }, {stage:'committed'});
  assert.deepEqual(result, {error:'HEX_RESET_NEW_EDITS_SAVED'});
  assert.equal(app.notes.comment(16n), 'old');
  assert.equal((await saved.load('qa-a')).delta.comments[17], 'after durable delete');
});
test('reset reports export required when the repair write cannot persist', async () => {
  const { app, saved, result } = await resetProbe(({app}) => {
    app.notes.setComment(17n, 'unsaved but exportable');
  }, {stage:'committed', fault:true});
  assert.deepEqual(result, {error:'HEX_RESET_NEW_EDITS_UNSAVED'});
  assert.equal((await saved.load('qa-a')), null);
  assert.equal(JSON.parse(app.exportDeltaJson().json).delta.comments[17], 'unsaved but exportable');
  assert.equal(app._undoStack.length, 1);
});
for (const rebound of ['other-key', 'same-key']) test('pending reset keeps outgoing edits on source only: ' + rebound, async () => {
  let outgoing;
  const { app, saved, result } = await resetProbe(async ({app}) => {
    const oldNotes = app.notes;
    oldNotes.setComment(17n, 'A only');
    outgoing = app.flushDeltaSave(); // same source capture as openFile/selectSlice
    app.workspace.autosave({immediate:true});
    const hash = (rebound === 'other-key' ? 'b' : 'a').repeat(64);
    app.backend = {gen:2, contentHash:hash};
    app.store.set({fileInfo:{name:'rebound.bin',size:100},sliceIndex:-1});
    oldNotes.dispose();
    app.notes = new NoteStore('rebound',[],{memoryOnly:true});
    await app.workspace.bind();
    app.notes.setComment(18n, 'rebinding note');
    app._deltaReadyEpoch = 2;
  });
  assert.deepEqual(result, {value:false});
  assert.equal(await outgoing, true);
  const record = await saved.load('qa-a');
  assert.equal(record.delta.comments[17], 'A only');
  assert.equal(record.delta.comments[18], undefined);
  assert.equal(app.notes.comment(18n), 'rebinding note');
  if (rebound === 'other-key') {
    assert.equal(app.notes.comment(17n), null);
    assert.equal(await app.flushDeltaSave(), true);
    assert.equal((await saved.load('qa-b')).delta.comments[18], 'rebinding note');
    assert.equal((await saved.load('qa-b')).delta.comments[17], undefined);
  }
});
test('navigation-only changes still permit the confirmed reset', async () => {
  const { app, saved, result } = await resetProbe(({app}) => {
    app.store.set({ currentAddress: 24n, routePath: '/strings' });
  });
  assert.deepEqual(result, {value:true});
  assert.equal(app.notes.count, 0);
  assert.equal(app._undoStack.length, 0);
  assert.equal(await saved.load('qa-a'), null);
});

test('a successful repair receipt cannot certify newer edits made during the write', async () => {
  const { app, saved } = pendingEditableReset();
  await app.workspace.bind();
  app.notes.setComment(16n, 'old');
  assert.equal(await app.flushDeltaSave(), true);
  const removeReceipt = resetSignal(), removed = resetSignal();
  const repairReceipt = resetSignal(), repairing = resetSignal();
  const realRemove = saved.remove.bind(saved), realSave = saved.save.bind(saved);
  saved.remove = async (...args) => {
    const result = await realRemove(...args);
    removed.release();
    await removeReceipt.pending;
    return result;
  };
  saved.save = async (...args) => {
    repairing.release();
    await repairReceipt.pending;
    return realSave(...args);
  };
  const result = app.resetDeltaSession().then(value => ({value}), error => ({error:error.code}));
  await removed.pending;
  app.notes.setComment(17n, 'repair snapshot');
  removeReceipt.release();
  await repairing.pending;
  app.notes.setComment(18n, 'entered while repair was pending');
  repairReceipt.release();
  assert.deepEqual(await result, {error:'HEX_RESET_NEW_EDITS_UNSAVED'});
  const first = await saved.load('qa-a');
  assert.equal(first.delta.comments[17], 'repair snapshot');
  assert.equal(first.delta.comments[18], undefined);
  assert.equal(app.notes.comment(18n), 'entered while repair was pending');
  assert.equal(await app.flushDeltaSave(), true);
  assert.equal((await saved.load('qa-a')).delta.comments[18], 'entered while repair was pending');
});

test('a failed outgoing repair is reported without retargeting the newly bound file', async () => {
  let outgoing;
  const { app, saved, result } = await resetProbe(async ({app}) => {
    app.notes.setComment(17n, 'old-file draft');
    outgoing = app.flushDeltaSave();
    app.backend = {gen:2, contentHash:'b'.repeat(64)};
    app.store.set({fileInfo:{name:'b.bin',size:100},sliceIndex:-1});
    app.notes = new NoteStore('b',[],{memoryOnly:true});
    await app.workspace.bind();
    app.notes.setComment(18n, 'B only');
  }, {stage:'committed', fault:true});
  assert.deepEqual(result, {error:'HEX_RESET_SOURCE_SAVE_ATTEMPT_FAILED'});
  assert.equal(await outgoing, false);
  assert.equal(await saved.load('qa-a'), null);
  assert.equal(await saved.load('qa-b'), null);
  assert.equal(app.notes.comment(18n), 'B only');
});

for (const scenario of ['equal-stamp', 'new-stamp', 'earlier-copy-removed']) {
  test('failed outgoing retry reports the request, not assumed data loss: ' + scenario, async () => {
    let saves = 0, outgoing;
    const { app, saved, result } = await resetProbe(async ({app, saved}) => {
      const providerSave = saved.save.bind(saved);
      saved.save = (...args) => ++saves === 1 ? providerSave(...args) : Promise.resolve(false);
      app.notes.setComment(17n, 'first saved edit');
      assert.equal(await app.flushDeltaSave(), true);
      if (scenario === 'new-stamp') app.notes.setComment(17n, 'different latest edit');
      if (scenario === 'earlier-copy-removed') {
        const anotherTab = new DeltaSessionStore({ indexedDB: null, localStorage: saved.localStorage });
        assert.equal(await anotherTab.remove('qa-a'), true);
      }
      assert.equal(await app.flushDeltaSave(), false);
      outgoing = app.flushDeltaSave();
      app.backend = {gen:2, contentHash:'b'.repeat(64)};
      app.store.set({fileInfo:{name:'b.bin',size:100},sliceIndex:-1});
      app.notes = new NoteStore('b',[],{memoryOnly:true});
      await app.workspace.bind();
      app.notes.setComment(18n, 'B only');
    }, {stage:'committed'});
    assert.equal(await outgoing, false);
    assert.equal(saves, 3);
    assert.deepEqual(result, {error:'HEX_RESET_SOURCE_SAVE_ATTEMPT_FAILED'});
    assert.match(formatProjectError(result.error, 'en'), /latest autosave request.*earlier saved copy may still be available/i);
    const source = await saved.load('qa-a');
    assert.equal(source?.delta.comments[17], scenario === 'earlier-copy-removed' ? undefined : 'first saved edit');
    assert.equal(await saved.load('qa-b'), null);
    assert.equal(app.notes.comment(18n), 'B only');
  });
}

test('a superseded outgoing request cannot be reported as the latest failure', async () => {
  const { app, saved } = pendingEditableReset();
  await app.workspace.bind();
  app.notes.setComment(16n, 'old');
  assert.equal(await app.flushDeltaSave(), true);
  const deleted = resetSignal(), releaseDelete = resetSignal(), releaseFailedSave = resetSignal();
  const realRemove = saved.remove.bind(saved), realSave = saved.save.bind(saved);
  let calls = 0;
  saved.remove = async (...args) => {
    const result = await realRemove(...args);
    deleted.release();
    await releaseDelete.pending;
    return result;
  };
  saved.save = (...args) => ++calls === 1 ? releaseFailedSave.pending : realSave(...args);
  const result = app.resetDeltaSession().then(value => ({ value }), error => ({ error:error.code }));
  await deleted.pending;
  app.notes.setComment(17n, 'retained');
  const outgoing = app.flushDeltaSave();
  app.store.set({ fileLoading:true }); // Same old scope, failed attempts to open another file can return here.
  releaseDelete.release();
  await new Promise(setImmediate);
  app.store.set({ fileLoading:false });
  assert.equal(await app.flushDeltaSave(), true);
  releaseFailedSave.release(false);
  assert.equal(await outgoing, false);
  assert.deepEqual(await result, { value:false });
  assert.equal((await saved.load('qa-a')).delta.comments[17], 'retained');
});

test('pending reset on file A does not block resetting a different file B', async () => {
  const app = resetHarness();
  await app.workspace.bind();
  app.notes.setComment(16n, 'A comment');
  let releaseA, removedB = 0;
  app.deltaSession = {
    remove: (k) => k === 'qa-a' ? new Promise((r) => { releaseA = r; }) : (++removedB, Promise.resolve(true)),
    isSaveBlocked: () => false,
    save: async () => true,
  };
  app._currentDeltaKey = () => 'qa-' + app.backend.contentHash[0];
  const resetA = app.resetDeltaSession();
  app.backend = { gen: 2, contentHash: 'b'.repeat(64) };
  app.store.set({ fileInfo: { name: 'b.bin', size: 200 }, sliceIndex: -1 });
  app.notes = new NoteStore('qa-B', [], { memoryOnly: true });
  app.notes.setComment(16n, 'B comment');
  await app.workspace.bind();
  assert.equal(await app.resetDeltaSession(), true);
  assert.equal(removedB, 1);
  assert.equal(app.notes.count, 0);
  releaseA(true);
  assert.equal(await resetA, false);
});

// REG-RESET-PRIMARY-MIRROR (#10285): the explicit reset owns an empty
// project snapshot but must keep the previous backup until primary commit.
test('reset publishes its captured project only after the note tombstone commits',async()=>{
  for(const mode of ['local','queued'])for(const committed of [true,false]){
    let release,start;
    const writes=[];
    const started=new Promise(resolve=>{start=resolve;});
    const app=resetHarness(mode==='queued'?{loadProject:async()=>null,saveProject:async(k,v)=>writes.push([k,v])}:null);
    if(mode==='local')app.workspace.storage.setItem=(k,v)=>writes.push([k,v]);
    app.notes=new NoteStore('reset-primary',[],{enableSync:false,storage:null,idb:{
      clearStore:()=>new Promise((resolve,reject)=>{
        release=()=>committed?resolve({revision:1}):reject(new Error('clear failed'));
        start();
      }),
      loadStore:async()=>({found:false}),
    }});
    await app.workspace.bind();
    const key=app.workspace._localKey(app.workspace.identity);
    const reset=app.resetDeltaSession();
    await started;
    assert.equal(writes.length,0);
    release();
    if(committed){
      assert.equal(await reset,true);
      assert.equal(writes.length,1);
      assert.equal(writes[0][0],key);
    }else{
      await assert.rejects(reset,{code:'HEX_RESET_PERSISTENCE'});
      assert.equal(writes.length,0);
    }
  }
});

// REG-ORDINARY-RESET-RECOVERY: a deliberately confirmed reset replaces an
// unread prior mirror only after its own primary and mirror receipts.
for(const mode of ['local','queued'])for(const outcome of ['ok','primary-fail','mirror-fail']){
  test(`REG-ORDINARY-RESET-RECOVERY ${mode} ${outcome}`,async()=>{
    const rows=new Map(), mirrors=new Map();let unread=null,failMirror=false;
    const read=k=>{if(k===unread){unread=null;throw Error('one transient mirror read failure');}return mirrors.get(k)??null;};
    const write=(k,v)=>{if(failMirror)throw Error('mirror write refused');mirrors.set(k,v);};
    const storage={get length(){return rows.size;},key:i=>[...rows.keys()][i]??null,
      getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,String(v)),removeItem:k=>rows.delete(k)};
    const mirrorStorage={getItem:read,setItem:write};
    const idb=mode==='queued'?{loadProject:async k=>read(k),saveProject:async(k,v)=>write(k,v)}:null;
    const make=()=>{
      const app=resetHarness();app.notes.dispose();app.notes=new NoteStore('reset-recovery',[],{storage,enableSync:false});
      app.bookmarks=new BookmarkStore();app.workspace=new ProductWorkspace(app,{storage:mirrorStorage,idb});return app;
    };
    const first=make();await first.workspace.bind();
    assert.equal(first.notes.setComment(7n,'prior ordinary memo'),true);
    first.bookmarks.setNote(9n,{note:'prior ordinary bookmark'});
    assert.equal(first.workspace.autosave({immediate:true}),true);
    if(idb)assert.equal(await first.workspace.flushAutosave(),true);
    const key=first.workspace._localKey(first.workspace.identity), prior=mirrors.get(key);first.notes.dispose();
    unread=key;const app=make(),ws=app.workspace;await ws.bind();
    assert.equal(ws.canEditBookmarkMetadata(),false);
    const clear=app.notes.clear.bind(app.notes);
    if(mode==='queued')app.notes.clear=opts=>Promise.resolve(outcome==='primary-fail'?false:clear(opts));
    else if(outcome==='primary-fail')app.notes.clear=()=>false;
    failMirror=outcome==='mirror-fail';
    try{
      if(outcome==='ok'){
        assert.equal(await app.resetDeltaSession(),true);
        assert.equal(ws.canEditBookmarkMetadata(),true);
        assert.deepEqual(parseHexProject(mirrors.get(key)).user.bookmarks,[]);
        assert.equal(app.notes.setComment(7n,'new ordinary memo'),true);
        assert.equal(ws.autosave({immediate:true}),true);
        if(idb)assert.equal(await ws.flushAutosave(),true);
        assert.equal(parseHexProject(mirrors.get(key)).user.comments[0].value,'new ordinary memo');
      }else{
        await assert.rejects(app.resetDeltaSession(),{code:'HEX_RESET_PERSISTENCE'});
        assert.equal(ws.canEditBookmarkMetadata(),false);assert.equal(mirrors.get(key),prior);
      }
    }finally{app.notes.dispose();}
    failMirror=false;const fresh=make();await fresh.workspace.bind();
    try{
      assert.equal(fresh.notes.comment(7n),outcome==='ok'?'new ordinary memo':outcome==='primary-fail'?'prior ordinary memo':null);
      assert.equal(fresh.bookmarks.get(9n)?.note??null,outcome==='ok'?null:'prior ordinary bookmark');
    }finally{fresh.notes.dispose();}
  });
}

test('REG-ORDINARY-RESET-RECOVERY exact old mirror receipt cannot release a later binding guard',async()=>{
  const rows=new Map();let unread=null,held=false;
  const entered=resetSignal(),gate=resetSignal();
  const idb={loadProject:async k=>{if(k===unread){unread=null;throw Error('transient read');}return rows.get(k);},
    saveProject:async(k,v)=>{if(held){held=false;entered.release();await gate.pending;}rows.set(k,v);}};
  const app=resetHarness(idb),ws=app.workspace;
  const clear=app.notes.clear.bind(app.notes);app.notes.clear=opts=>Promise.resolve(clear(opts));
  await ws.bind();app.notes.setComment(7n,'old source memo');
  ws.autosave({immediate:true});await ws.flushAutosave();
  const aKey=ws._localKey(ws.identity);unread=aKey;await ws.bind();
  assert.equal(ws.canEditBookmarkMetadata(),false);
  held=true;const resetting=app.resetDeltaSession();await entered.pending;
  const next=new NoteStore('new ordinary scope',[],{memoryOnly:true});next.setComment(7n,'next memo');
  app.notes.dispose();app.notes=next;app.backend={gen:2,contentHash:'b'.repeat(64)};
  app.store.set({fileInfo:{name:'next.txt',size:100},sliceIndex:-1});
  // New binding independently observes another unread project mirror.
  unread=ws._localKey(binaryIdentity(app));await ws.bind();
  assert.equal(ws.canEditBookmarkMetadata(),false);
  gate.release();assert.equal(await resetting,true);
  assert.equal(ws.canEditBookmarkMetadata(),false);
  assert.equal(app.notes.comment(7n),'next memo');
  assert.deepEqual(parseHexProject(rows.get(aKey)).user.comments,[]);
  next.dispose();
});

test('REG-ORDINARY-RESET-RECOVERY new ordinary edit retains its own mirror receipt after delayed reset',async()=>{
  const rows=new Map(), entered=resetSignal(),gate=resetSignal();let unread=false,held=false;
  const idb={loadProject:async k=>{if(unread){unread=false;throw Error('transient read');}return rows.get(k);},
    saveProject:async(k,v)=>{if(held){held=false;entered.release();await gate.pending;}rows.set(k,v);}};
  const app=resetHarness(idb),ws=app.workspace;
  const clear=app.notes.clear.bind(app.notes);app.notes.clear=opts=>Promise.resolve(clear(opts));
  await ws.bind();app.notes.setComment(7n,'prior');ws.autosave({immediate:true});await ws.flushAutosave();
  const key=ws._localKey(ws.identity);unread=true;await ws.bind();assert.equal(ws.canEditBookmarkMetadata(),false);
  held=true;const resetting=app.resetDeltaSession();await entered.pending;
  app.notes.setComment(7n,'new ordinary edit');
  assert.equal(parseHexProject(rows.get(key)).user.comments[0].value,'prior');
  gate.release();assert.equal(await resetting,true);
  assert.equal(app.notes.comment(7n),'new ordinary edit');assert.equal(ws.canEditBookmarkMetadata(),true);
  assert.equal(await ws.flushAutosave(),true);
  assert.equal(parseHexProject(rows.get(key)).user.comments[0].value,'new ordinary edit');
});

// #10298 REG-DELTA-RESET-STATUS: a confirmed removal retires the old
// failure before the independently persisted project mirror can settle.
test('REG-DELTA-RESET-STATUS: only a confirmed removal clears the discarded draft warning', async () => {
  const { app, saved } = pendingEditableReset();
  await app.workspace.bind();
  app.notes.setComment(16n, 'discard this draft');
  const old = { code: 'ENTRY_TOO_LARGE' };
  saved.save = async () => { saved.lastError = old; return false; };
  assert.equal(await app.flushDeltaSave(), false);
  assert.equal(app._lastSaveError, old);
  const remove = saved.remove.bind(saved);
  saved.remove = async () => false;
  assert.equal(await app.resetDeltaSession(), false);
  app._clearSaveError();
  assert.equal(app._lastSaveError, old);
  saved.remove = remove;
  assert.equal(await app.resetDeltaSession(), true);
  app._clearSaveError();
  assert.equal(app._saveErrorActive, false);
  assert.equal(app.store.get('saveError'), null);
});

test('REG-DELTA-RESET-STATUS: a newer write failure survives the late reset receipt', async () => {
  const { app, saved } = pendingEditableReset();
  await app.workspace.bind();
  app.notes.setComment(16n, 'old');
  const old = { code: 'ENTRY_TOO_LARGE' }, later = { code: 'STORAGE_UNAVAILABLE' };
  let failure = old;
  saved.save = async () => { saved.lastError = failure; return false; };
  assert.equal(await app.flushDeltaSave(), false);
  assert.equal(app._lastSaveError, old);
  const started = resetSignal(), hold = resetSignal();
  const persist = app.workspace.persistReset.bind(app.workspace);
  app.workspace.persistReset = async receipt => {
    const result = await persist(receipt);
    started.release();
    await hold.pending;
    return result;
  };
  const reset = app.resetDeltaSession();
  await started.pending;
  try {
    assert.equal(app._saveErrorActive, false);
    app.notes.setComment(17n, 'new draft');
    failure = later;
    assert.equal(await app.flushDeltaSave(), false);
  } finally { hold.release(); }
  assert.equal(await reset, true);
  app._clearSaveError();
  assert.equal(app._lastSaveError, later);
});
