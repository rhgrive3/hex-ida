import test from 'node:test';
import assert from 'node:assert/strict';

/* Minimal DOM shim for testing UI surfaces in Node. */
class FakeEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = { setProperty() {} };
    this._text = '';
    this.className = '';
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.id = '';
    this.lang = 'ja';
  }
  get childNodes() { return this.children; }
  get firstElementChild() { return this.children[0] || null; }
  get classList() {
    const self = this;
    const tokens = () => self.className.split(/\s+/).filter(Boolean);
    return {
      add(...cls) { const s = new Set(tokens()); for (const c of cls) if (c) s.add(c); self.className = [...s].join(' '); },
      remove(...cls) { const s = new Set(tokens()); for (const c of cls) s.delete(c); self.className = [...s].join(' '); },
      contains(c) { return tokens().includes(c); },
      toggle(c, force) { const next = force !== undefined ? !!force : !this.contains(c); if (next) this.add(c); else this.remove(c); return next; },
    };
  }
  get textContent() {
    if (!this.children.length) return this._text;
    return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'lang') this.lang = String(v); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') {
        const span = new FakeEl('span');
        span.textContent = n;
        span.parentElement = this;
        this.children.push(span);
      } else {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }
  replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener() {}
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const out = [];
    const match = (n) => {
      if (sel.startsWith('.')) return n.classList.contains(sel.slice(1));
      if (sel.startsWith('#')) return n.id === sel.slice(1);
      return n.tagName === sel.toUpperCase();
    };
    const walk = (node) => {
      for (const c of node.children) {
        if (match(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  closest() { return null; }
  focus() {}
  remove() {}
  showModal() {}
  close() {}
}

const rootEl = new FakeEl('html');
const bodyEl = new FakeEl('body');
const sheetHost = new FakeEl('div');
sheetHost.id = 'overlays';
bodyEl.append(sheetHost);
const fakeDoc = {
  documentElement: rootEl,
  body: bodyEl,
  createElement: (tag) => new FakeEl(tag),
  createTextNode: (t) => { const n = new FakeEl('#text'); n._text = String(t); return n; },
  getElementById: (id) => (id === 'overlays' ? sheetHost : null),
  querySelector: (sel) => bodyEl.querySelector(sel),
  querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.document = fakeDoc;
globalThis.window = globalThis;
globalThis.requestAnimationFrame = () => 0;
if (!globalThis.navigator) globalThis.navigator = { language: 'ja' };

const { getCanonicalCounts } = await import('../js/ui/canonical-counts.js');
const { isTruncatedWithoutFunctions, buildInitialLandingCard } = await import('../js/ui/product-base.js');
const { showFileInfo } = await import('../js/ui/panels/file.js');
const { V6Workbench } = await import('../js/ui/v6-workbench-bridge.js');
const { setLang } = await import('../js/i18n.js');

function makeSyntheticApp({ symbolsReady = true, truncated = false, fnCount = 420 } = {}) {
  const regions = [
    { id: 'r1', name: '__TEXT,__text', exec: true, vmAddr: 0x10000n, size: 0x20000n },
    { id: 'r2', name: '__DATA,__data', exec: false, vmAddr: 0x30000n, size: 0x10000n },
  ];
  const fileInfo = {
    name: 'sample-app.bin',
    size: 0x50000n,
    format: 'Mach-O',
    truncated,
    slices: [{ name: 'arm64', size: 0x40000n, offset: 0n, info: { filetypeName: 'MH_EXECUTE', cpu: 'arm64', cpuSub: 'all', magic: '0xFEEDFACF', flags: 0, ncmds: 2, sizeofcmds: 128, hasCodeSignature: false } }],
  };
  return {
    store: {
      get: (k) => {
        if (k === 'fileInfo') return fileInfo;
        if (k === 'sliceIndex') return 0;
        if (k === 'regions') return regions;
        if (k === 'symbolsReady') return symbolsReady;
        if (k === 'canDisassemble') return true;
        if (k === 'fileLoading') return false;
        return null;
      },
    },
    currentSlice: () => fileInfo.slices[0],
    symbols: {
      functionCount: fnCount,
      symbolCount: 150,
      funcs: new Array(fnCount),
      addrs: new Array(150),
    },
    v6Workbench: {
      getAutoAnalysisState: () => ({
        staged: {
          stages: {
            callgraph: { status: 'done', functionCount: 380 },
          },
        },
      }),
    },
  };
}

test('getCanonicalCounts returns distinct function and byte kinds with provenance', () => {
  const app = makeSyntheticApp({ symbolsReady: false, fnCount: 420 });
  const counts = getCanonicalCounts(app);

  assert.equal(counts.functions.discovered, 420);
  assert.equal(counts.functions.symbolTable, 150);
  assert.equal(counts.functions.callGraph, 380);
  assert.equal(counts.functions.inProgress, true);
  assert.equal(counts.functions.sources.discovered, 'app.symbols.functionCount');
  assert.equal(counts.functions.sources.symbolTable, 'app.symbols.symbolCount');
  assert.equal(counts.functions.sources.callGraph, 'app.v6Workbench.staged.stages.callgraph.functionCount');

  assert.equal(counts.bytes.file, 0x50000n);
  assert.equal(counts.bytes.slice, 0x40000n);
  assert.equal(counts.bytes.executable, 0x20000n);
  assert.equal(counts.bytes.sources.file, 'store.fileInfo.size');
  assert.equal(counts.bytes.sources.slice, 'currentSlice.size');
  assert.equal(counts.bytes.sources.executable, 'store.regions[exec].size');
});

test('All UI consumers read consistent counts and include explicit kind labels', () => {
  setLang('ja');
  const app = makeSyntheticApp({ symbolsReady: false, truncated: true, fnCount: 420 });
  const counts = getCanonicalCounts(app);

  // isTruncatedWithoutFunctions uses canonical discovered count (420 !== 0)
  assert.equal(isTruncatedWithoutFunctions(app), false);
  const emptyApp = makeSyntheticApp({ symbolsReady: true, truncated: true, fnCount: 0 });
  assert.equal(isTruncatedWithoutFunctions(emptyApp), true);

  // buildInitialLandingCard displays labeled discovered count + file size + in-progress notice
  const landing = buildInitialLandingCard(app, { navigate: () => {} });
  const landingText = landing.textContent;
  assert.ok(landingText.includes('関数（自動検出）'), 'landing card must label function kind');
  assert.ok(landingText.includes('420'), 'landing card must show canonical discovered count');
  assert.ok(landingText.includes('解析途中の値'), 'landing card must mark in-progress value');
  assert.ok(landingText.includes('ファイルサイズ'), 'landing card must label file size');

  // showFileInfo displays all count/byte kinds with explicit labels and matching values
  sheetHost.replaceChildren();
  showFileInfo(app);
  const sheetText = sheetHost.textContent;
  assert.ok(sheetText.includes('ファイルサイズ'), 'file panel must label file size');
  assert.ok(sheetText.includes('選択中スライスのサイズ'), 'file panel must label slice size');
  assert.ok(sheetText.includes('実行可能領域の合計サイズ'), 'file panel must label executable size');
  assert.ok(sheetText.includes('関数（自動検出）'), 'file panel must label discovered functions');
  assert.ok(sheetText.includes(counts.functions.discovered.toLocaleString()), 'file panel must show canonical discovered count');
  assert.ok(sheetText.includes('シンボル表の関数・名前'), 'file panel must label symbol table entries');
  assert.ok(sheetText.includes(counts.functions.symbolTable.toLocaleString()), 'file panel must show canonical symbol table count');
  assert.ok(sheetText.includes('呼び出しグラフの関数ノード'), 'file panel must label callgraph nodes');
  assert.ok(sheetText.includes(counts.functions.callGraph.toLocaleString()), 'file panel must show canonical callgraph count');

  // V6Workbench.exportProject summary uses canonical counts
  const fakeBridge = Object.create(V6Workbench.prototype);
  fakeBridge.app = app;
  fakeBridge.globalTypeMap = { list: () => [] };
  fakeBridge.exportV2DeltaFields = () => ({});
  fakeBridge.getVirtualTree = () => null;
  fakeBridge._wasmAnalysis = null;
  fakeBridge._wasmIndex = null;
  const exported = fakeBridge._buildInteropState();
  assert.equal(exported.summary.functionCount, counts.functions.discovered);
  assert.equal(exported.summary.discoveredFunctionCount, counts.functions.discovered);
  assert.equal(exported.summary.symbolTableFunctionCount, counts.functions.symbolTable);
  assert.equal(exported.summary.callGraphFunctionCount, counts.functions.callGraph);
});


test('Characterization #9993 batch 9: typed symbol sequences and absent callgraph counts', () => {
  for (const value of [undefined,null,false,true,'','   ']) {
    const app={symbols:{funcs:new BigUint64Array([1n,2n]),addrs:new BigUint64Array([1n,2n,3n])},v6Workbench:{getAutoAnalysisState:()=>({staged:{stages:{callgraph:{functionCount:value}}}})}};
    const result=getCanonicalCounts(app);
    assert.equal(result.functions.discovered,2);
    assert.equal(result.functions.symbolTable,3);
    assert.equal(result.functions.callGraph,null);
  }
  const empty=getCanonicalCounts({symbols:{funcs:new DataView(new ArrayBuffer(8)),addrs:[]}});
  assert.equal(empty.functions.discovered,0);
  assert.equal(empty.functions.symbolTable,0);
  assert.equal(getCanonicalCounts({symbols:{functionCount:0,funcs:[1,2],symbolCount:0,addrs:[1,2,3]}}).functions.discovered,0);
});

test('REG-INDEX-COUNTS: distinguish initial, indexing, stopped and complete counts after symbols arrive', async () => {
  const { functionCountLabel, onFunctionIndexChange } = await import('../js/ui/canonical-counts.js');
  const app = makeSyntheticApp({ fnCount: 153492 });
  app.symbols.functionStartsComplete = true;
  const staged = { status: 'idle', stages: { callgraph: { status: 'idle' } } };
  app.getAutoAnalysisState = app.v6Workbench.getAutoAnalysisState = () => ({ staged });
  const state = () => getCanonicalCounts(app).functions.countState;
  assert.equal(state(), 'initial');
  let emit;
  app.subscribeAutoAnalysis = fn => { emit = fn; return () => { emit = null; }; };
  const seen = [];
  const dispose = onFunctionIndexChange(app, () => seen.push(state()));
  for (const status of ['running', 'running', 'aborted', 'running', 'done']) {
    staged.status = status;
    emit({ staged });
  }
  assert.deepEqual(seen, ['indexing', 'partial', 'indexing', 'complete']);
  dispose();
  assert.equal(emit, null);
  const en = (_, english) => english;
  assert.equal(functionCountLabel(state(), en), '');
  assert.equal(functionCountLabel(state(), en, true), 'Partial');
  staged.stages.callgraph.partial = true;
  assert.equal(state(), 'partial');
  staged.stages.callgraph.partial = false;
  app.symbols.functionDiscovery = { complete: false };
  assert.equal(state(), 'partial');
  app.functionsBusy = Promise.resolve();
  assert.equal(functionCountLabel(state(), en), 'Indexing…');
  const { Store } = await import('../js/state.js');
  app.store = new Store();
  app.store.set({ symbolsReady: true, fileLoading: false });
  const updates = [];
  const detach = onFunctionIndexChange(app, () => updates.push(state()));
  app.store.set({ functionDiscoveryBusy: true });
  app.functionsBusy = null;
  app.store.set({ functionDiscoveryBusy: false });
  detach();
  app.store.set({ functionDiscoveryBusy: true });
  assert.deepEqual(updates, ['indexing', 'partial']);
});

test('REG-INDEX-COUNTS: partial filtered results also mark the hidden library count', async () => {
  const { createFunctionSidebar } = await import('../js/ui/function-sidebar.js');
  const app = makeSyntheticApp();
  const originalObserver = globalThis.ResizeObserver;
  let resize;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect() {}
  };
  let sidebar;
  try {
    sidebar = createFunctionSidebar({
      app, text: (_, en) => en, currentFunction: () => null, isBusy: () => false,
      labelOf: row => row.name, open() {}, mount() {},
      query: async () => Object.assign([], { completeness: 'partial', hiddenCount: 4179 }),
    });
    sidebar.root.offsetWidth = 208;
    sidebar.root.querySelector('input').value = 'library';
    sidebar.setVisible(true);
    resize();
    await Promise.resolve();
    const footer = sidebar.root.querySelector('.ui-function-list-foot');
    assert.match(footer.textContent, /0 functions/);
    assert.equal(footer.querySelector('.ui-count-state')?.textContent, 'Partial');
    const libraries = footer.querySelector('.ui-function-list-libraries');
    assert.match(libraries.textContent, /4,179 in libraries/);
    assert.equal(libraries.getAttribute('aria-description'), 'Partial');
  } finally {
    sidebar?.destroy();
    if (originalObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = originalObserver;
  }
});

test('REG-SIDEBAR-LATE-CLASSES: function lists redraw when class owners arrive after the analysis is done', async () => {
  const { onFunctionIndexChange } = await import('../js/ui/canonical-counts.js');
  const previous = globalThis.document;
  const listeners = new Map();
  globalThis.document = {
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); },
  };
  try {
    let notify = null;
    let updates = 0;
    const app = { fields: {}, store: { subscribe(fn) { notify = fn; return () => { notify = null; }; } } };
    const stop = onFunctionIndexChange(app, () => { updates++; });
    notify({}, { symbolsGen: 2 });
    assert.equal(updates, 0, 'progress of a large scan does not redraw the lists');
    app.fields = { classes: new Map() };
    notify({}, { symbolsGen: 3 });
    assert.equal(updates, 1, 'Objective-C owners changed');
    notify({}, { symbolsGen: 4 });
    assert.equal(updates, 1);
    listeners.get('hex:wasm-analysis-updated')();
    assert.equal(updates, 2, 'C++ classes changed');
    stop();
    assert.equal(listeners.size, 0);
    assert.equal(notify, null);
  } finally {
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
  }
});

test('REG-FUNCTION-SPLIT: the file total includes folded libraries, and stale counts never become a breakdown', async () => {
  const { functionBreakdown } = await import('../js/ui/canonical-counts.js');
  const app = { symbols:{ functionCount:174698 } };
  const library = { total:174698, foldedCount:40333 };
  const ja = value => value;
  assert.equal(functionBreakdown(app, library, ja), '関数 174,698 · ライブラリ以外 134,365 · ライブラリ 40,333');
  assert.match(functionBreakdown(app, { ...library, ownerMetadataIncomplete:true }, ja), /一部の結果/);
  assert.doesNotMatch(functionBreakdown(app, { ...library, total:174699 }, ja), /40,333|134,365/);
  assert.doesNotMatch(functionBreakdown(app, null, ja), /ライブラリ 0/);
});

test('REG-SIDEBAR-FIRST-HIT: a pending filter gets the first symbols without the large-list delay', async () => {
  const { createFunctionSidebar } = await import('../js/ui/function-sidebar.js');
  const app = makeSyntheticApp({fnCount:1});
  const originalObserver = globalThis.ResizeObserver;
  const previous = globalThis.setTimeout;
  let resize, sidebar;
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback; }
    observe() {}
    disconnect() {}
  };
  try {
    sidebar = createFunctionSidebar({app, text:(_,en)=>en, currentFunction:()=>null, isBusy:()=>false,
      labelOf:row=>row.name, open() {}, mount() {}, query:async()=>[]});
    sidebar.root.offsetWidth = 208;
    sidebar.root.querySelector('input').value = 'openURL:options:';
    sidebar.setVisible(true);
    resize();
    await Promise.resolve();
    app.symbols = {funcs:{length:153492}};
    const delays = [];
    globalThis.setTimeout = (_, delay) => { delays.push(delay); return 1; };
    sidebar.invalidate();
    sidebar.invalidate();
    assert.equal(delays.length,1);
    assert.ok(delays[0] <= 200, String(delays[0]));
  } finally {
    globalThis.setTimeout = previous;
    sidebar?.destroy();
    if (originalObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = originalObserver;
  }
});

test('REG-COUNT-GROWING: a total that indexing can still raise says so, and the finished one does not', async () => {
  const { functionBreakdown } = await import('../js/ui/canonical-counts.js');
  const ja = value => value;
  const en = (_, value) => value;
  const staged = { status: 'running', stages: { names: { status: 'done' }, callgraph: { status: 'running' } } };
  const app = { symbols: { functionCount: 153492 }, getAutoAnalysisState: () => ({ staged }) };
  assert.equal(functionBreakdown(app, null, ja), '関数 153,492（増加中） · 索引作成中…');
  assert.equal(functionBreakdown(app, null, en), 'Functions 153,492 (still growing) · Indexing…');
  staged.status = staged.stages.callgraph.status = 'done';
  app.symbols.functionCount = 174698;
  assert.equal(functionBreakdown(app, null, ja), '関数 174,698');
});

test('REG-INDEX-RESULT-COUNT: a count names its search and admits a floor', async () => {
  const { resultCountText } = await import('../js/ui/canonical-counts.js');
  const ja = value => value;
  const en = (_, value) => value;
  assert.equal(resultCountText(142505, ja), '142,505 件');
  assert.equal(resultCountText(1234, ja, { query: 'Layer' }), '「Layer」に一致 1,234 件');
  assert.equal(resultCountText(1234, ja, { query: 'Layer', atLeast: true }), '「Layer」に一致 1,234 件以上');
  assert.equal(resultCountText(1, en, { query: 'Layer' }), '1 match for “Layer”');
  assert.equal(resultCountText(9000, en, { atLeast: true }), 'at least 9,000 items');
  assert.ok(resultCountText(2, ja, { query: 'x'.repeat(200) }).length < 50);
});

test('REG-INDEX-RESULT-COUNT: a class list that can miss rows is a floor', async () => {
  const { classesIncomplete } = await import('../js/ui/product-base.js');
  const app = (status, rtti) => ({ getAutoAnalysisState:() => ({ staged:{ status } }), v6Workbench:{ getCxxRtti:() => rtti } });
  assert.equal(classesIncomplete(app('running', null)), true);
  assert.equal(classesIncomplete(app('done', { classes:[], truncated:false })), false);
  // The RTTI reader stops adding classes at 50,000 and says so.
  assert.equal(classesIncomplete(app('done', { classes:[], truncated:true })), true);
  assert.equal(classesIncomplete({}), false);
});

test('REG-SIDEBAR-BLANK: the function list body is never empty while it waits, fails or finds nothing', async () => {
  const { createFunctionSidebar } = await import('../js/ui/function-sidebar.js');
  const originalObserver = globalThis.ResizeObserver;
  let resize, sidebar;
  globalThis.ResizeObserver = class { constructor(callback) { resize = callback; } observe() {} disconnect() {} };
  const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  let busy = false;
  let answer;
  const make = () => {
    sidebar?.destroy();
    sidebar = createFunctionSidebar({ app: makeSyntheticApp(), text: (_, en) => en, currentFunction: () => null, isBusy: () => busy,
      labelOf: row => row.name, open() {}, mount() {}, query: () => new Promise((resolve, reject) => { answer = { resolve, reject }; }) });
    sidebar.root.offsetWidth = 208;
    sidebar.root.querySelector('input').value = '';
    return sidebar.root.querySelector('.ui-function-list-body');
  };
  try {
    let body = make();
    assert.equal(body.textContent, 'Loading functions…', 'before the first layout');
    sidebar.setVisible(true);
    resize();
    await settle();
    assert.equal(body.textContent, 'Loading functions…', 'the library index of a large file takes seconds');
    answer.resolve([]);
    await settle();
    assert.equal(body.textContent, 'No functions were found');
    sidebar.reset();
    assert.equal(body.textContent, 'Loading functions…', 'another file');

    busy = true;
    body = make();
    assert.equal(body.textContent, 'Finding functions…');
    busy = false;

    // An abort of the shared library index is not this list being replaced.
    body = make();
    sidebar.setVisible(true);
    resize();
    await settle();
    answer.reject(Object.assign(new Error('replaced'), { name: 'AbortError' }));
    await settle();
    assert.match(body.textContent, /Could not list functions/);
    assert.ok(body.querySelector('button'), 'a way to try again');
    body = make();
    sidebar.setVisible(true);
    resize();
    await settle();
    answer.resolve(Object.assign([], { hiddenCount: 12 }));
    await settle();
    assert.equal(body.textContent, 'Only library functions were found');
  } finally {
    sidebar?.destroy();
    if (originalObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = originalObserver;
  }
});

test('#10247 File Info preserves distinct loader diagnostics behind localized warnings', () => {
  const warnings = [
    'chained-fixups: segment 4 chained page coverage exceeded the shared metadata budget',
    'chained-fixups: shared metadata budget exhausted while decoding pointer chain',
    'unknown detail 0xbeef',
  ];
  const app = makeSyntheticApp();
  app.store.get('fileInfo').warnings = warnings;
  try {
    for (const lang of ['ja', 'en']) {
      setLang(lang);
      sheetHost.replaceChildren();
      showFileInfo(app);
      const rows = sheetHost.querySelectorAll('.warn');
      assert.equal(rows.length, 3);
      for (const [i, row] of rows.entries()) {
        const details = row.parentElement.querySelector('details');
        if (i === 2) {
          assert.equal(row.textContent, warnings[i]);
          assert.equal(details, null);
        } else {
          assert.match(row.textContent, lang === 'ja' ? /解析上限/ : /Analysis limit/);
          assert.equal(details?.querySelector('code')?.textContent, warnings[i]);
        }
      }
    }
  } finally {
    setLang('ja');
    sheetHost.replaceChildren();
  }
});

test('Results never reuses the preceding symbol generation’s split, even with the same total', async () => {
  const { indexSummary } = await import('../js/ui/product-hardened.js');
  const app = makeSyntheticApp({fnCount:2});
  const staged = { status:'done', stages:{names:{status:'done', completed:2,total:2}}, overviewFailed:true, overviewFailure:'ANALYSIS_SNAPSHOT_STALE' };
  app.getAutoAnalysisState = () => ({staged});
  const listeners = new Set();
  app.store.subscribe = fn => { listeners.add(fn); return () => listeners.delete(fn); };
  const emit = patch => { for (const fn of listeners) fn(null, patch); };
  app.symbols.funcs = [16n,32n];
  app.symbols.gen = 1;
  app.symbols.nameAt = addr => (addr === 16n || app.symbols.gen === 2) ? 'std::vector<int>::size()' : 'my_widget';
  setLang('en');
  const view = indexSummary(app);
  try {
    await new Promise(resolve => setImmediate(resolve));
    const breakdown = view.root.querySelector('.ui-function-breakdown');
    assert.match(breakdown.textContent,/Non-library 1.*Library 1/);
    assert.match(view.root.textContent,/Analysis data changed before the report was ready/);
    staged.status = 'running';
    app.symbols.gen = 2;
    emit({symbolsGen:2});
    assert.match(breakdown.textContent,/Functions 2/);
    assert.doesNotMatch(breakdown.textContent,/Non-library| · Library /);
    staged.status = 'done';
    staged.overviewFailure = 'AUTO_WASM_REQUIRED';
    emit({symbolsReady:true});
    await new Promise(resolve => setImmediate(resolve));
    assert.match(breakdown.textContent,/Non-library 0.*Library 2/);
    assert.match(view.root.textContent,/a required WASM operation did not run/);
  } finally { view.dispose(); setLang('ja'); }
});

test('REG-PROBE-COUNT-SCOPE: different data regions and an instruction example are not conflicting totals', async () => {
  const { countObservations, summarizeCounts } = await import('./perf/bainary-ux-probe/scenarios-ux.mjs');
  const report = summarizeCounts([
    ...countObservations('/explorer/data', ['0x00200200\nData Region · 36 bytes\n0x00200228\nData Region · 64 bytes']),
    ...countObservations('/settings', ['Reserve 32 bytes of stack']),
  ]);
  assert.deepEqual(report.conflicts, []);
  assert.deepEqual(report.observations.map(o => o.value), ['36 bytes', '64 bytes', '32 bytes']);
  assert.equal(report.unlabeledAmbiguous, 3);
});

test('REG-PROBE-COUNT-SCOPE: compare the same totals across localized routes, units and display precision', async () => {
  const { countObservations, summarizeCounts } = await import('./perf/bainary-ux-probe/scenarios-ux.mjs');
  const observations = [
    ...countObservations('/start', ['1,200 Functions (auto-detected) · File size 2.81 KB']),
    ...countObservations('/advanced#file-info', [
      'ファイルサイズ 2.81 KB (2880 bytes)', '選択中スライスのサイズ 1.00 KB (1024 bytes)',
      '実行可能領域の合計サイズ 512 バイト (512 bytes)', '関数（自動検出） 1200（推定）', '呼び出しグラフの関数ノード 12',
    ]),
    ...countObservations('/explorer/functions', ['Functions 1,200 · Non-library 1,100 · Library 100']),
    ...countObservations('/results', ['関数（自動検出） 8 件（解析途中の値）']),
  ];
  assert.deepEqual(observations.filter(o => o.label === '関数（自動検出）').map(o => o.value), ['1,200', '1200', '1,200']);
  assert.deepEqual(summarizeCounts(observations).conflicts, []);
  const mismatch = summarizeCounts([
    ...observations,
    ...countObservations('/explorer/sections', ['File size 2,881 bytes\n1,201 Functions (auto-detected)']),
  ]);
  assert.deepEqual(mismatch.conflicts.map(c => c.label).sort(), ['ファイルサイズ', '関数（自動検出）']);
  assert.ok(mismatch.conflicts.find(c => c.label === 'ファイルサイズ').values.includes('2,881 bytes'));
});

test('REG-PROBE-COUNT-SCOPE: a size label does not leak to adjacent fields or examples', async () => {
  const { countObservations, summarizeCounts } = await import('./perf/bainary-ux-probe/scenarios-ux.mjs');
  const observations = countObservations('/start', ['File size 1 KiB / chunk 64 bytes\nCode size 2 KB · 3 functions', 'ファイルサイズ 1,024 バイト']);
  assert.deepEqual(observations.map(o => o.label), ['ファイルサイズ', 'サイズ', 'コードサイズ', '関数', 'ファイルサイズ']);
  assert.deepEqual(summarizeCounts(observations).conflicts, []);
  const sameField = countObservations('/advanced#file-info', ['File size 2.81 KB (4096 bytes)']);
  assert.deepEqual(summarizeCounts(sameField).conflicts, [{ label: 'ファイルサイズ', values: ['2.81 KB', '4096 bytes'] }]);
});
