import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { SymbolIndex } from '../js/symbols.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { reasonText } from '../js/ui/primitives.js';
import { appendCompleteness, showCandidates, showOverview } from '../js/ui/panels/investigation.js';
import { investigationServiceFor } from '../js/analysis/investigation-service.js';
import { lang, setLang } from '../js/i18n.js';
import { makePinpointAnalyzer } from '../js/ui/pinpoint-runtime.js';

function createMockElement(tagName = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: String(tagName).toUpperCase(),
    id: '',
    className: '',
    type: '',
    hidden: false,
    disabled: false,
    textContent: '',
    dataset: {},
    style: {},
    children: [],
    get childNodes() { return el.children; },
    parentElement: null,
    contains(target) { let cur = target; while (cur) { if (cur === el) return true; cur = cur.parentElement; } return false; },
    isConnected: true,
    classList: {
      add(c) {
        const s = new Set(String(el.className).split(/\s+/).filter(Boolean));
        s.add(c);
        el.className = [...s].join(' ');
      },
      remove(c) {
        el.className = String(el.className).split(/\s+/).filter((x) => x && x !== c).join(' ');
      },
      contains(c) {
        return String(el.className).split(/\s+/).includes(c);
      },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        const child = typeof n === 'object' ? n : { tagName: '#TEXT', textContent: String(n), children: [], parentElement: el };
        child.parentElement = el;
        el.children.push(child);
      }
    },
    appendChild(n) { el.append(n); return n; },
    replaceChildren(...nodes) { el.children = []; el.append(...nodes); },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    click() {
      for (const fn of (listeners.get('click') || [])) fn({ target: el, preventDefault() {} });
    },
    remove() {
      el.isConnected = false;
      if (el.parentElement) {
        el.parentElement.children = el.parentElement.children.filter((c) => c !== el);
      }
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (matches(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
  };
  return el;
}

function matches(node, sel) {
  if (!node || !node.tagName) return false;
  if (sel.startsWith('.')) return node.classList?.contains(sel.slice(1));
  if (sel.startsWith('#')) return node.id === sel.slice(1);
  return node.tagName.toLowerCase() === sel.toLowerCase();
}

async function withMockDom(fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  const body = createMockElement('body');
  const doc = {
    body,
    activeElement: null,
    createElement: (tag) => createMockElement(tag),
    getElementById: (id) => body.querySelector("#" + id) || body,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = doc;
  globalThis.window = {
    document: doc,
    __hexUi: null,
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    return await fn({ body, doc });
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.requestAnimationFrame = prevRaf;
  }
}

function makeFakeApp() {
  const app = Object.create(App.prototype);
  const storeMap = new Map([
    ['architecture', 'arm64'],
    ['regions', [{ id: 'exec0', exec: true, size: 4096n, vmAddr: 0x100000000n }]],
    ['fileInfo', { name: 'sample.bin', formatId: 'macho' }],
    ['fileLoading', false],
    ['symbolsReady', true],
    ['sliceIndex', 0],
  ]);
  app.store = {
    get: (k) => storeMap.get(k),
    set: (patch) => {
      for (const [k, v] of Object.entries(patch || {})) storeMap.set(k, v);
    },
  };
  app.dom = {};
  app.symbols = new SymbolIndex({ regions: storeMap.get('regions') });
  app.symbols.addFunctions([0x100001000n, 0x100001100n], { source: 'exact', confidence: 1, confirmed: true });
  app.symbols.addNames([
    { addr: 0x100001000n, name: 'Game::Player::takeDamage(int)' },
    { addr: 0x100001100n, name: 'Game::Player::heal(int)' },
  ], { source: 'exact', confidence: 1, confirmed: true });
  app.symbols.functionStartsComplete = true;
  app.viewer = { setSymbols() {}, invalidate() {} };
  app.currentSliceIndex = 0;
  app.program = null;
  app.programScan = null;
  app.programKey = null;
  app.programBusy = null;
  app.programBusyEpoch = -1;
  app._programBusyControl = null;
  app.analysisResumeReady = null;
  app.persistAnalysisSession = async () => {};
  app.syncSymbolsStore = () => {};
  app.updateChrome = () => {};
  return app;
}

test('A5-1: ensureProgram propagates AbortSignal, cancels scanProgram, clears programBusy, and withholds aborted results', async () => {
  const app = makeFakeApp();
  let cancelCount = 0;
  let resolveScan = null;
  app.backend = {
    gen: 1,
    scanProgram() {
      const p = new Promise((resolve) => { resolveScan = resolve; });
      p.cancel = () => {
        cancelCount += 1;
        resolveScan?.({ cancelled: true, callFrom: [], callTo: [], refFrom: [], refTo: [] });
      };
      return p;
    },
  };

  const providers = app._buildV6AutoProviders(1, 0);
  const controller = new AbortController();
  const runPromise = providers.indexCallGraph({ signal: controller.signal });

  // Wait a microtask so scanProgram is active
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(app.programBusy, 'programBusy should be active while scanProgram is running');

  controller.abort('user-cancelled');
  const result = await runPromise;
  assert.equal(result, null);
  assert.equal(cancelCount, 1, 'scanProgram.cancel() must be called on abort');
  assert.equal(app.programBusy, null, 'programBusy must be released on abort');
  assert.equal(app.program, null, 'aborted scan must not publish app.program');
  assert.equal(app.programScan, null, 'aborted scan must not publish app.programScan');
});

test('A5-1b: preparing stage exposes Stop during waitingToStart and cancelBackgroundAutoAnalysis aborts cleanly', () => {
  setLang('ja');
  withMockDom(() => {
    const app = makeFakeApp();
    let cancelled = false;
    app.v6Workbench = { cancelStagedAutoAnalysis: () => { cancelled = true; return true; } };
    app._renderAutoAnalysisStatus({
      binaryKey: 'k',
      generation: 1,
      staged: {
        status: 'idle',
        activeStage: null,
        stages: {
          names: { status: 'idle', completed: 0, total: 0 },
          strings: { status: 'idle', completed: 0, total: 0 },
          callgraph: { status: 'idle', completed: 0, total: 0 },
          goals: { status: 'idle', completed: 0, total: 0 },
        },
      },
    });
    assert.equal(app.dom.stAuto.hidden, false);
    assert.equal(app.dom.stAuto.dataset.stage, 'prepare');
    assert.equal(app.dom.stAutoCancel.hidden, false, 'waitingToStart with cancelStagedAutoAnalysis should allow Stop');
    app.dom.stAutoCancel.click();
    assert.equal(cancelled, true);
  });
});

test('A5-2: V6Workbench.getVirtualTree builds progressive Class Tree from symbols before Overview completes', () => {
  const app = makeFakeApp();
  const wb = new V6Workbench(app);
  const progressive = wb.getVirtualTree();
  assert.ok(progressive, 'progressive VirtualTree should be available before Overview');
  assert.equal(progressive.isProgressive, true);
  const rootChildren = progressive.getChildren('root');
  assert.ok(rootChildren.folders.length > 0, 'progressive tree should contain namespace/class folders');

  // Full wasmAnalysis takes precedence once Overview completes
  const fullTree = {
    nodes: new Map([['root', { id: 'root', children: [] }]]),
    functionToFolderId: new Map(),
    getChildren: () => ({ folders: [], functions: [], totalFolders: 0, totalFunctions: 0 }),
  };
  wb.ingestWasmAnalysis({ virtualTree: fullTree });
  assert.strictEqual(wb.getVirtualTree(), fullTree);
});

test('A5-3a: appendCompleteness suppresses result-limit when candidates list is empty', () => {
  setLang('en');
  withMockDom(({ body }) => {
    const suppressed = appendCompleteness(body, {
      completeness: { complete: false, reasons: ['result-limit'] },
      ranked: { candidates: [] },
    });
    assert.equal(suppressed, null);
    assert.equal(body.children.length, 0);

    const shown = appendCompleteness(body, {
      completeness: { complete: false, reasons: ['result-limit'] },
      ranked: { candidates: [{ addr: 0x100001000n }] },
    });
    assert.ok(shown, 'result-limit must still be shown when candidates are non-empty');
  });
});

test('A5-3b: investigation-analysis-binding-changed is registered in REASONS and showOverview includes Retry on error', async () => {
  setLang('en');
  assert.ok(reasonText('investigation-analysis-binding-changed'), 'REASONS must map investigation-analysis-binding-changed');
  setLang('ja');
  assert.ok(reasonText('investigation-analysis-binding-changed'), 'REASONS must map investigation-analysis-binding-changed in JA');

  await withMockDom(async ({ body }) => {
    const app = makeFakeApp();
    const svc = investigationServiceFor(app);
    svc.overview = async () => { throw new Error('investigation-analysis-binding-changed'); };
    const sheet = showOverview(app);
    assert.ok(sheet);
    await new Promise((r) => setTimeout(r, 20));
    const retryBtn = body.querySelectorAll('button').find((b) => b.textContent === '再試行' || b.textContent === 'Retry');
    assert.ok(retryBtn, 'showOverview error view must include a Retry button');
    sheet.destroy();
  });
});

test('A5-3c: field answer (address == null) links to field accesses, not to the rank-1 function; ranked functions stay navigable', async () => {
  setLang('en');
  await withMockDom(async ({ body }) => {
    const app = makeFakeApp();
    let jumpedTo = null;
    app.goToFunction = (addr) => { jumpedTo = addr; };
    const svc = investigationServiceFor(app);
    svc.investigate = async () => ({
        completeness: { complete: true, reasons: [] },
        ranked: {
          candidates: [{ addr: 0x100001000n, score: 90, reasons: [{ code: 'store', detail: { field: 'hp' }, points: 50 }] }],
        },
        pin: {
          verdict: 'likely',
          kind: 'field',
          top: {
            kind: 'field',
            className: 'Game::Player',
            field: { name: 'hp', offset: 0x20 },
            reasons: [{ code: 'store', detail: { field: 'hp' }, points: 50 }],
          },
        },
        context: { fields: null },
      });
    const sheet = showCandidates(app, { id: 'hp', en: 'HP', ja: 'HP' });
    await new Promise((r) => setTimeout(r, 20));
    const deepText = (n) => `${n.textContent || ''} ${(n.children || []).map(deepText).join(' ')}`;
    const text = deepText(body);
    assert.match(text, /Field candidate/, 'an unconfirmed field must be labelled as a candidate');
    assert.match(text, /Where this field is used/, 'field answer must link to the field accesses');
    assert.equal(body.querySelector('.inv-actions-row'), null,
      'a field answer must not jump to an unrelated rank-1 function');
    assert.equal(jumpedTo, null);
    assert.match(text, /Ranked function candidates/, 'ranked function candidates stay listed');
    await new Promise((r) => setTimeout(r, 25));
  });
});

test('A5-1c: ensureProgram (App.prototype) keeps shared producer alive when no-signal waiter remains (both A->B and B->A order)', async () => {
  // Order 1: A (with signal) starts first, B (no signal) joins, A aborts -> B must complete
  {
    const app = makeFakeApp();
    let cancelCount = 0;
    let resolveScan = null;
    app.backend = {
      gen: 1,
      scanProgram() {
        const pr = new Promise((r) => { resolveScan = r; });
        pr.cancel = () => { cancelCount += 1; resolveScan?.({ cancelled: true, callFrom: [], callTo: [], refFrom: [], refTo: [] }); };
        return pr;
      },
    };
    const ctrlA = new AbortController();
    const pA = app.ensureProgram({ signal: ctrlA.signal });
    const pB = app.ensureProgram();
    await new Promise((r) => setTimeout(r, 10));
    ctrlA.abort();
    await assert.rejects(pA, (err) => err?.name === 'AbortError');
    assert.equal(cancelCount, 0, 'scanProgram must NOT be cancelled while no-signal waiter B remains');
    assert.ok(app.programBusy, 'programBusy must remain active while B waits');
    resolveScan({ cancelled: false, callFrom: [], callTo: [], refFrom: [], refTo: [] });
    const progB = await pB;
    assert.ok(progB, 'no-signal waiter B must resolve with ProgramIndex');
    assert.equal(app.programBusy, null);
  }

  // Order 2: B (no signal) starts first, A (with signal) joins, A aborts -> B must complete
  {
    const app = makeFakeApp();
    let cancelCount = 0;
    let resolveScan = null;
    app.backend = {
      gen: 1,
      scanProgram() {
        const pr = new Promise((r) => { resolveScan = r; });
        pr.cancel = () => { cancelCount += 1; resolveScan?.({ cancelled: true, callFrom: [], callTo: [], refFrom: [], refTo: [] }); };
        return pr;
      },
    };
    const pB = app.ensureProgram();
    const ctrlA = new AbortController();
    const pA = app.ensureProgram({ signal: ctrlA.signal });
    await new Promise((r) => setTimeout(r, 10));
    ctrlA.abort();
    await assert.rejects(pA, (err) => err?.name === 'AbortError');
    assert.equal(cancelCount, 0, 'scanProgram must NOT be cancelled while no-signal waiter B remains (B->A)');
    resolveScan({ cancelled: false, callFrom: [], callTo: [], refFrom: [], refTo: [] });
    const progB = await pB;
    assert.ok(progB);
    assert.equal(app.programBusy, null);
  }
});

test('A5-1d: ensureProgram (App.prototype) cancels producer only when last signal waiter aborts', async () => {
  const app = makeFakeApp();
  let cancelCount = 0;
  let resolveScan = null;
  app.backend = {
    gen: 1,
    scanProgram() {
      const pr = new Promise((r) => { resolveScan = r; });
      pr.cancel = () => { cancelCount += 1; resolveScan?.({ cancelled: true, callFrom: [], callTo: [], refFrom: [], refTo: [] }); };
      return pr;
    },
  };
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const pA = app.ensureProgram({ signal: ctrlA.signal });
  const pB = app.ensureProgram({ signal: ctrlB.signal });
  await new Promise((r) => setTimeout(r, 10));

  ctrlA.abort();
  await assert.rejects(pA, (err) => err?.name === 'AbortError');
  assert.equal(cancelCount, 0, 'producer must survive while B remains');
  assert.ok(app.programBusy);

  ctrlB.abort();
  await assert.rejects(pB, (err) => err?.name === 'AbortError');
  assert.equal(cancelCount, 1, 'last waiter abort must cancel scanProgram exactly once');
  assert.equal(app.programBusy, null);
  assert.equal(app.program, null);
});

test('A5-1e: ensureFunctions (App.prototype) preserves no-signal waiter and cancels on last waiter abort', async () => {
  const app = makeFakeApp();
  app.symbols.functionStartsComplete = false;
  let cancelCount = 0;
  let resolveGuess = null;
  app.backend = {
    gen: 1,
    guessFunctions() {
      const pr = new Promise((r) => { resolveGuess = r; });
      pr.cancel = () => { cancelCount += 1; resolveGuess?.({ starts: [], complete: false }); };
      return pr;
    },
  };
  const region = app.store.get('regions')[0];
  const ctrlA = new AbortController();
  const pA = app.ensureFunctions(region, { signal: ctrlA.signal });
  const pB = app.ensureFunctions(region);
  await new Promise((r) => setTimeout(r, 10));
  ctrlA.abort();
  await assert.rejects(pA, (err) => err?.name === 'AbortError');
  assert.equal(cancelCount, 0, 'guessFunctions must survive while no-signal waiter B remains');
  resolveGuess({ starts: [0x100001200n], complete: true });
  const symB = await pB;
  assert.ok(symB);
  assert.equal(app.functionsBusy, null);
});

test('A5-1f: installSharedAppArtifacts production path preserves no-signal waiter and cancels on last signal waiter abort', async () => {
  const app = makeFakeApp();
  installSharedAppArtifacts(app);
  let cancelCount = 0;
  let resolveScan = null;
  app.backend = {
    gen: 1,
    scanProgram() {
      const pr = new Promise((r) => { resolveScan = r; });
      pr.cancel = () => { cancelCount += 1; resolveScan?.({ cancelled: true, callFrom: [], callTo: [], refFrom: [], refTo: [] }); };
      return pr;
    },
  };
  // A (with signal) + B (no signal) -> A abort keeps producer alive for B
  const ctrlA = new AbortController();
  const pA = app.ensureProgram({ signal: ctrlA.signal });
  const pB = app.ensureProgram();
  await new Promise((r) => setTimeout(r, 10));
  ctrlA.abort();
  await assert.rejects(pA, (err) => err?.name === 'AbortError');
  assert.equal(cancelCount, 0, 'shared-app-artifacts must keep producer alive for no-signal waiter B');
  resolveScan({ cancelled: false, callFrom: [], callTo: [], refFrom: [], refTo: [] });
  const progB = await pB;
  assert.ok(progB);

  // New run with two signal waiters -> cancels only when last aborts
  app.program = null;
  app.programScan = null;
  app.programKey = null;
  const ctrlC = new AbortController();
  const ctrlD = new AbortController();
  const pC = app.ensureProgram({ signal: ctrlC.signal });
  const pD = app.ensureProgram({ signal: ctrlD.signal });
  await new Promise((r) => setTimeout(r, 10));
  ctrlC.abort();
  await assert.rejects(pC, (err) => err?.name === 'AbortError');
  assert.equal(cancelCount, 0);
  ctrlD.abort();
  await assert.rejects(pD, (err) => err?.name === 'AbortError');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cancelCount, 1);
  assert.equal(app.programBusy, null);
});


test('RTTI-only incompleteness must not offer a string continuation', async () => {
  setLang('en');
  await withMockDom(({body}) => {
    const onContinue = () => {};
    const result = {completeness:{complete:false,reasons:['cxx-rtti-budget-limited']},context:{strings:{complete:true}}};
    assert.ok(appendCompleteness(body,result,{onContinue}));
    assert.equal(body.querySelectorAll('button').some(b => b.textContent === 'Continue scanning'),false);
    const partial = {completeness:{complete:false,reasons:['strings-partial','cxx-rtti-budget-limited']},context:{strings:{complete:false}}};
    assert.ok(appendCompleteness(body,partial,{onContinue}));
    assert.equal(body.querySelectorAll('button').some(b => b.textContent === 'Continue scanning'),true);
    body.replaceChildren();
    const readFailed = {completeness:{complete:false,reasons:['strings-read-failed']},context:{strings:{complete:true}}};
    assert.ok(appendCompleteness(body,readFailed,{onContinue}));
    assert.equal(body.querySelectorAll('button').some(b => b.textContent === 'Continue scanning'),false);
    body.replaceChildren();
    assert.ok(appendCompleteness(body,partial));
    assert.equal(body.querySelectorAll('button').some(b => b.textContent === 'Continue scanning'),false);
  });
});


test('#9993: timeout annotation preserves original rejection even if reason accessor throws', async () => {
  const throwingSetter = new Error('setter');
  Object.defineProperty(throwingSetter,'reason',{get:()=>undefined,set:()=>{throw new Error('setter failed');}});
  const throwingGetter = new Error('getter');
  Object.defineProperty(throwingGetter,'reason',{get:()=>{throw new Error('getter failed');}});
  const frozen = Object.freeze(new Error('frozen'));
  const normal = new Error('normal');
  for (const original of [throwingSetter,throwingGetter,frozen,normal]) {
    const app = {store:{get:k => k === 'canDisassemble' ? true : null},analysisQueries:{
      snapshot:async()=>({}),
      function:(_snap,_addr,{signal})=>new Promise((_resolve,reject)=>{
        if(signal.aborted) reject(original);
        else signal.addEventListener('abort',()=>reject(original),{once:true});
      })
    }};
    const run = makePinpointAnalyzer(app,{},null,undefined,{useWorker:false});
    try { await assert.rejects(run(0n,4n,{perFunctionBudgetMs:1}),err=>err===original); }
    finally { run.dispose(); }
  }
  assert.equal(normal.reason,'per-function-budget-exceeded');
});


test('#9993: string continuation does not reopen an investigation after the binary changes', async () => {
  setLang('en');
  for (const mode of ['overview', 'candidates']) {
    await withMockDom(async ({ body }) => {
      const app = makeFakeApp();
      app.backend = {gen:1};
      app._syncAutoReportWasmAnalysis = () => {};
      const svc = investigationServiceFor(app);
      let calls = 0, finish;
      const result = {completeness:{complete:false,reasons:['strings-partial']},context:{strings:{complete:false},region:null},report:{stats:{}},ranked:{candidates:[]},pin:{verdict:'none'}};
      svc.overview = svc.investigate = async () => { calls++; return result; };
      svc.continueStrings = () => new Promise(resolve => { finish = resolve; });
      const sheet = mode === 'overview' ? showOverview(app) : showCandidates(app,{id:'hp',en:'HP',ja:'HP'});
      try {
        await new Promise(resolve => setTimeout(resolve,20));
        const btn = body.querySelectorAll('button').find(b => b.textContent === 'Continue scanning');
        assert.ok(btn);
        btn.click();
        assert.equal(typeof finish,'function');
        app.store.set({fileInfo:{name:'other.bin',formatId:'macho'}});
        app.backend.gen++;
        finish();
        await new Promise(resolve => setTimeout(resolve,20));
        assert.equal(calls,1,'stale continuation must not start another analysis');
      } finally { sheet.destroy(); }
    });
  }
});


test('#9993: failed string continuation retains investigation results and reports failure', async () => {
  setLang('en');
  for (const mode of ['overview', 'candidates']) {
    await withMockDom(async ({ body }) => {
      const app = makeFakeApp();
      app.backend = {gen:1};
      app._syncAutoReportWasmAnalysis = () => {};
      const svc = investigationServiceFor(app);
      let calls = 0;
      const result = {completeness:{complete:false,reasons:['strings-partial']},context:{strings:{complete:false},region:null},report:{stats:{}},ranked:{candidates:[]},pin:{verdict:'none'}};
      svc.overview = svc.investigate = async () => { calls++; return result; };
      svc.continueStrings = async () => { throw new Error('fixture scan failed'); };
      const sheet = mode === 'overview' ? showOverview(app) : showCandidates(app,{id:'hp',en:'HP',ja:'HP'});
      try {
        await new Promise(resolve => setTimeout(resolve,20));
        const btn = body.querySelectorAll('button').find(b => b.textContent === 'Continue scanning');
        assert.ok(btn);
        const notice = body.querySelectorAll('.ui-status-notice').find(n=>n.contains(btn));
        assert.ok(notice);
        const noticeChildren = [...notice.children];
        btn.click();
        await new Promise(resolve => setTimeout(resolve,20));
        assert.equal(calls,1);
        assert.equal(sheet.root.isConnected,true);
        assert.ok(body.querySelectorAll('.ui-status-notice').includes(notice));
        assert.ok(notice.contains(btn));
        assert.equal(notice.children.length,noticeChildren.length);
        assert.ok(noticeChildren.every((node,i)=>notice.children[i]===node));
        assert.ok(body.querySelectorAll('.toast').some(n=>n.textContent==='Continuing the string scan failed.'));
      } finally {
        sheet.destroy();
        for (const n of body.querySelectorAll('.toast')) n.remove();
      }
    });
  }
});

test('REG-GOAL-SCAN-STOP: only a matching, resumable string stop offers continuation after rejection', async () => {
  setLang('en');
  for (const mode of ['overview', 'candidates']) {
    for (const [code, resumable, recover] of [
      ['input-budget', true, true], ['strings-partial', true, true],
      ['input-budget', false, false], ['WORKER_FAILED', true, false],
      ['AUTO_WASM_REQUIRED', true, true], ['AUTO_WASM_REQUIRED', false, false],
    ]) await withMockDom(async () => {
      const app = makeFakeApp();
      app.backend = {gen:1};
      app.stringIndex = Object.assign([], {complete:false, canContinue:resumable, truncationReason:'input-budget',
        scannedRegions:1, totalRegions:15, scannedBytes:4000, __hexEpoch:1, __hexAutoWasm:mode === 'overview'});
      const service = investigationServiceFor(app);
      let runs = 0, resumed = 0, published = 0;
      service.overview = service.investigate = async () => {
        runs++;
        throw Object.assign(new Error('input-budget'), {code, domain:'valueShapes'});
      };
      service.continueStrings = async options => {
        assert.equal(options.autoWasm, mode === 'overview');
        resumed++;
      };
      const sheet = mode === 'overview' ? showOverview(app, {onReport:() => published++})
        : showCandidates(app, {id:'hp', en:'HP'});
      try {
        await new Promise(resolve => setTimeout(resolve, 0));
        const action = sheet.body.querySelector('.ui-status-action');
        const retry = sheet.body.querySelectorAll('button').some(b => b.textContent === 'Retry');
        assert.equal(!!action, recover, mode + ' ' + code);
        if (recover) {
          assert.equal(retry, false);
          assert.match(sheet.body.querySelector('.ui-status-message').textContent, /1 \/ 15/);
          assert.match(sheet.body.querySelector('p').textContent, code === 'AUTO_WASM_REQUIRED' ? /WASM.*value/i : /goal matches/i);
          action.click();
          action.click();
          app.backend.gen++;
          await new Promise(resolve => setTimeout(resolve, 0));
          assert.equal(resumed, 1);
        } else if (code === 'AUTO_WASM_REQUIRED') {
          assert.match(sheet.body.querySelector('p').textContent, /WASM.*value/i);
          assert.equal(retry, false);
        } else {
          assert.ok(retry);
        }
        assert.equal(runs, 1);
        assert.equal(published, 0);
        assert.ok(!app.autoReport);
      } finally { sheet.destroy(); }
    });
  }
});

test('REG-GOAL-SCAN-STOP: a late prefix can resume only on its own failed sheet', async () => {
  setLang('en');
  for (const stale of [false, true]) await withMockDom(async () => {
    const app = makeFakeApp();
    app.backend = {gen:1};
    app.stringsBusyEpoch = 1;
    let release;
    app.stringsBusy = new Promise(resolve => { release = resolve; });
    investigationServiceFor(app).overview = async () => {
      throw Object.assign(new Error('wasm'), {code:'AUTO_WASM_REQUIRED', domain:'valueShapes'});
    };
    const sheet = showOverview(app);
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.match(sheet.body.querySelector('p').textContent, /WASM.*value/i);
      assert.ok(!sheet.body.querySelector('.ui-status-action'));
      if (stale) app.backend.gen++;
      app.stringIndex = Object.assign([], {complete:false, canContinue:true, scannedRegions:1,
        totalRegions:15, scannedBytes:4000, __hexEpoch:1, __hexAutoWasm:true});
      release(app.stringIndex);
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(!!sheet.body.querySelector('.ui-status-action'), !stale);
      assert.match(sheet.body.querySelector('p').textContent, /WASM.*value/i);
    } finally { sheet.destroy(); }
  });
});

test('REG-GOAL-SCAN-STOP: an empty list must not hide the canonical string result limit', async () => {
  setLang('en');
  await withMockDom(({body}) => {
    const strings = Object.assign([], {complete:false, canContinue:true, truncationReason:'result-limit',
      scannedBytes:4096, scannedRegions:1, totalRegions:15});
    const notice = appendCompleteness(body, {ranked:{candidates:[]}, context:{strings},
      completeness:{complete:false, reasons:['result-limit']}}, {onContinue() {}});
    assert.ok(notice);
    assert.match(notice.querySelector('.ui-status-message').textContent, /1 \/ 15/);
    assert.doesNotMatch(notice.querySelector('.ui-status-message').textContent, /display limit/);
    assert.equal(notice.querySelector('.ui-status-action').textContent, 'Continue scanning');
  });
});


test('REG-CANDIDATE-CONFIDENCE: generic result headings distinguish candidates from confirmed findings', async (t) => {
  const previousLang = lang();
  t.after(() => setLang(previousLang));
  const target = 0x20n;
  const cases = [
    ['function', { addr:target }, 'Function candidate', '関数の候補', 'Strongest answer', '最も強い答え'],
    ['field', { kind:'field', className:'Display', field:{name:'brightness', offset:0, size:4} },
      'Field candidate', 'フィールドの候補', 'Field result', '見つかったフィールド'],
    ['location', { kind:'location', base:'x19', offset:8n, functions:[{addr:target}] },
      'Memory location candidate', 'メモリ位置の候補', 'Memory location result', '見つかったメモリ位置'],
  ];
  for (const [kind, top, enCandidate, jaCandidate, enConfirmed, jaConfirmed] of cases) {
    for (const verdict of ['likely', 'ambiguous', 'confirmed']) {
      for (const lang of ['en', 'ja']) {
        setLang(lang);
        await withMockDom(async ({ body }) => {
          const app = { backend:{gen:1}, symbols:{nameAt:() => 'display_brightness'} };
          investigationServiceFor(app).investigate = async () => ({
            completeness:{complete:true,reasons:[]},
            ranked:{candidates:[{addr:target,reasons:[{code:'name-match'}]}], matchedStrings:[]},
            pin:{kind, verdict, top},
          });
          const sheet = showCandidates(app, { en:'Brightness', ja:'明るさ', text:'brightness' });
          try {
            await new Promise(resolve => setImmediate(resolve));
            const summary = body.querySelector('.answer-summary');
            assert.ok(summary, `missing summary for ${kind}/${verdict}/${lang}`);
            const expected = verdict === 'confirmed'
              ? (lang === 'ja' ? jaConfirmed : enConfirmed)
              : (lang === 'ja' ? jaCandidate : enCandidate);
            assert.equal(summary.querySelector('h3')?.textContent, expected, [kind,verdict,lang].join('/'));
            const status = {
              likely:lang === 'ja' ? '可能性が高い' : 'Likely',
              ambiguous:lang === 'ja' ? '候補あり' : 'Ambiguous',
              confirmed:lang === 'ja' ? '確認済み' : 'Confirmed',
            }[verdict];
            assert.ok(summary.querySelector('.hint').textContent.startsWith(status),
              `verdict must stay visible for ${kind}/${verdict}/${lang}`);
            if (lang === 'en' && verdict !== 'confirmed' && kind !== 'field') {
              const deepText = (n) => `${n.textContent || ''} ${(n.children || []).map(deepText).join(' ')}`;
              assert.match(deepText(body), kind === 'location'
                ? /Associated with the candidate location above/
                : /Same function as the candidate above/);
            }
          } finally {
            sheet.destroy();
          }
        });
      }
    }
  }
});
