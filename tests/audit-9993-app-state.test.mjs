// PR #9993: replay the App UI contracts from batches 4, 5, 7 and 8.
// The worker, DOM and disk are synthetic; all decision logic is App's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { App } from '../js/app.js';
import { lang, setLang } from '../js/i18n.js';
import { SymbolIndex } from '../js/symbols.js';

function fixture() {
  const regions = ['one', 'two'].map((id, index) => ({
    id, exec: true, size: 64n, vmAddr: BigInt(64 * index), fileOffset: BigInt(64 * index),
  }));
  const log = [];
  const state = { regions, fileInfo: {}, symbolsReady: true };
  const app = Object.assign(Object.create(App.prototype), {
    store: { get: key => state[key], set: patch => Object.assign(state, patch) },
    backend: {
      gen: 1,
      guessFunctions(id) { log.push(['functions', id]); return { starts: [], complete: true }; },
      scanProgram(id) { log.push(['scan', id]); return null; },
    },
    programRegions: () => regions, codeRegion: () => regions[0], currentSlice: () => null,
    symbols: new SymbolIndex({ regions }),
    viewer: { setSymbols() {} }, syncSymbolsStore() {},
    persistAnalysisSession(keys) { log.push(['persist', keys]); },
    dom: { stAutoFill: { style: {} } },
    _ensureAutoAnalysisStatusDom: () => ({ dataset: {} }),
  });
  return { app, state, log };
}

function staged(names) {
  return { binaryKey: 'same', generation: 1, staged: {
    status: 'running', activeStage: 'names', stages: { names },
  } };
}

test('193 dispose drops the loading state, busy attributes and both loading classes immediately', t => {
  const { app, state } = fixture();
  const body = new Set(['is-file-loading']);
  const root = new Set(['is-file-loading', 'aria-busy']);
  const previous = globalThis.document;
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  globalThis.document = { body: { classList: { remove: name => body.delete(name) } } };
  app.dom.app = { classList: { remove: name => root.delete(name) }, removeAttribute: name => root.delete(name) };
  let busy = true;
  state.fileLoading = true;
  app.setBusy = value => { busy = value; };
  app.forgetSemantics = app._resetDeltaReadiness = () => {};
  app.dispose();
  assert.deepEqual([state.fileLoading, busy, ...root, ...body], [false, false]);
});

test('193 incomplete stages cannot masquerade as completed work', () => {
  const { app } = fixture();
  for (const status of ['idle', 'failed', 'error', 'aborted', 'unknown', 'done', 'complete', 'completed', 'skipped']) {
    const expected = ['done', 'complete', 'completed', 'skipped'].includes(status) ? 0.25 : 0;
    assert.equal(app._autoAnalysisStageView(staged({ status })).fraction, expected, status);
  }
});

test('193 a file switch while metadata is pending never republishes a stale program', async () => {
  const { app, state, log } = fixture();
  state.regions[0].section = '__swift5_types';
  app.symbols.addFunctions([4n]);
  app.symbols.functionStartsComplete = true;
  let calls = 0;
  app.ensureSwift = async () => { calls++; app.backend.gen++; app.program = null; };
  const result = await app.ensureProgram();
  assert.equal(calls, 1);
  assert.equal(result, null);
  assert.equal(app.program, null);
  assert.ok(!log.some(([event]) => event === 'persist'));
});

test('194 invalid and regressing stage samples leave the HUD finite and monotonic per generation', () => {
  const { app } = fixture();
  // REG-PROGRESS-MEASURED: an invalid sample is not 5% done and a full count is
  // not 95%. The bar shows the counted part or nothing. Names found are a result,
  // not a share of the work, so the samples go to the strings step.
  const running = (strings) => { const state = staged({ status: 'done' }); state.staged.activeStage = 'strings'; state.staged.stages.strings = { status: 'running', ...strings }; return state; };
  for (const [completed, total, part] of [[Infinity, 2, 0], [2, Infinity, 0], ['?', 2, 0], [-1, 2, 0], [3, 2, 1]]) {
    assert.equal(app._autoAnalysisStageView(running({ completed, total })).fraction, (1 + part) / 4);
  }
  assert.equal(app._autoAnalysisStageView(staged({ status: 'running', completed: 1, total: 2 })).fraction, 0);
  const model = running({ completed: 5, total: 10 });
  app._renderAutoAnalysisStatus(model);
  app._autoHudMaxFraction = Infinity;
  app._renderAutoAnalysisStatus(model);
  assert.equal(app.dom.stAutoFill.style.transform, 'scaleX(0.375)');
  model.staged.stages.strings.completed = 1;
  app._renderAutoAnalysisStatus(model);
  assert.equal(app.dom.stAutoFill.style.transform, 'scaleX(0.375)');
  model.generation++;
  app._renderAutoAnalysisStatus(model);
  assert.equal(app.dom.stAutoFill.style.transform, 'scaleX(0.275)');
});

test('194 both worker phases clamp samples monotonically and reset on a new region', async () => {
  const { app } = fixture();
  const samples = [];
  function emit(progress) {
    for (const [done, all] of [[1, 2], [0, 2], [Infinity, 5], [3, 2], [NaN, 0]]) progress({ done, all });
  }
  app.backend.guessFunctions = (_, __, progress) => { emit(progress); return { starts: [], complete: true }; };
  app.backend.scanProgram = (_, progress) => { emit(progress); return null; };
  await app.ensureProgram({ onProgress: sample => samples.push(sample) });
  assert.deepEqual(samples, ['functions', 'scan'].flatMap(phase =>
    ['one', 'two'].flatMap((region, i) =>
      [.5, .5, .5, 1, 1].map(fraction => ({ phase, region, done: i + fraction, all: 2 })))));
});

test('194 invalid file sizes show the empty-file dialog before opening a workspace', async t => {
  const { app } = fixture();
  const roles = [], opened = [];
  const old = { document: globalThis.document, requestAnimationFrame: globalThis.requestAnimationFrame };
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  let close;
  globalThis.document = {
    createElement: () => ({ append() {}, remove() {}, focus() {}, addEventListener() {},
      setAttribute(key, value) { if (key === 'role') roles.push(value); } }),
    getElementById: () => ({ append() {} }),
    addEventListener(_, key) { close = () => key({ key: 'Escape', preventDefault() {}, stopPropagation() {} }); },
    removeEventListener() {},
  };
  globalThis.requestAnimationFrame = f => f();
  app.flushDeltaSave = () => {};
  app.workspace = { autosave() { opened.push(true); } };
  for (const size of [0, -1, NaN, Infinity, 'bad']) {
    await app.openFile({ name: 'empty', size });
    close();
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(roles, Array(5).fill('alertdialog'));
});

test('195 transient settings cannot corrupt a valid preference; restoration has safe visual defaults', t => {
  const { app, state } = fixture();
  const previous = globalThis.__HEX_UI_ROOT__;
  t.after(() => { if (previous === undefined) delete globalThis.__HEX_UI_ROOT__; else globalThis.__HEX_UI_ROOT__ = previous; });
  const attrs = new Map(), classes = new Set(), effects = [];
  globalThis.__HEX_UI_ROOT__ = {
    setAttribute: (key, value) => attrs.set(key, value), removeAttribute: key => attrs.delete(key),
    classList: { toggle: (key, enabled) => enabled ? classes.add(key) : classes.delete(key) },
  };
  app.prefs = { explain: true };
  app.viewer = { measure: () => effects.push('size'), setNotes: (_, style) => effects.push(style) };
  app.saveSettings = () => effects.push('save');
  for (const value of ['system', 'light', 'dark']) { app.setTheme(value); assert.equal(state.theme, value); }
  for (const value of ['s', 'm', 'l', 'xl']) { app.setTextSize(value); assert.deepEqual([...classes], ['size-' + value]); }
  for (const value of ['ja', 'pseudo', 'both']) { app.setNoteStyle(value); assert.equal(app.prefs.noteStyle, value); }
  assert.equal(effects.filter(v => v === 'save').length, 10);
  effects.length = 0;
  for (const value of ['invalid', null, [], ['dark'], {}, false]) {
    app.setTheme(value); app.setTextSize(value); app.setNoteStyle(value);
  }
  assert.deepEqual(effects, []);
  assert.deepEqual(app.prefs, { explain: true, theme: 'dark', textSize: 'xl', noteStyle: 'both' });
  assert.equal(attrs.get('data-theme'), 'dark');
  assert.deepEqual([...classes], ['size-xl']);
  app.applyTheme('invalid'); app.applyTextSize('invalid');
  assert.equal(state.theme, 'system');
  assert.equal(attrs.has('data-theme'), false);
  assert.deepEqual([...classes], ['size-m']);
});

test('195 dispose prevents both deferred tasks from reopening UI after teardown', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app } = fixture();
  const fired = [];
  app._detailTimer = setTimeout(() => fired.push('detail'), 260);
  app._v6AutoDeferTimer = setTimeout(() => fired.push('auto'), 100);
  app.setBusy = app.forgetSemantics = app._resetDeltaReadiness = () => {};
  app.dispose();
  t.mock.timers.tick(300);
  assert.deepEqual(fired, []);
  assert.equal(app._detailTimer, 0);
  assert.equal(app._v6AutoDeferTimer, null);
});

for (const [method, property] of [
  ['functions', 'analysisResumeReady'], ['functions', 'symbolsReady'], ['functions', 'functionsBusy'],
  ['program', 'analysisResumeReady'], ['program', 'programBusy'],
]) {
  test('196 cancelling ' + method + ' during ' + property + ' detaches only that caller', async () => {
    const { app, log } = fixture();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let cancels = 0;
    gate.cancel = () => { cancels++; };
    app[property] = gate;
    if (property.endsWith('Busy')) app[property + 'Epoch'] = app.backend.gen;
    const call = options => method === 'functions' ? app.ensureFunctions(null, options) : app.ensureProgram(options);
    const controller = new AbortController();
    const reason = new Error('cancel this panel only');
    const cancelled = call({ signal: controller.signal }).then(() => 'unexpected resolution', error => error);
    const survivor = call();
    controller.abort(reason);
    const outcome = await Promise.race([cancelled, new Promise(resolve => setImmediate(() => resolve('still waiting')))]);
    assert.deepEqual(log, []);
    release('ready');
    const result = await survivor;
    await cancelled;
    assert.equal(outcome, reason);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(cancels, 0);
    assert.equal(result, property.endsWith('Busy') ? 'ready' : method === 'functions' ? app.symbols : app.program);
  });
}

test('196 stale restore cannot trigger discovery or a scan in the next file', async () => {
  for (const method of ['program', 'functions']) {
    const { app, log } = fixture();
    let release;
    app.analysisResumeReady = new Promise(resolve => { release = resolve; });
    const pending = method === 'program' ? app.ensureProgram() : app.ensureFunctions();
    app.backend.gen++;
    release();
    assert.equal(await pending, null);
    assert.deepEqual(log, []);
  }
});

test('196 optional restore failures still allow discovery and release subscriptions', async () => {
  const { app, log } = fixture();
  const controller = new AbortController();
  app.analysisResumeReady = Promise.reject(new Error('no cached data'));
  app.symbolsReady = app.analysisResumeReady;
  assert.ok(await app.ensureProgram({ signal: controller.signal }));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.deepEqual(log.filter(([kind]) => kind === 'functions').map(([, id]) => id), ['one', 'two']);
});

// js/ux.js replaces the prototype entry points after constructing App. Test
// those live routes as well, not just the implementation used before boot.
async function installedFixture() {
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const f = fixture();
  installDemandDrivenAnalysis(f.app);
  installSharedAppArtifacts(f.app);
  return f;
}

test('browser producers: one panel can leave a pending symbol wait without cancelling the other', async () => {
  const { app, log } = await installedFixture();
  let release;
  app.symbolsReady = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const reason = new Error('close panel');
  const leaving = app.ensureFunctions(null, { signal: controller.signal }).catch(error => error);
  const survivor = app.ensureFunctions();
  controller.abort(reason);
  const detached = await Promise.race([leaving, new Promise(resolve => setImmediate(() => resolve('pending')))]);
  assert.deepEqual(log, []);
  release();
  assert.equal(await survivor, app.symbols);
  await leaving;
  assert.equal(detached, reason);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.deepEqual(log, [['functions', 'one'], ['functions', 'two']]);
});

test('browser producers: a changed file or slice cancels stale work but a newly assigned id is valid', async () => {
  for (const change of ['file', 'slice', 'id']) {
    const { app, log, state } = await installedFixture();
    let release;
    app.symbolsReady = new Promise(resolve => { release = resolve; });
    const pending = app.ensureFunctions();
    if (change === 'file') app.backend.gen++;
    if (change === 'slice') state.sliceIndex = 1;
    if (change === 'id') app.backend.binaryId = 'same-file-id';
    release();
    if (change === 'id') {
      assert.equal(await pending, app.symbols);
      assert.deepEqual(log, [['functions', 'one'], ['functions', 'two']]);
    } else {
      await assert.rejects(pending, error => error.stale === true);
      assert.deepEqual(log, []);
    }
  }
});

test('browser producers: published progress is monotonic across regions; closed worker callbacks are ignored', async () => {
  const { app } = await installedFixture();
  const events = [], stale = {};
  function emit(phase, notify) {
    stale[phase]?.({ done: 0, all: 2 });
    for (const [done, all] of [[1, 2], [-1, 2], [Infinity, 1], ['3', 4], [8, 4], [NaN, -1]]) notify({ done, all });
    stale[phase] = notify;
  }
  app.backend.guessFunctions = async (id, _, notify) => {
    await Promise.resolve();
    emit('functions', notify);
    return { starts: [], complete: true };
  };
  app.backend.scanProgram = async (id, notify) => {
    await Promise.resolve();
    emit('program', notify);
    return { regionId: id };
  };
  assert.ok(await app.ensureProgram({ onProgress: event => events.push(event) }));
  assert.deepEqual(events, ['functions', 'program'].flatMap(phase =>
    ['one', 'two'].flatMap((region, i) =>
      [.5, .5, .5, .5, 1, 1].map(fraction => ({ phase, region, done: i + fraction, all: 2 })))));
});

test('browser producers: active discovery survives one reader leaving and drops late results after both leave', async () => {
  for (const both of [false, true]) {
    const { app } = await installedFixture();
    const a = new AbortController(), b = new AbortController();
    const events = [], error = new Error('panel closed');
    let cancels = 0, launches = 0, notify, release;
    app.backend.guessFunctions = (id, _, progress) => {
      launches++;
      if (id === 'two') return { starts: [], complete: true };
      notify = progress;
      const pending = new Promise(resolve => { release = resolve; });
      pending.cancel = () => { cancels++; };
      return pending;
    };
    const one = app.ensureFunctions(null, { signal: a.signal, onProgress: () => events.push(1) });
    const two = app.ensureFunctions(null, { signal: b.signal, onProgress: () => events.push(2) });
    a.abort(error);
    await assert.rejects(one, reason => reason === error);
    assert.equal(cancels, 0);
    notify({ done: 1, all: 3 });
    if (both) {
      b.abort(error);
      await assert.rejects(two, reason => reason === error);
    }
    notify({ done: 2, all: 3 });
    release({ starts: [4n], complete: true });
    if (!both) assert.equal(await two, app.symbols);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, both ? [2] : [2, 2]);
    assert.deepEqual([launches, cancels, app.symbols.functionCount], both ? [1, 1, 0] : [2, 0, 1]);
    assert.equal(getEventListeners(a.signal, 'abort').length + getEventListeners(b.signal, 'abort').length, 0);
  }
});

test('browser producers: optional symbol restore failure still allows discovery; pre-abort launches nothing', async () => {
  const { app, log } = await installedFixture();
  const a = new AbortController();
  a.abort(new Error('left before boot'));
  await assert.rejects(app.ensureFunctions(null, { signal: a.signal }), reason => reason === a.signal.reason);
  assert.deepEqual(log, []);
  app.symbolsReady = Promise.reject(new Error('optional restore failed'));
  const b = new AbortController();
  assert.equal(await app.ensureFunctions(null, { signal: b.signal }), app.symbols);
  assert.equal(getEventListeners(b.signal, 'abort').length, 0);
  assert.deepEqual(log, [['functions', 'one'], ['functions', 'two']]);
});

// REG-MACHO-DISCOVERY-BUDGET (#5558): replaying 199,941 LC seeds
// once left only 59 slots for 100 stubs. Test both producer entry points
// with one known seed and one actual addition, preserving truncation.
for (const make of [fixture, installedFixture]) {
  test(`discovery only spends the global budget on new starts (${make.name})`, async () => {
    const { app } = await make();
    app.symbols.addFunctions([4n]);
    const shares = [];
    app.backend.guessFunctions = (id, limit) => {
      shares.push([id, limit]);
      return id === 'one'
        ? { starts:new BigUint64Array([4n, 8n]), complete:false, capped:true, truncationReason:'function-start-cap-reached' }
        : { starts:new BigUint64Array([64n]), complete:true };
    };
    const symbols = await app.ensureFunctions();
    assert.deepEqual(shares, [['one', 200000], ['two', 399998]]);
    assert.deepEqual([...symbols.funcs], [4n, 8n, 64n]);
    assert.equal(symbols.functionDiscovery.complete, false);
    assert.equal(symbols.functionDiscovery.capped, true);
    assert.deepEqual(symbols.functionDiscovery.reasons, ['one:function-start-cap-reached']);
  });
}

// REG-LAYOUT-PROFILE: global display presets never carry file-specific state.
import {LAYOUT_KEY, captureLayout, readLayouts, saveLayout, currentLayout, deleteLayout} from '../js/ui/layout-profiles.js';
function layoutStore() {
  const cells = new Map();
  return {getItem: k => cells.get(k) ?? null, setItem: (k, v) => cells.set(k, v)};
}
test('layout profiles retain only display preferences and reject duplicate or unsafe names', () => {
  const s = layoutStore();
  const original = {theme:'dark', textSize:'xl', functionList:false, sideAssembly:true, lang:'en', file:'sensitive', route:'/code/123'};
  const name = saveLayout(s, '  比較  ', original);
  assert.equal(name, '比較');
  assert.deepEqual(readLayouts(s), [{name, layout:{theme:'dark', textSize:'xl', functionList:false, sideAssembly:true}}]);
  assert.doesNotMatch(s.getItem(LAYOUT_KEY), /sensitive|route|lang/);
  for (const bad of ['  ', 'x'.repeat(41), 'x\u202eA']) assert.throws(() => saveLayout(s, bad, {}), /name/);
  assert.throws(() => saveLayout(s, name, {}), /duplicate/);
  for (let i=1; i<12; ++i) saveLayout(s, String(i), {});
  const raw = s.getItem(LAYOUT_KEY);
  assert.throws(() => saveLayout(s, '13', {}), /limit/);
  assert.equal(s.getItem(LAYOUT_KEY), raw);
});
test('malformed, oversize, and unknown layout formats never overwrite stored layouts', () => {
  const s = layoutStore();
  for (const raw of ['{', '{}', JSON.stringify({version:2, layouts:[]}), 'x'.repeat(8193),
    JSON.stringify({version:1, layouts:[{name:'x', layout:{...captureLayout({}), route:'/file'}}]})]) {
    s.setItem(LAYOUT_KEY, raw); assert.throws(() => saveLayout(s, 'ok', {}), /invalid/);
    assert.equal(s.getItem(LAYOUT_KEY), raw);
  }
});
test('stale rows cannot apply or delete a replacement layout from a different tab', () => {
  const s = layoutStore(); saveLayout(s, 'wide', {}); const row = readLayouts(s)[0];
  deleteLayout(s, row); saveLayout(s, 'wide', {theme:'dark'});
  assert.throws(() => currentLayout(s, row), /stale/);
  assert.throws(() => deleteLayout(s, row), /stale/);
  assert.equal(readLayouts(s)[0].layout.theme, 'dark');
});
test('app applies all four display choices atomically and preserves unrelated settings on quota failure', t => {
  const storage = layoutStore();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:storage});
  t.after(() => { if (old) Object.defineProperty(globalThis, 'localStorage', old); else delete globalThis.localStorage; });
  const {app} = fixture(); let themes=0, sizes=0;
  app.applyTheme = () => { ++themes; }; app.applyTextSize = () => { ++sizes; };
  app.prefs = {lang:'en', theme:'light', textSize:'m'};
  const desired = captureLayout({theme:'dark', textSize:'l', functionList:false, sideAssembly:false});
  assert.equal(app.applyLayoutProfile(desired), true); assert.deepEqual(app.prefs, {lang:'en', ...desired});
  assert.deepEqual(JSON.parse(storage.getItem('hexviewer.prefs.v1')), app.prefs);
  assert.equal(app.applyLayoutProfile({...desired, textSize:'garbage'}), false);
  // Tab B changed language/verbosity after tab A opened settings.
  storage.setItem('hexviewer.prefs.v1', JSON.stringify({...app.prefs, lang:'ja', explain:true}));
  assert.equal(app.applyLayoutProfile({...desired, theme:'system'}), true);
  assert.deepEqual(JSON.parse(storage.getItem('hexviewer.prefs.v1')), {...desired, theme:'system', lang:'ja', explain:true});
  storage.setItem('hexviewer.prefs.v1', '{');
  assert.equal(app.applyLayoutProfile(desired), false); assert.equal(storage.getItem('hexviewer.prefs.v1'), '{');
  storage.setItem('hexviewer.prefs.v1', '{}');
  storage.setItem = () => { throw Error('quota'); };
  assert.equal(app.applyLayoutProfile({...desired, theme:'system'}), false);
  assert.deepEqual(app.prefs, {lang:'en', ...desired, theme:'system'}); assert.deepEqual([themes,sizes], [2,1]);
});

test('ordinary settings controls in an older tab do not erase newer layout or shortcut settings', t => {
  const {app} = fixture(), s = layoutStore();
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {configurable:true,value:s});
  t.after(() => desc ? Object.defineProperty(globalThis,'localStorage',desc) : delete globalThis.localStorage);
  const storageKey = 'hexviewer.prefs.v1';
  const oldPrefs = {lang:'ja',theme:'light',textSize:'s',functionList:true,sideAssembly:true};
  const tabB = {theme:'dark',textSize:'xl',lang:'en',hexJoined:true,explain:true,noteStyle:'both',
    functionList:false,sideAssembly:false,navigationKeys:{help:'h'},custom:'unchanged'};
  app.applyLabels=app.applyTextSize=app.applyTheme=()=>{};
  app.viewer={setHexJoined(){},setNotes(){},setSymbols(){}};
  app.dom.explain={setAttribute(){}};
  for(const [key,val,act] of [['theme','system',()=>app.setTheme('system')],['textSize','m',()=>app.setTextSize('m')],
    ['lang','ja',()=>app.setLanguage('ja')],['hexJoined',false,()=>app.setHexJoined(false)],
    ['explain',false,()=>app.setExplain(false)],['noteStyle','ja',()=>app.setNoteStyle('ja')]]) {
    app.prefs={...oldPrefs};s.setItem(storageKey,JSON.stringify(tabB));act();
    assert.deepEqual(JSON.parse(s.getItem(storageKey)),{...tabB,[key]:val},key);
  }
  for (const key of ['functionList','sideAssembly']) {
    app.prefs={...oldPrefs};s.setItem(storageKey,JSON.stringify(tabB));
    assert.equal(app.setLayoutPanel(key,true),true);
    assert.deepEqual(JSON.parse(s.getItem(storageKey)),{...tabB,[key]:true});
    s.setItem(storageKey,'{');
    assert.equal(app.setLayoutPanel(key,false),false);
    assert.equal(app.prefs[key],true);
    assert.equal(s.getItem(storageKey),'{');
  }
  assert.equal(app.setLayoutPanel('lang',true),false);
  assert.equal(app.setLayoutPanel('functionList','yes'),false);
  for(const key of ['sideAssembly','functionList','guideSeen','rowDetailHintSeen']){
    app.prefs={...oldPrefs,[key]:true};s.setItem(storageKey,JSON.stringify(tabB));
    assert.equal(app.saveSettings(key),true);
    assert.deepEqual(JSON.parse(s.getItem(storageKey)),{...tabB,[key]:true});
  }
});

test('appearance setters report whether their current-tab choice reached durable preferences', t => {
  const {app} = fixture(), s = layoutStore();
  const previousLang = lang();
  t.after(() => setLang(previousLang));
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: s});
  t.after(() => descriptor ? Object.defineProperty(globalThis, 'localStorage', descriptor) : delete globalThis.localStorage);
  app.applyTextSize = app.applyTheme = app.applyLabels = () => {};
  app.prefs = {};
  app.viewer = {setHexJoined(){}, setNotes(){}, setSymbols(){}};
  app.dom.explain = {setAttribute(){}};
  const setters = [['theme', 'light', 'dark', x => app.setTheme(x)],
    ['textSize', 's', 'xl', x => app.setTextSize(x)], ['lang', 'en', 'ja', x => app.setLanguage(x)],
    ['explain', true, false, x => app.setExplain(x)], ['noteStyle', 'ja', 'both', x => app.setNoteStyle(x)],
    ['hexJoined', false, true, x => app.setHexJoined(x)]];
  for (const [, first,, set] of setters) assert.equal(set(first), true);
  const original = s.getItem('hexviewer.prefs.v1');
  s.setItem = () => { throw new DOMException('Storage quota reached', 'QuotaExceededError'); };
  for (const [field,, last, set] of setters) {
    assert.equal(set(last), false);
    assert.equal(app.prefs[field], last, 'failed saves still apply in this tab');
    assert.equal(s.getItem('hexviewer.prefs.v1'), original, 'durable values are unchanged');
  }
});

test('another storage success cannot clear an unconfirmed fallback draft warning', () => {
  const {app,state} = fixture();
  let key = 'ordinary';
  app._currentDeltaKey = () => key;
  let pending = {code:'DELTA_FALLBACK_CONFLICT'};
  app.deltaSession = {
    get hasPendingFallbackErrors() { return pending !== null; },
    getPendingFallbackError: key => key === 'ordinary' ? pending : null,
  };
  app._lastSaveErrorToastAt = Date.now();
  app._reportSaveError(pending);
  const text=state.saveError;
  app._clearSaveError();
  assert.equal(state.saveError,text);
  assert.equal(app._hasPendingFallbackError(),true);
  // A second storage failure replaces the global status before that storage
  // reports success. The first, unresolved fallback warning must return.
  app._reportSaveError({code:'UNRELATED_STORAGE_ERROR'});
  app._clearSaveError();
  assert.equal(state.saveError,text);
  assert.equal(app._lastSaveError,pending);
  // A different binding never shows the previous binding's warning.
  key='other';
  app._clearSaveError();
  assert.equal(state.saveError,null);
  assert.equal(app._hasPendingFallbackError(),false);
  assert.ok(pending);
  key='ordinary';
  app._clearSaveError();
  assert.equal(state.saveError,text);
  pending = null;
  app._clearSaveError();
  assert.equal(state.saveError,null);
});

test('#10273: selecting a slice restores only its own outstanding save warning', async () => {
  const {app,state} = fixture();
  state.fileInfo = {slices:[{},{}]};
  state.sliceIndex = 0;
  app.backend.advanceEpoch = function () { this.gen++; };
  const warning = {code:'DELTA_FALLBACK_UNVERIFIED'};
  Object.assign(app, {
    flushDeltaSave(){}, forgetSemantics(){}, _resetDeltaReadiness(){},
    clearUndoHistory(){}, _createPatchSet(){}, _emitUiResumeChanged(){},
    applySlice(index){ state.sliceIndex=index; }, attachNotes:async()=>null,
    _startV6AutoAnalysis(){}, _currentDeltaKey:()=>state.sliceIndex,
    _lastSaveErrorToastAt:Date.now(),
    deltaSession:{hasPendingFallbackErrors:true, getPendingFallbackError:key=>key===1 ? warning : null},
  });
  await app.selectSlice(1);
  await app.analysisResumeReady;
  assert.equal(app._lastSaveError,warning);
  assert.ok(state.saveError);
  await app.selectSlice(0);
  await app.analysisResumeReady;
  assert.equal(state.saveError,null);
});
