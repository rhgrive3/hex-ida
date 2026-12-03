import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { SymbolIndex } from '../js/symbols.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { reasonText } from '../js/ui/primitives.js';
import { appendCompleteness, showCandidates, showOverview } from '../js/ui/panels/investigation.js';
import { investigationServiceFor } from '../js/analysis/investigation-service.js';
import { setLang } from '../js/i18n.js';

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

test('A5-3c: Strongest answer with field target (address == null) provides representative function jump actions', async () => {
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
    const actionsRow = body.querySelector('.inv-actions-row');
    assert.ok(actionsRow, 'Strongest answer for field should include inv-actions-row');
    const pseudoBtn = actionsRow.children[0];
    assert.equal(pseudoBtn.textContent, 'Pseudo-C');
    pseudoBtn.click();
    assert.equal(jumpedTo, 0x100001000n);
    await new Promise((r) => setTimeout(r, 25));
  });
});
