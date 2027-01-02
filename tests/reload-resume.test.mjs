/*
 * A reload must bring back the same screen and the finished analysis of the
 * same file, slice and app version, and never those of another.
 *
 * REG-RELOAD-SCREEN, REG-RELOAD-REPORT, REG-RELOAD-STAGES, REG-RELOAD-CLASSES.
 * The whole path in a browser: tests/ui/reload-resume.browser.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installSheetDom } from './helpers/sheet-dom.mjs';
import { AnalysisResumeStore, overviewInputKey, storableOverview } from '../js/cache/analysis-resume.js';
import { installAutoReportIdentityBoundary, adoptRestoredReport } from '../js/analysis/auto-report-identity.js';
import { createScreenRestore, readScreenNote, captureScreenNote } from '../js/ui/screen-restore.js';
import { App } from '../js/app.js';

installSheetDom();

const BINARY = 'bin_sha256_' + 'a'.repeat(64);
const OTHER = 'bin_sha256_' + 'b'.repeat(64);

function memoryStore(records, analysisIdentity = 'version-1') {
  const store = new AnalysisResumeStore({ indexedDB:null, storage:null, analysisIdentity });
  store.get = async (key) => (records.has(key) ? structuredClone(records.get(key)) : null);
  store.put = async (key, value) => { records.set(key, structuredClone(value)); return true; };
  store.deleteKey = async (key) => records.delete(key);
  return store;
}

function analysedApp({ snapshotId = 'snap-before', names = [], patches = [] } = {}) {
  const state = { sliceIndex:0, architecture:'arm64', fileInfo:{ name:'game' } };
  const app = {
    names, patchList:patches, snapshotId,
    backend:{ gen:1, binaryId:BINARY },
    store:{ get:(key) => state[key], state },
    symbols:{ gen:3, functionCount:174698, functionTopologyRevision:0, addrs:{ length:65671 } },
    program:{ callCount:847541, refCount:385667, completeness:{ complete:true } },
    stringIndex:Object.assign([{ text:'score' }], { complete:true }),
    notes:{ nameEntries:() => app.names },
    patches:{ list:() => app.patchList },
    analysisQueries:{ snapshot:async () => ({ snapshotId:app.snapshotId }) },
  };
  return installAutoReportIdentityBoundary(app);
}

function finishReport(app) {
  app.autoReport = {
    key:'text', snapshotId:app.snapshotId,
    report:{ goals:[{ id:'score', verdict:'likely' }], notes:[], stats:{ functions:174698 }, wasmAnalysis:{ virtualTree:{ getChildren() {} } } },
  };
  return app;
}

test('REG-RELOAD-REPORT: a finished report is stored without its live part, for this binary, slice and version only', async () => {
  const before = finishReport(analysedApp());
  const overview = storableOverview(before);
  assert.equal(overview.report.wasmAnalysis, undefined);
  assert.equal(overview.originSnapshotId, 'snap-before');
  const records = new Map();
  assert.equal(await memoryStore(records).saveOverview(BINARY, 0, overview), true);
  assert.equal((await memoryStore(records).loadOverview(BINARY, 0)).report.goals[0].verdict, 'likely');
  assert.equal(await memoryStore(records).loadOverview(BINARY, 1), null, 'another slice');
  assert.equal(await memoryStore(records).loadOverview(OTHER, 0), null, 'another file');
  assert.equal(await memoryStore(records, 'version-2').loadOverview(BINARY, 0), null, 'another app version');

  const cancelled = finishReport(analysedApp());
  cancelled.autoReport.report.notes.push('cancelled');
  assert.equal(storableOverview(cancelled), null, 'a cancelled run is not a result');
  const imported = analysedApp();
  imported.autoReport = { report:{ confirmed:[], notes:['restored-project'] }, key:'text' };
  assert.equal(storableOverview(imported), null, 'an imported project has no automatic report');
});

test('REG-RELOAD-REPORT: the stored report becomes current only with the same inputs, and stops being so when they change', async () => {
  const stored = structuredClone(storableOverview(finishReport(analysedApp())));

  // Generations, serials and the second scan's reference total differ after a reload.
  const after = analysedApp({ snapshotId:'snap-after' });
  after.symbols.gen = 5;
  after.program.refCount = 385803;
  assert.equal(await adoptRestoredReport(after, stored, overviewInputKey), true);
  assert.equal(after.autoReport.snapshotId, 'snap-after');
  assert.equal(after.autoReport.report.snapshotId, 'snap-after');
  assert.equal(after.autoReport.report.originSnapshotId, 'snap-before');
  assert.equal(after.autoReport.fromStorage, true);

  // Reading the classes again moves the snapshot, not the inputs.
  const first = after.autoReport.report;
  first.wasmAnalysis = { marker:1 };
  after.snapshotId = 'snap-later';
  await after.analysisQueries.snapshot();
  assert.equal(after.autoReport.snapshotId, 'snap-later');
  assert.equal(after.autoReport.report.wasmAnalysis.marker, 1);
  assert.notEqual(after.autoReport.report, first, 'claims are bound to one report object per snapshot');

  // One renamed function is another input.
  after.names = [{ addr:0x1000n, name:'player_score' }];
  after.snapshotId = 'snap-renamed';
  await after.analysisQueries.snapshot();
  assert.equal(after.autoReport, null);

  for (const [reason, change] of [
    ['a rename', (app) => { app.names = [{ addr:0x1000n, name:'x' }]; }],
    ['a patch', (app) => { app.patchList = [{ offset:4n, after:[0x1f, 0x20, 0x03, 0xd5] }]; }],
    ['a different function list', (app) => { app.symbols.functionCount = 153492; }],
  ]) {
    const app = analysedApp({ snapshotId:'snap-after' });
    change(app);
    assert.equal(await adoptRestoredReport(app, stored, overviewInputKey), false, reason);
    assert.equal(app.autoReport, null, reason);
  }

  // A report computed meanwhile is newer and stays.
  const busy = finishReport(analysedApp({ snapshotId:'snap-after' }));
  assert.equal(await adoptRestoredReport(busy, stored, overviewInputKey), false);
  assert.equal(busy.autoReport.fromStorage, undefined);
});

test('REG-RELOAD-STAGES: a finished stage counts only when its data came back from the same app version', async () => {
  const done = { completed:true };
  const cache = (analysisIdentity) => ({
    version:2, analysisIdentity, stages:{ names:done, strings:done, callgraph:{ completed:true, autoWasm:true }, goals:done },
    recoveredNamesSummary:{ entries:[] }, goalCandidatesSummary:[{ vaHex:'0x1000', name:'main' }],
  });
  const restore = async ({ saved = 'version-1', restored = true, program = { __hexAutoWasm:true }, strings = [] } = {}) => {
    let applied = null;
    const app = Object.assign(Object.create(App.prototype), {
      backend:{ gen:4 }, store:{ get:(key) => ({ sliceIndex:0, fileInfo:{} })[key], set() {} },
      deltaSession:{ load:async () => ({ delta:{}, resume:{ stagedAutoAnalysis:cache(saved) } }), isSaveBlocked:() => false },
      analysisResume:{ analysisIdentity:'version-1' }, symbols:{ functionCount:9 }, program, stringIndex:strings,
      _analysisRestore:{ epoch:4, sliceIndex:0, restored }, _deltaReadyEpoch:-1,
      _currentDeltaKey:() => 'key', _isEphemeralMode:() => false,
      _applyDeltaRecord:(record) => { applied = record.resume.stagedAutoAnalysis; return true; },
    });
    await app.restoreDeltaSession(4, 0);
    return Object.entries(applied.stages).filter(([, stage]) => stage.completed).map(([id]) => id);
  };
  assert.deepEqual(await restore(), ['names', 'strings', 'callgraph', 'goals']);
  assert.deepEqual(await restore({ saved:'version-0' }), [], 'another app version');
  assert.deepEqual(await restore({ saved:undefined, restored:false }), [], 'the analysis itself did not come back');
  assert.deepEqual(await restore({ strings:null }), ['names', 'callgraph'], 'continue from the missing index');
  // REG-RESUME-PARTIAL: a newer partial checkpoint supersedes the older completion flag.
  for (const flags of [{ complete:false }, { truncated:true }, { __hexAutoWasm:false }]) {
    assert.deepEqual(await restore({ strings:Object.assign([], flags) }), ['names', 'callgraph'], JSON.stringify(flags));
  }
  for (const flags of [{ completeness:{ complete:false } }, { refsCapped:true }, { graphCompleteness:{ callsComplete:false } }]) {
    assert.deepEqual(await restore({ program:{ __hexAutoWasm:true, ...flags } }), ['names', 'strings'], JSON.stringify(flags));
  }
});

test('REG-RELOAD-CLASSES: class information is "being read again" until it is there, has failed or was stopped', () => {
  const app = Object.assign(Object.create(App.prototype), { staged:{ status:'done' } });
  app.getAutoAnalysisState = () => ({ staged:app.staged });
  assert.equal(app.classInfoPending(), false);
  app.autoReport = { fromStorage:true, report:{} };
  assert.equal(app.classInfoPending(), true);
  app.staged = { status:'done', overviewFailed:true };
  assert.equal(app.classInfoPending(), false);
  app.staged = { status:'aborted' };
  assert.equal(app.classInfoPending(), false);
  app.staged = { status:'done' };
  app.autoReport.report.wasmAnalysis = {};
  assert.equal(app.classInfoPending(), false);
});

function reloadedPage({ path = '/explorer/classes?q=Layer', noteChange = {}, opened = {}, restored = true, chosenPath = null, hasNote = true } = {}) {
  const values = new Map();
  const storage = { getItem:(key) => values.get(key) ?? null, setItem:(key, value) => values.set(key, value), removeItem:(key) => values.delete(key) };
  const file = { name:'game', size:46402912 };
  const state = { fileInfo:null, fileLoading:false, sliceIndex:0 };
  const app = {
    backend:{ gen:1, binaryId:BINARY, file }, store:{ get:(key) => state[key], state },
    analysisResume:{ analysisIdentity:'version-1' }, analysisResumeReady:Promise.resolve(true), startupRestoreReady:Promise.resolve(restored),
  };
  state.fileInfo = { name:'game' };
  const note = { ...captureScreenNote(app, path, { kind:'class', name:'LayerView', type:'objc' }), ...noteChange };
  if (hasNote) storage.setItem('hex-screen-v1', JSON.stringify(note));
  // The page is loaded again: no file, but the address bar and history survive.
  state.fileInfo = null;
  const calls = [];
  const router = {
    current:{ fullPath:path }, locationPath:() => path,
    navigate(target) { calls.push(['navigate', target]); router.current = { fullPath:target }; return true; },
    _render(target, options) { calls.push(['render', target, options.restoredState]); return true; },
    resetFileHistory(target) { calls.push(['reset', target]); router.current = { fullPath:target }; },
  };
  globalThis.history = { state:{ hexUi:true, viewState:{ routeScroll:400 } } };
  const element = () => document.createElement('div');
  const noteHost = Object.assign(element(), { after(node) { this.next = node; } });
  const routeHost = element();
  const restore = createScreenRestore(app, router, {
    routeHost, noteHost, storage, text:(ja) => ja, resolvePath:(target) => target, currentSheet:() => null,
    openSheet:(sheet) => calls.push(['sheet', sheet.name]), openPicker:() => calls.push(['picker']), onSettled() {},
    didNavigate:() => chosenPath != null,
  });
  restore.begin();
  const open = async () => {
    state.fileInfo = { name:'game' };
    Object.assign(app.backend, { gen:2, binaryId:BINARY, file }, opened);
    if (opened.sliceIndex != null) state.sliceIndex = opened.sliceIndex;
    const held = restore.fileOpened({});
    const during = routeHost.textContent;
    if (chosenPath) router.navigate(chosenPath);
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { held, during };
  };
  return { app, router, restore, calls, storage, state, banner:() => noteHost.next, open };
}

test('REG-RELOAD-SCREEN: the same file gets its screen, view and open class back without passing through /code', async () => {
  const page = reloadedPage();
  const { held, during } = await page.open();
  assert.equal(held, true);
  assert.match(during, /前回の画面を戻しています/);
  assert.deepEqual(page.calls, [['render', '/explorer/classes?q=Layer', { routeScroll:400 }], ['sheet', 'LayerView']]);
});

test('REG-RELOAD-SCREEN: another file, slice or content never gets the saved screen', async () => {
  const renamed = reloadedPage({ opened:{ file:{ name:'other', size:46402912 } } });
  assert.equal((await renamed.open()).held, true, 'another name is routed to fresh Code immediately');
  assert.deepEqual(renamed.calls, [['reset', '/code']]);
  for (const opened of [{ binaryId:OTHER }, { binaryId:null }, { sliceIndex:1 }]) {
    const page = reloadedPage({ opened });
    await page.open();
    assert.deepEqual(page.calls, [['reset', '/code']], JSON.stringify(opened));
  }
  const updated = reloadedPage({ noteChange:{ version:'version-0' } });
  await updated.open();
  assert.deepEqual(updated.calls[0], ['render', '/explorer/classes?q=Layer', null], 'the screen, not view details of another version');
});

test('REG-RELOAD-SCREEN: a different identity clears inherited history without undoing explicit navigation', async () => {
  const page = reloadedPage({ opened:{ binaryId:OTHER }, chosenPath:'/code/200' });
  await page.open();
  assert.deepEqual(page.calls, [['navigate', '/code/200'], ['reset', '/code/200']]);
});

test('REG-RESUME-HISTORY-SKIP (#10314): history wins only for a committed route on Skip', async () => {
  for (const committed of [true, false]) {
    const page = reloadedPage({ restored:false });
    page.app.startupRestoreSkipped = true;
    page.restore.historyNavigated('/settings');
    if (committed) page.router.current = { fullPath:'/settings' };
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(page.calls, [['reset', committed ? '/settings' : '/code']]);
  }
  // A pop before choosing a different binary cannot authorize its view.
  const mismatch = reloadedPage({ opened:{ binaryId:OTHER } });
  mismatch.restore.historyNavigated('/settings');
  mismatch.router.current = { fullPath:'/settings' };
  await mismatch.open();
  assert.deepEqual(mismatch.calls, [['reset', '/code']]);
});

test('REG-RELOAD-SCREEN: opening the first binary without a note quarantines browser history', async () => {
  const page = reloadedPage({ hasNote:false });
  await page.open();
  assert.deepEqual(page.calls, [['reset', '/code']]);
});

test('REG-RELOAD-SCREEN: when the browser cannot reopen the file it says which one to choose, and then restores', async () => {
  const page = reloadedPage({ restored:false });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(page.banner().hidden, false);
  assert.match(page.banner().textContent, /「game」をもう一度選んでください/);
  page.banner().querySelector('button').click();
  assert.deepEqual(page.calls.at(-1), ['picker']);
  // A second reload before the file is chosen must still know the screen.
  page.restore.save();
  assert.equal(readScreenNote(page.storage).path, '/explorer/classes?q=Layer');
  await page.open();
  assert.equal(page.banner().hidden, true);
  assert.deepEqual(page.calls.slice(-2), [['render', '/explorer/classes?q=Layer', { routeScroll:400 }], ['sheet', 'LayerView']]);
});

test('REG-BOOKMARK-NOTE-LIMIT: the instruction menu also rejects overflow without losing the editable note', async () => {
  const { instructionMenu } = await import('../js/panels-base.js');
  const { BookmarkStore } = await import('../js/cache/delta-session.js');
  const overlay = document.getElementById('overlays');
  const createElement = document.createElement;
  document.createElement = (tag) => {
    const node = createElement(tag);
    node.getBoundingClientRect = () => ({ width:180, height:240, top:0, left:0 });
    return node;
  };
  try {
    const address = 17n;
    const bookmarks = new BookmarkStore();
    bookmarks.setNote(address, { note:'unchanged' });
    const app = { bookmarks, viewer:{ rowData:() => ({ address }) }, store:{ get:() => null } };
    const choose = (label) => {
      const item = overlay.querySelector('.menu')?.querySelectorAll('button').find((b) => label.test(b.textContent));
      assert.ok(item, 'menu choice must exist');
      item.click();
    };
    instructionMenu(app, 0, 120, 120);
    choose(/^(その他|More)/);
    choose(/^(編集|Edit)/);
    choose(/^(ブックマークメモを編集|Edit bookmark note)/);
    const input = overlay.querySelector('input');
    const save = overlay.querySelector('.chip');
    const tooLong = 'a'.repeat(499) + '😀';
    input.value = tooLong;
    save.click();
    assert.equal(bookmarks.get(address)?.note, 'unchanged');
    assert.equal(overlay.querySelector('input'), input);
    assert.equal(input.value, tooLong);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.match(overlay.textContent, /501 \/ 500/);
    const fits = 'a'.repeat(498) + '😀';
    input.value = fits;
    save.click();
    assert.equal(bookmarks.get(address)?.note, fits);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(overlay.querySelector('input'), null);
  } finally { document.createElement = createElement; }
});

test('REG-RELOAD-SCREEN: a sample, a private tab and a file without an identity leave no note', () => {
  const page = reloadedPage();
  page.state.fileInfo = { name:'game' };
  assert.ok(captureScreenNote(page.app, '/results'));
  assert.equal(captureScreenNote({ ...page.app, sampleOpen:true }, '/results'), null);
  assert.equal(captureScreenNote({ ...page.app, _isEphemeralMode:() => true }, '/results'), null);
  assert.equal(captureScreenNote({ ...page.app, backend:{ gen:1, binaryId:null } }, '/results'), null);
});

test('REG-RELOAD-SLICE-CANCEL: a slice change settles the held screen even before the old task completes', async () => {
  for (const chosenPath of [null, '/results']) {
    const page = reloadedPage({ chosenPath });
    const old = Promise.withResolvers();
    page.app.analysisResumeReady = old.promise;
    let listener = null;
    page.app.store.subscribe = cb => { listener = cb; return () => { listener = null; }; };
    const calls = page.calls;
    let deferred = false;
    page.router.deferFileHistory = () => { deferred = true; };
    const reset = page.router.resetFileHistory;
    page.router.resetFileHistory = path => { deferred = false; reset(path); };
    await page.open();
    assert.equal(deferred, true);
    page.app.backend.gen++;
    page.state.sliceIndex = 1;
    listener?.(page.state, { backendGeneration:page.app.backend.gen });
    await Promise.resolve();
    assert.equal(page.restore.pending, false);
    assert.equal(deferred, false);
    assert.equal(listener, null);
    assert.deepEqual(calls.at(-1), ['reset', chosenPath || '/code']);
    page.restore.save();
    assert.equal(readScreenNote(page.storage)?.sliceIndex, 1);
    const count = calls.length;
    old.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, count, 'the late operation must not reapply the previous screen');
  }
});

test('REG-BOOKMARK-NOTE-LIMIT: keep overlong input intact and allow a corrected save', async () => {
  const { editBookmarkNote } = await import('../js/ui/product-base.js');
  const { BookmarkStore } = await import('../js/cache/delta-session.js');
  const overlay = document.getElementById('overlays');
  const bookmarks = new BookmarkStore();
  const address = 17n;
  bookmarks.setNote(address, { note:'unchanged' });
  editBookmarkNote({ bookmarks }, address, 'example');
  const input = overlay.querySelector('input');
  const save = overlay.querySelector('.chip');
  const tooLong = 'a'.repeat(499) + '😀';
  input.value = tooLong;
  save.click();
  assert.equal(bookmarks.get(address)?.note, 'unchanged');
  assert.equal(overlay.querySelector('input'), input);
  assert.equal(input.value, tooLong);
  assert.equal(input.getAttribute('aria-invalid'), 'true');
  assert.match(overlay.textContent, /501 \/ 500/);
  const fits = 'a'.repeat(498) + '😀';
  input.value = fits;
  save.click();
  assert.equal(bookmarks.get(address)?.note, fits);
  await new Promise(resolve => setTimeout(resolve, 0)); // Sheet.close disposes its parked chain next task.
  assert.equal(overlay.querySelector('input'), null);
});

// REG-BOOKMARK-NOTE-SAVE-FEEDBACK: BookmarkStore changes in-memory state and
// notifies the autosave observer; it does not return a durable save receipt.
test('REG-BOOKMARK-NOTE-SAVE-FEEDBACK: no saved toast before autosave is confirmed', async () => {
  const {editBookmarkNote}=await import('../js/ui/product-base.js');
  const {BookmarkStore}=await import('../js/cache/delta-session.js');
  const {setLang,lang}=await import('../js/i18n.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const previousLang=lang(),overlay=document.getElementById('overlays');
  const results=[];
  try {
    for(const locale of ['ja','en']) for(const ephemeral of [false,true]){
      setLang(locale);
      const addr=17n;
      // Controlled persistence adapter: the observer stages writes, and only
      // the simulated storage confirmation below changes the durable map.
      const durable=new Map([[addr,'prior']]),pendingWrites=[];
      let observerCalls=0;
      const bookmarks=new BookmarkStore();
      bookmarks.setNote(addr,{note:durable.get(addr)});
      bookmarks.onChange=event=>{
        observerCalls++;
        if(!ephemeral)pendingWrites.push({addr:event.addr,note:event.item?.note});
      };
      editBookmarkNote({bookmarks,_isEphemeralMode:()=>ephemeral},addr,'example');
      const input=overlay.querySelector('input'),save=overlay.querySelector('.chip');
      input.value='edited';
      save.click();
      assert.equal(bookmarks.get(addr).note,'edited');
      assert.equal(observerCalls,1);
      assert.equal(durable.get(addr),'prior','storage has not confirmed the staged write');
      assert.deepEqual(pendingWrites,ephemeral?[]:[{addr,note:'edited'}]);
      const toast=overlay.querySelector('.toast').textContent;
      results.push({locale,ephemeral,toast});
      // Simulate a successful persistence receipt after the UI feedback.
      // Ephemeral mode must have no staged write and must still retain prior data.
      for(const write of pendingWrites)durable.set(write.addr,write.note);
      assert.equal(durable.get(addr),ephemeral?'prior':'edited');
      await new Promise(resolve=>setTimeout(resolve,0));
    }
    for(const {locale,ephemeral,toast} of results) {
      const expected=locale==='ja'
        ? (ephemeral?'ブックマークメモをこのタブ内だけで更新しました。端末には保存されません。':'ブックマークメモを更新しました。自動保存はまだ確認できていません。')
        : (ephemeral?'Bookmark note updated in this tab only. It will not be saved to this device.':'Bookmark note updated. Automatic save has not yet been confirmed.');
      assert.equal(toast,expected,`${locale} ephemeral=${ephemeral}`);
    }
  } finally {closeAllSheets();setLang(previousLang);}
});

test('REG-BOOKMARK-NOTE-SAVE-FEEDBACK: keep the draft on failed in-memory update and allow retry', async () => {
  const {editBookmarkNote}=await import('../js/ui/product-base.js');
  const {BookmarkStore}=await import('../js/cache/delta-session.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const overlay=document.getElementById('overlays'),addr=17n;
  const bookmarks=new BookmarkStore();
  bookmarks.setNote(addr,{note:'prior'});
  const write=bookmarks.setNote.bind(bookmarks);
  let attempts=0;
  bookmarks.setNote=(...args)=>{attempts++;return attempts===1?null:write(...args);};
  try {
    editBookmarkNote({bookmarks},addr,'example');
    const input=overlay.querySelector('input'),save=overlay.querySelector('.chip');
    input.value='edited';
    save.click();
    assert.equal(bookmarks.get(addr).note,'prior');
    assert.equal(overlay.querySelector('input'),input);
    assert.equal(input.value,'edited');
    assert.match(overlay.querySelector('.bookmark-note-warning').textContent,/更新できません|Could not update/);
    save.click();
    assert.equal(attempts,2);
    assert.equal(bookmarks.get(addr).note,'edited');
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(overlay.querySelector('input'),null);
  } finally{closeAllSheets();}
});

test('REG-BOOKMARK-NOTE-SAVE-FEEDBACK: rejected new note does not evict an existing bookmark at capacity', async () => {
  const {editBookmarkNote}=await import('../js/ui/product-base.js');
  const {BookmarkStore}=await import('../js/cache/delta-session.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const overlay=document.getElementById('overlays'),addr=17n,oldAddr=19n;
  const changes=[];
  const bookmarks=new BookmarkStore({maxEntries:1,onChange:event=>changes.push(event)});
  bookmarks.setNote(oldAddr,{note:'keep until a successful new note',name:'existing'});
  changes.length=0;
  const write=bookmarks.setNote.bind(bookmarks);
  let attempts=0;
  bookmarks.setNote=(...args)=>{attempts++;return attempts===1?null:write(...args);};
  try {
    editBookmarkNote({bookmarks},addr,'new');
    const input=overlay.querySelector('input'),save=overlay.querySelector('.chip');
    input.value='new note';
    save.click();
    assert.equal(bookmarks.count,1);
    assert.equal(bookmarks.get(oldAddr)?.note,'keep until a successful new note');
    assert.equal(bookmarks.has(addr),false);
    assert.equal(changes.length,0,'no autosave observer on rejected write');
    assert.equal(overlay.querySelector('input'),input);
    assert.equal(input.value,'new note');
    save.click();
    assert.equal(attempts,2);
    assert.equal(bookmarks.get(addr)?.note,'new note');
    assert.equal(bookmarks.get(addr)?.name,'new');
    assert.equal(bookmarks.count,1);
    assert.equal(bookmarks.has(oldAddr),false,'successful add retains the existing capacity policy');
    assert.equal(changes.length,1,'new note publishes a single completed update');
    assert.equal(changes[0].item.note,'new note');
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(overlay.querySelector('input'),null);
  } finally{closeAllSheets();}
});

test('REG-BOOKMARK-MULTILINE: unchanged ordinary bookmark edits preserve imported line separators', async()=>{
  const {editBookmarkNote}=await import('../js/ui/product-base.js');
  const {BookmarkStore}=await import('../js/cache/delta-session.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const overlay=document.getElementById('overlays');
  try {
    for(const note of ['alpha\nbeta','alpha\r\nbeta','alpha\rbeta']){
      const bookmarks=new BookmarkStore();
      bookmarks.setNote(17n,{note});
      editBookmarkNote({bookmarks},17n,'Sample');
      const field=overlay.querySelector('textarea');
      assert.ok(field,'multiline memo must have an editable multiline surface');
      overlay.querySelector('.chip').click();
      assert.equal(bookmarks.get(17n).note,note);
      await new Promise(r=>setTimeout(r,0));
    }
  } finally { closeAllSheets(); }
});

test('REG-BOOKMARK-KEYBOARD: single-line Enter saves; multiline Enter allows a newline unless modified', async()=>{
  const {editBookmarkNote}=await import('../js/ui/product-base.js');
  const {BookmarkStore}=await import('../js/cache/delta-session.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const overlay=document.getElementById('overlays');
  const enter=(field,extra={})=>{
    const event={type:'keydown',key:'Enter',defaultPrevented:false,
      preventDefault(){this.defaultPrevented=true;},...extra};
    field.dispatchEvent(event);
    return event.defaultPrevented;
  };
  try {
    for(const [original,multiline,modifier] of [['plain',false,{}],['alpha\nbeta',true,{ctrlKey:true}],['alpha\nbeta',true,{metaKey:true}]]){
      const bookmarks=new BookmarkStore();
      bookmarks.setNote(17n,{note:original});
      editBookmarkNote({bookmarks},17n,'Sample');
      const field=overlay.querySelector(multiline?'textarea':'input');
      assert.ok(field);
      field.value=multiline?'new\nline':'new line';
      for(const composition of [{isComposing:true},{keyCode:229}]){
        assert.equal(enter(field,{...modifier,...composition}),false,'IME Enter is never a save');
        assert.equal(bookmarks.get(17n).note,original);
      }
      if(multiline){
        assert.equal(enter(field),false,'allow browser default newline');
        assert.equal(bookmarks.get(17n).note,original,'plain Enter does not save multiline draft');
      }
      assert.equal(enter(field,modifier),true);
      assert.equal(bookmarks.get(17n).note,field.value);
      await new Promise(r=>setTimeout(r,0));
    }
  } finally { closeAllSheets(); }
});

test('REG-BOOKMARK-RESTORING: pending project restore must not accept a new ordinary bookmark note', async()=>{
  const {editBookmarkNote}=await import('../js/ui/product-base.js');
  const {BookmarkStore}=await import('../js/cache/delta-session.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const overlay=document.getElementById('overlays'),bookmarks=new BookmarkStore();
  let ready=false;
  const app={bookmarks,canEditBookmarks:()=>ready};
  try {
    editBookmarkNote(app,17n,'Sample');
    assert.equal(overlay.querySelector('input'),null);
    assert.equal(bookmarks.count,0);
    ready=true;editBookmarkNote(app,17n,'Sample');
    assert.ok(overlay.querySelector('input'));
    ready=false;overlay.querySelector('input').value='draft';
    overlay.querySelector('.chip').click();
    assert.equal(bookmarks.count,0);
    assert.equal(overlay.querySelector('input').value,'draft');
  } finally {closeAllSheets();}
});

// REG-BOOKMARK-EDIT-WITNESS: an editor opened while a portable project
// is still being read must not overwrite the imported bookmark after apply.
for(const mode of ['unchanged stale draft','edited stale draft','open after import'])test('REG-BOOKMARK-EDIT-WITNESS: '+mode,async()=>{
  const [{editBookmarkNote},{ProductWorkspace},{NoteStore},{BookmarkStore},{NavigationHistory},{createHexProject,serializeHexProject},{closeAllSheets}]=await Promise.all([
    import('../js/ui/product-base.js'),import('../js/workspace.js'),import('../js/names.js'),
    import('../js/cache/delta-session.js'),import('../js/navigation.js'),import('../js/project/index.js'),import('../js/ui.js')]);
  const rows=new Map(),storage={get length(){return rows.size},key:i=>[...rows.keys()][i]??null,getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k)};
  const fileInfo={name:'ordinary bookmark sample.txt',size:1},state={fileInfo,sliceIndex:-1,fileLoading:false};
  const changes=[],bookmarks=new BookmarkStore({onChange:event=>changes.push(event)});
  const app={bookmarks,notes:new NoteStore('ordinary bookmark sample',[],{storage,enableSync:false}),patches:{list:()=>[],clear(){}},
    navigation:new NavigationHistory(),prefs:{},store:{get:k=>state[k],set:v=>Object.assign(state,v)},
    backend:{binaryId:BINARY,gen:1},canEditBookmarks:App.prototype.canEditBookmarks,_isDeltaReady:()=>true,
    clearUndoHistory(){},updateChrome(){},scheduleDeltaSave(){}};
  const ws=app.workspace=new ProductWorkspace(app,{storage});
  const overlay=document.getElementById('overlays');
  try{
    await ws.bind();assert.equal(app.notes.save({replace:true}),true);
    bookmarks.setNote(17n,{name:'Sample bookmark',note:'old confirmed note'});
    const raw=serializeHexProject(createHexProject({binaryHash:BINARY,binaryMetadata:ws.identity.metadata,
      bookmarks:[{addr:'17',name:'Sample bookmark',note:'imported confirmed note'}]}));
    const blob=new Blob([raw]),read=blob.arrayBuffer.bind(blob);let release,entered;
    const started=new Promise(r=>{entered=r;});
    blob.arrayBuffer=()=>new Promise(r=>{release=async()=>r(await read());entered();});
    const pending=App.prototype.importProjectFile.call(app,blob);await started;
    assert.equal(app.canEditBookmarks(),true,'input read is not the restore commit');
    const draft=mode==='edited stale draft'?'new user draft':'old confirmed note';
    if(mode!=='open after import'){
      editBookmarkNote(app,17n,'Sample bookmark');assert.ok(overlay.querySelector('input'));
      overlay.querySelector('input').value=draft;
    }
    await release();const project=await pending;
    assert.equal(await ws.confirmImportedProjectSave(project),true);
    assert.equal(bookmarks.get(17n).note,'imported confirmed note');
    assert.equal(app.canEditBookmarks(),true);
    if(mode==='open after import')editBookmarkNote(app,17n,'Sample bookmark');
    changes.length=0;
    const field=overlay.querySelector('input');assert.ok(field);
    assert.equal(field.value,mode==='open after import'?'imported confirmed note':draft);
    overlay.querySelector('.chip').click();
    assert.equal(bookmarks.get(17n).note,'imported confirmed note','stale editor must not change imported text');
    if(mode!=='open after import'){
      assert.equal(changes.length,0,'rejected stale note cannot publish an autosave observer event');
      assert.equal(field.value,draft,'keep unsaved input intact');
      assert.match(overlay.querySelector('.bookmark-note-warning').textContent,/The bookmark changed|ブックマークが変更されました/);
    }else{assert.equal(changes.length,1);}
    assert.equal(ws.autosave({immediate:true}),true);
    bookmarks.clear({silent:true});await ws.bind();
    assert.equal(bookmarks.get(17n).note,'imported confirmed note','independent workspace rebind preserves confirmed import');
  }finally{closeAllSheets();app.notes.dispose();}
});

test('REG-BOOKMARK-EDIT-WITNESS: compare only this bookmark and reject unseen membership changes',async()=>{
  const {editBookmarkNote}=await import('../js/ui/product-base.js');
  const {BookmarkStore}=await import('../js/cache/delta-session.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const overlay=document.getElementById('overlays'),bookmarks=new BookmarkStore();
  const app={bookmarks,canEditBookmarks:()=>true};
  try{
    bookmarks.setNote(17n,{note:'original',name:'Sample bookmark'});
    editBookmarkNote(app,17n,'Sample bookmark');
    bookmarks.setNote(19n,{note:'unrelated',name:'Another bookmark'});
    overlay.querySelector('input').value='corrected';
    overlay.querySelector('.chip').click();
    assert.equal(bookmarks.get(17n).note,'corrected','unrelated bookmark edit cannot block this draft');
    assert.equal(bookmarks.get(19n).note,'unrelated');
    await new Promise(r=>setTimeout(r,0));closeAllSheets();
    editBookmarkNote(app,23n,'Missing bookmark');
    overlay.querySelector('input').value='new draft';
    bookmarks.setNote(23n,{name:'Peer-created bookmark',note:'confirmed peer'});
    overlay.querySelector('.chip').click();
    assert.equal(bookmarks.get(23n).note,'confirmed peer');
    assert.equal(overlay.querySelector('input').value,'new draft');
    assert.match(overlay.querySelector('.bookmark-note-warning').textContent,/The bookmark changed|ブックマークが変更されました/);
  }finally{closeAllSheets();}
});

// The alternate ordinary bookmark note sheet must enforce the same
// per-entry witness as the primary editor; surrounding UI is not exercised.
for(const mode of ['replacement','deletion','unrelated','missing-created','store-swapped','unchanged multiline'])test('REG-BOOKMARK-ALTERNATE-WITNESS: '+mode,async()=>{
  const [{editInstructionBookmarkNote},{BookmarkStore},{closeAllSheets}]=await Promise.all([
    import('../js/panels-base.js'),import('../js/cache/delta-session.js'),import('../js/ui.js')]);
  const changes=[],bookmarks=new BookmarkStore({onChange:e=>changes.push(e)}),app={bookmarks,canEditBookmarks:()=>true};
  const overlay=document.getElementById('overlays'),addr=17n,original='alpha\r\nbeta';
  if(mode!=='missing-created')bookmarks.setNote(addr,{name:'Sample bookmark',note:original});
  try{
    editInstructionBookmarkNote(app,addr);
    const field=overlay.querySelector(mode==='missing-created'?'input':'textarea');assert.ok(field);
    const draft=mode==='unchanged multiline'?field.value:'ordinary user draft';field.value=draft;
    let focused=0;field.focus=()=>focused++;
    if(mode==='replacement')bookmarks.restore([{addr:'17',name:'Imported bookmark',note:'imported confirmed memo'}]);
    if(mode==='deletion')bookmarks.restore([]);
    if(mode==='unrelated')bookmarks.setNote(19n,{name:'Other bookmark',note:'unrelated edit'});
    if(mode==='missing-created')bookmarks.setNote(addr,{name:'Peer-created bookmark',note:'confirmed peer memo'});
    if(mode==='store-swapped'){
      const next=new BookmarkStore({onChange:e=>changes.push(e)});next.restore(bookmarks.list());app.bookmarks=next;
    }
    const expected=app.bookmarks.get(addr)?.note??null;changes.length=0;
    overlay.querySelector('.chip').click();
    if(mode==='unrelated'||mode==='unchanged multiline'){
      assert.equal(app.bookmarks.get(addr).note,mode==='unrelated'?draft:original);
      assert.equal(changes.length,1);if(mode==='unrelated')assert.equal(bookmarks.get(19n).note,'unrelated edit');
    }else{
      assert.equal(app.bookmarks.get(addr)?.note??null,expected,'stale editor must not overwrite or resurrect the current bookmark');
      assert.equal(changes.length,0,'blocked draft must not publish a mutation');assert.equal(field.value,draft);
      assert.ok(focused>0,'the preserved draft remains focused');assert.equal(overlay.querySelector(mode==='missing-created'?'input':'textarea'),field);
      assert.match(overlay.querySelector('.bookmark-note-warning').textContent,/The bookmark changed|ブックマークが変更されました/);
    }
  }finally{closeAllSheets();}
});

// REG-BOOKMARK-ALTERNATE-ACTION: a result's ordinary user bookmark button
// must not mutate during restore, nor toggle opposite an old displayed state.
test('REG-BOOKMARK-ALTERNATE-ACTION actual Save button waits for restore and refreshes stale membership',async()=>{
  const [{saveButton},{ProductWorkspace},{NoteStore},{BookmarkStore},{NavigationHistory}]=await Promise.all([
    import('../js/ui/result-view.js'),import('../js/workspace.js'),import('../js/names.js'),import('../js/cache/delta-session.js'),import('../js/navigation.js')]);
  const rows=new Map(),storage={getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v)};
  const fileInfo={name:'ordinary bookmark sample.txt',size:1},state={fileInfo,sliceIndex:-1,fileLoading:false};
  const changes=[],bookmarks=new BookmarkStore({onChange:event=>changes.push(event)});
  const app={bookmarks,notes:new NoteStore('ordinary bookmark sample',[],{memoryOnly:true}),patches:{list:()=>[],clear(){}},
    navigation:new NavigationHistory(),prefs:{},store:{get:k=>state[k],set:v=>Object.assign(state,v)},
    backend:{binaryId:BINARY,gen:1},canEditBookmarks:App.prototype.canEditBookmarks,_isDeltaReady:()=>true};
  const ws=app.workspace=new ProductWorkspace(app,{storage});
  try{
    await ws.bind();bookmarks.setNote(17n,{name:'Sample bookmark',note:'confirmed ordinary bookmark'});
    assert.equal(ws.autosave({immediate:true}),true);bookmarks.clear({silent:true});changes.length=0;
    const control=saveButton(app,17n,'Sample bookmark');assert.equal(control.getAttribute('aria-pressed'),'false');
    const originalLoad=ws._loadLocal.bind(ws);let release,entered;
    const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
    ws._loadLocal=async(...args)=>{entered();await gate;return originalLoad(...args);};
    const restoring=ws.bind();await started;
    assert.equal(app.canEditBookmarks(),false);control.click();
    assert.equal(bookmarks.count,0,'pending restore must not accept user toggle');assert.equal(changes.length,0);
    assert.match(document.getElementById('overlays').querySelector('.toast').textContent,/Bookmarks are still being restored|ブックマークの復元中/);
    assert.equal(control.getAttribute('aria-pressed'),'false');release();await restoring;
    assert.equal(app.canEditBookmarks(),true);assert.equal(bookmarks.get(17n).note,'confirmed ordinary bookmark');
    changes.length=0;control.click();
    assert.equal(bookmarks.get(17n).note,'confirmed ordinary bookmark','stale Save label must not remove restored bookmark');
    assert.equal(changes.length,0);assert.equal(control.getAttribute('aria-pressed'),'true');
    assert.match(document.getElementById('overlays').querySelector('.toast').textContent,/The bookmark changed|ブックマークが変更されました/);
    control.click();assert.equal(bookmarks.count,0);assert.equal(changes.length,1);assert.equal(control.getAttribute('aria-pressed'),'false');
    control.click();assert.equal(bookmarks.count,1);assert.equal(changes.length,2);assert.equal(control.getAttribute('aria-pressed'),'true');
  }finally{app.notes.dispose();}
});

test('REG-BOOKMARK-ALTERNATE-ACTION both panel ordinary bookmark callbacks reject pending or opposite intent',async()=>{
  // Execute only the actual ordinary bookmark callback bodies, without
  // constructing any surrounding instruction/detail/result surfaces.
  const [{readFile},{guardBookmarkMutation},{BookmarkStore}]=await Promise.all([
    import('node:fs/promises'),import('../js/ui/bookmark-admission.js'),import('../js/cache/delta-session.js')]);
  const source=await readFile(new URL('../js/panels-base.js',import.meta.url),'utf8');
  for(const [marker,opening,closing] of [['const bmName =','onTap: () => {','\n        },'],
    ['const added = app.bookmarks.toggle?.(d.address, { name });','action: () => {','\n      },']]){
    const at=source.indexOf(marker);assert.ok(at>=0);
    const start=source.lastIndexOf(opening,at)+opening.length,end=source.indexOf(closing,at);assert.ok(end>start);
    const body=source.slice(start,end);
    for(const expected of [false,true]){
      const bookmarks=new BookmarkStore(),changes=[];let ready=false,closed=0,updates=0;
      if(expected)bookmarks.setNote(17n,{name:'Sample bookmark',note:'old confirmed bookmark'});
      bookmarks.onChange=e=>changes.push(e);
      const app={bookmarks,canEditBookmarks:()=>ready,updateChrome:()=>updates++};
      const run=new Function('app','d','hasBm','hasBookmark','guardBookmarkMutation','addrHex','toast','pick','sheet',body);
      const click=()=>run(app,{address:17n},expected,expected,guardBookmarkMutation,()=> 'Sample bookmark',()=>{},(_j,e)=>e,{close:()=>closed++});
      click();assert.equal(bookmarks.has(17n),expected);assert.equal(changes.length,0);assert.equal(closed+updates,0);
      ready=true;bookmarks.toggle(17n,{name:'Sample bookmark'});changes.length=0;
      click();assert.equal(bookmarks.has(17n),!expected);assert.equal(changes.length,0);assert.equal(closed+updates,0);
      bookmarks.toggle(17n,{name:'Sample bookmark'});changes.length=0;
      click();assert.equal(bookmarks.has(17n),!expected);assert.equal(changes.length,1);assert.equal(updates,1);
    }
  }
});

test('REG-ORDINARY-HISTORY-RETRY: fallback Undo and Redo retry the same rejected ordinary memo write', async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {closeAllSheets}=await import('../js/ui.js');
  try {
    for(const direction of ['undo','redo']){
      const records=new Map();
      let fail=false;
      const storage={get length(){return records.size;},key:i=>[...records.keys()][i]??null,
        getItem:k=>records.get(k)??null,setItem(k,v){if(fail&&k.includes('.delta.comments.')){fail=false;throw Object.assign(new Error('quota'),{name:'QuotaExceededError'});}records.set(k,String(v));},removeItem:k=>records.delete(k)};
      const id='ordinary-history-retry-'+direction, notes=new NoteStore(id,[],{storage,enableSync:false});
      const before=direction==='undo'?'After':'Before', target=direction==='undo'?'Before':'After';
      notes.setComment(7n,before);
      const entry={type:'comment',addr:7n,before:'Before',after:'After',_seq:1};
      const info={name:'sample'},app=Object.assign(Object.create(App.prototype),{notes,_undoStack:direction==='undo'?[entry]:[],_redoStack:direction==='redo'?[entry]:[],_undoLimit:20,_editHistorySeq:1,_notifyUndoStateChanged(){},updateChrome(){},viewer:{invalidate(){}},backend:{gen:1},store:{get:k=>k==='fileInfo'?info:-1}});
      const durable=()=>{const fresh=new NoteStore(id,[],{storage,enableSync:false});const value=fresh.comment(7n);fresh.dispose();return value;};
      try {
        fail=true;
        const action=()=>direction==='undo'?app.undoEdit():app.redoEdit();
        assert.equal(await action(),false);
        assert.equal(durable(),before);
        assert.equal(await action(),true);
        assert.equal(durable(),target);
        assert.equal(notes.dirty,false);
      } finally {notes.dispose();}
    }
  } finally {closeAllSheets();}
});
