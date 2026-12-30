import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ProductWorkspace, snapshotWorkspace, applyWorkspaceProject } from '../js/workspace.js';
import { Backend } from '../js/backend.js';
import { EXPORT_FORMATS, createExportInteropController, validateInteropJson } from '../js/ui/export-interop.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { COMMANDS, classifyOmnibox } from '../js/ai/interaction/omnibox.js';

function makeMockApp(overrides = {}) {
  const storeMap = new Map(Object.entries({
    fileInfo: { name: 'sample.bin', size: 1024, format: 'elf', sha256: 'deadbeef' },
    file: { name: 'sample.bin', size: 1024 },
    sliceIndex: 0,
    architecture: 'arm64',
    theme: 'dark',
    hexJoined: true,
    currentAddress: 0x401000n,
  }));
  const prefs = { lang: 'en', explain: true, textSize: 'l', theme: 'dark', hexJoined: true, noteStyle: 'pseudo' };
  const notes = {
    id: 'test-notes',
    names: new Map([[0x401000n, 'entry_fn']]),
    comments: new Map(),
    types: new Map([['0x401000', 'int entry_fn(void)']]),
    vars: new Map(),
    structs: [],
    replaceAll(data) {
      this.names = new Map(data.names || []);
      this.comments = new Map(data.comments || []);
      this.types = new Map(data.types || []);
      this.vars = new Map(data.vars || []);
      this.structs = Array.isArray(data.structs) ? data.structs : [];
    },
    nameEntries() { return [...this.names.entries()]; },
    save() { return true; },
  };
  return {
    prefs,
    notes,
    bookmarks: { clear() {}, list() { return []; }, size: 0 },
    patches: { clear() {}, replaceAll() {}, list() { return []; } },
    backend: { binaryId: 'bin-1', contentHash: 'bin-1', gen: 1 },
    store: {
      get: (k) => storeMap.get(k),
      set: (obj) => { for (const [k, v] of Object.entries(obj)) storeMap.set(k, v); },
    },
    setLanguage(l) { prefs.lang = l; },
    setExplain(v) { prefs.explain = v; },
    setTextSize(s) { prefs.textSize = s; },
    setTheme(t) { prefs.theme = t; storeMap.set('theme', t); },
    setHexJoined(h) { prefs.hexJoined = h; storeMap.set('hexJoined', h); },
    setNoteStyle(ns) { prefs.noteStyle = ns; },
    ...overrides,
  };
}

test('workspace .hexproj analysisSettings round-trips theme, hexJoined, noteStyle', () => {
  const app = makeMockApp();
  const project = snapshotWorkspace(app, { hash: 'bin-1', metadata: { name: 'sample.bin', size: 1024, sliceIndex: 0, architecture: 'arm64' } });
  assert.equal(project.analysis.settings.theme, 'dark');
  assert.equal(project.analysis.settings.hexJoined, true);
  assert.equal(project.analysis.settings.noteStyle, 'pseudo');

  const targetApp = makeMockApp();
  targetApp.prefs.theme = 'light';
  targetApp.prefs.hexJoined = false;
  targetApp.prefs.noteStyle = 'ja';
  applyWorkspaceProject(targetApp, project);

  assert.equal(targetApp.prefs.theme, 'dark');
  assert.equal(targetApp.prefs.hexJoined, true);
  assert.equal(targetApp.prefs.noteStyle, 'pseudo');
});

test('ProductWorkspace reports IDB restore errors and catches flush() QuotaExceededError', async () => {
  const app = makeMockApp();
  const restoreErrors = [];
  const saveErrors = [];
  const quotaErr = Object.assign(new Error('quota'), { name: 'QuotaExceededError', code: 'QUOTA_EXCEEDED' });
  const idbErr = Object.assign(new Error('corrupt'), { name: 'NotesIdbError', code: 'IDB_ERROR' });

  const ws = new ProductWorkspace(app, {
    storage: null,
    idb: {
      loadProject: async () => { throw idbErr; },
      saveProject: async () => true,
      flush: async () => { throw quotaErr; },
    },
    onRestoreError: (e) => restoreErrors.push(e),
    onAutosaveError: (e) => saveErrors.push(e),
  });

  await ws.bind();
  assert.equal(restoreErrors.length, 1);
  assert.equal(restoreErrors[0], idbErr);

  const flushed = await ws.flushAutosave();
  assert.equal(flushed, false);
  assert.equal(saveErrors.length, 1);
  assert.equal(saveErrors[0], quotaErr);
});

test('Backend disposes failed legacy worker on fatal message so next _worker() recreates it', (t) => {
  const backend = new Backend();
  let terminated = false;
  // REG-PORT-OWNER: a caller-supplied worker is only detached.
  const previous = globalThis.Worker;
  t.after(() => {
    backend.dispose();
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  });
  globalThis.Worker = class {
    terminate() { terminated = true; }
    postMessage() {}
  };
  const fakeWorker = backend._worker('legacy');
  let fatalMsg = null;
  backend.onFatal = (msg) => { fatalMsg = msg; };

  backend._onMessage({ t: 'fatal', error: 'capstone.wasm failed 500' }, 'legacy');
  assert.equal(terminated, true);
  assert.equal(backend.legacyWorker, null);
  assert.notEqual(backend._worker('legacy'), fakeWorker);
  assert.match(fatalMsg, /capstone\.wasm failed 500/);
});

test('V6Workbench._buildInteropState includes all analyzed functions and metadata, and Frida tab works', () => {
  const app = makeMockApp({
    symbols: {
      funcs: [
        { addr: 0x401000n, name: 'entry_fn' },
        { addr: 0x401100n, name: 'helper_fn' },
      ],
      nameAt: (a) => (a === 0x401000n ? 'entry_fn' : a === 0x401100n ? 'helper_fn' : null),
    },
  });
  const wb = new V6Workbench(app);
  const state = wb._buildInteropState();
  assert.equal(state.functions.length, 2);
  assert.equal(state.functions[0].va, '0x401000');
  assert.equal(state.functions[1].va, '0x401100');
  assert.equal(state.functions[1].name, 'helper_fn');
  assert.equal(state.binaryName, 'sample.bin');
  assert.equal(state.binarySha256, 'deadbeef');

  assert.ok(EXPORT_FORMATS.includes('frida-script'));
  const ctrl = createExportInteropController({ model: state });
  ctrl.setFormat('frida-script');
  const snap = ctrl.getState();
  assert.match(snap.previewText, /Interceptor\.attach/);
  assert.match(snap.previewText, /sample\.bin/);
});

test('Omnibox COMMANDS and product-base.js expose interop, type, and immediate non-ARM64 Pseudo-C check', () => {
  assert.ok(COMMANDS.some((c) => c.id === 'interop'));
  assert.ok(COMMANDS.some((c) => c.id === 'type'));
  assert.equal(classifyOmnibox('>interop').command, 'interop');
  assert.equal(classifyOmnibox('>Edit Type').command, 'type');

  const pbSrc = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(pbSrc, /currentArch !== 'arm64' && currentArch !== 'aarch64'/);
  assert.match(pbSrc, /openExportInteropModal/);
  assert.match(pbSrc, /openTypeEditPopover/);
});

test('V6Workbench._buildInteropState handles BigUint64Array symbols.funcs and sets selectedFunction', () => {
  const app = makeMockApp({
    symbols: {
      funcs: new BigUint64Array([0x100000440n, 0x100000500n]),
      nameAt: (a) => (a === 0x100000440n ? '_main' : a === 0x100000500n ? '_helper' : null),
    },
  });
  app.store.set({ currentAddress: 0x100000500n });
  const wb = new V6Workbench(app);
  const state = wb._buildInteropState();
  assert.equal(state.analysisFunctions.length, 2);
  assert.equal(state.functions.length, 3);
  assert.ok(state.analysisFunctions.some((f) => f.address === '0x100000440' && f.name === '_main'));
  assert.ok(state.analysisFunctions.some((f) => f.address === '0x100000500' && f.name === '_helper'));
  assert.equal(state.selectedFunction?.va, '0x100000500');
  assert.equal(state.selectedFunction?.name, '_helper');
});


test('#9993: canonical interop VAs preserve exact identity and obey JSON budget', () => {
  const payload = {schema:'hex-ida-interop/v1',functions:[{va:'0x20000000000001',name:'entry'}],globals:[{va:'0x0'}],structs:[]};
  const wire = JSON.stringify(payload);
  const bytes = Buffer.byteLength(wire,'utf8');
  assert.equal(validateInteropJson(payload,{maxBytes:bytes}).valid,true);
  assert.equal(validateInteropJson(payload,{maxBytes:bytes}).data.functions[0].va,'0x20000000000001');
  assert.equal(validateInteropJson(wire).valid,true);
  assert.equal(validateInteropJson(payload,{maxBytes:bytes-1}).valid,false);
  const raw = validateInteropJson({...payload,functions:[{va:0x20000000000001n,name:'entry'}]});
  assert.equal(raw.valid,false);
  assert.match(raw.errors[0],/Unserializable payload/);
  assert.equal(validateInteropJson({...payload,functions:[{va:-1n,name:'entry'}]}).valid,false);
  assert.equal(validateInteropJson({...payload,functions:[{va:2**53,name:'entry'}]}).valid,false);
  assert.equal(validateInteropJson({...payload,structs:[{name:'T',members:[{name:'a',type:'int',offset:1n}]}]}).valid,false);
});

test('diagnostic list distinguishes unreported from cleared and preserves independent originals', async () => {
  const { diagnosticGroups } = await import('../js/ui/app-diagnostics.js');
  const state = new Map();
  const app = { store: { get: key => state.get(key) } };
  const read = host => Object.fromEntries(diagnosticGroups(app, host).map(g => [g.key, g]));
  let groups = read();
  assert.deepEqual(Object.values(groups).map(g => g.count), [null, null, null, null, null]);
  state.set('fileInfo', {warnings: []});
  state.set('saveError', null);
  groups = read();
  assert.deepEqual(Object.values(groups).map(g => g.count), [0, 0, null, null, null]);
  state.set('fileInfo', {warnings: ['<b>not markup</b>', 'second', 'second'], slices: [
    { warnings:['second', 'slice warning'], info:{diagnostics:['slice warning','slice detail'],truncated:true},error:'slice error' },
    { warnings:['wrong slice'] },
  ]});
  state.set('sliceIndex',0);
  state.set('engineDegraded',true);
  state.set('saveError', 'Could not save');
  state.set('restoreError', 'Could not restore');
  state.set('restoreErrorOriginal', 'original restore error');
  Object.assign(app, {_lastSaveErrorMessage:'Could not save', _lastSaveError: new Error('quota details')});
  const row = { closest: () => null, querySelector: selector => ({textContent: {
    '.ui-state-title':'Render failed', '.ui-state-text':'View unavailable', '.ui-state-code':'VIEW_LIMIT',
  }[selector]}) };
  groups = read({isConnected:true, hidden:false, querySelectorAll:() => [row, {closest:()=>({})}]});
  assert.deepEqual(Object.values(groups).map(g => g.count), [6,1,1,1,1]);
  assert.ok(groups.file.row(0).message);
  assert.equal(groups.file.row(1).original, '<b>not markup</b>');
  assert.deepEqual([2,3,4,5].map(i=>groups.file.row(i).original), ['second','slice warning','slice detail','slice error']);
  assert.equal(groups.save.row(0).original, 'quota details');
  assert.deepEqual(groups.restore.row(0), {message:'Could not restore', original:'original restore error'});
  assert.deepEqual(groups.view.row(0), {message:'Render failed\nView unavailable', original:'VIEW_LIMIT'});
  state.set('fileLoading', true);
  state.set('saveError', 'New error');
  groups = read({isConnected:true,hidden:true});
  assert.equal(groups.file.count, null);
  assert.equal(groups.view.count, null);
  assert.equal(groups.save.row(0).original, undefined);
});
