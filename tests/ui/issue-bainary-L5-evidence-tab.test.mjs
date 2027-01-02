import test from 'node:test';
import assert from 'node:assert/strict';
import { installCanonicalProductEvidence } from '../../js/ui/product-evidence-hardened.js';
import { AnalysisQueryAPI, createAppAnalysisQueryAdapter } from '../../js/analysis/query/index.js';
import { SymbolIndex } from '../../js/symbols.js';
import { App } from '../../js/app.js';
import { extractCandidateReasons } from '../../js/analysis/pinpoint-evidence-store.js';
import { getCanonicalCounts } from '../../js/ui/canonical-counts.js';
import { NodeBackend } from '../harness.mjs';
import { Backend, BACKEND_DEFAULT_ANALYSIS_ROUTE } from '../../js/backend.js';
import { ArtifactAnalysisOrchestrator } from '../../js/cache/artifact-orchestration.js';
import { ArtifactStore, MemoryArtifactBackend } from '../../js/core/artifacts/index.js';
import { makeElf64Fixture, makePe64Fixture } from '../universal-binary.mjs';
import { openBinarySource } from '../../js/binary/index.js';
import { MemoryByteSource } from '../../js/binary/source.js';
import { parseMachOSource } from '../../js/binary/macho-source-cache.js';
import { SparseByteBuffer } from '../../js/binary/source-reader.js';
import { parseMachO } from '../../js/binary/macho.js';
import { analysisFromBinaryImage, machoSymbolTruth } from '../../js/platform/analysis-result.js';
import { augmentAnalysisResultWithChainedImports } from '../../js/chained.js';
import { mergeMachOAnalysisResults } from '../../js/macho-analysis-merge.js';

class MiniClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...names) { for (const n of names) if (n) this.set.add(n); this._sync(); }
  remove(...names) { for (const n of names) this.set.delete(n); this._sync(); }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.add(name); else this.remove(name);
    return next;
  }
  contains(name) { return this.set.has(name); }
  _sync() { this.el._className = [...this.set].join(' '); }
}

class MiniNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.parentElement = null;
    this.childNodes = [];
    this.attrs = new Map();
    this.dataset = {};
    this.style = { setProperty() {}, removeProperty() {} };
    this.classList = new MiniClassList(this);
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.tabIndex = -1;
    this.scrollTop = 0;
    this._text = '';
    this._className = '';
    this.id = '';
    this.lang = 'ja';
  }
  get className() { return this._className; }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
    this._className = [...this.classList.set].join(' ');
  }
  get children() { return this.childNodes.filter((n) => n instanceof MiniNode); }
  get firstElementChild() { return this.children[0] || null; }
  get isConnected() { return true; }
  get textContent() {
    if (!this.childNodes.length) return this._text;
    return this._text + this.childNodes.map((n) => (typeof n === 'string' ? n : n.textContent)).join('');
  }
  set textContent(val) { this.childNodes = []; this._text = String(val ?? ''); }
  setAttribute(k, v) { this.attrs.set(String(k), String(v)); if (k === 'lang') this.lang = String(v); }
  getAttribute(k) { return this.attrs.get(String(k)) ?? null; }
  removeAttribute(k) { this.attrs.delete(String(k)); }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') {
        const t = this.ownerDocument.createTextNode(n);
        t.parentElement = this;
        this.childNodes.push(t);
      } else {
        n.parentElement = this;
        this.childNodes.push(n);
      }
    }
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (n == null) continue;
      if (typeof n === 'string') {
        const t = this.ownerDocument.createTextNode(n);
        t.parentElement = this;
        this.childNodes.unshift(t);
      } else {
        n.parentElement = this;
        this.childNodes.unshift(n);
      }
    }
  }
  replaceChildren(...nodes) { this.childNodes = []; this._text = ''; this.append(...nodes); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener() {}
  remove() {
    if (this.parentElement) this.parentElement.childNodes = this.parentElement.childNodes.filter(n => n !== this);
    this.parentElement = null;
  }
  click() {
    for (const fn of this.listeners.get('click') || []) {
      fn({ currentTarget: this, target: this, stopPropagation() {}, preventDefault() {} });
    }
  }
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
}

function setupDom(lang = 'ja') {
  const doc = {
    documentElement: null,
    body: null,
    createElement: (tag) => new MiniNode(tag, doc),
    createTextNode: (t) => { const n = new MiniNode('#TEXT', doc); n._text = String(t); return n; },
    getElementById: (id) => (id === 'app' ? appEl : id === 'ui-route-host' ? routeHost : id === 'overlays' ? body : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const root = new MiniNode('html', doc);
  root.lang = lang;
  const body = new MiniNode('body', doc);
  const appEl = new MiniNode('div', doc);
  appEl.id = 'app';
  const routeHost = new MiniNode('main', doc);
  routeHost.id = 'ui-route-host';
  appEl.append(routeHost);
  body.append(appEl);
  doc.documentElement = root;
  doc.body = body;
  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  return { doc, appEl, routeHost };
}

test('Evidence tab renders pinpoint scoring reasons separately with unverified badge and clickable sourceAddress even when engine evidence is empty', async () => {
  setupDom('ja');
  const navigated = [];
  const targetAddr = 0x10004000n;
  const sourceAddr = 0x10001200n;
  const app = {
    analysisEpoch: 5,
    store: { get: k => k === 'fileInfo' ? { name:'game.bin' } : k === 'sliceIndex' ? 0 : null },
    pinpointEvidence: {
      get: (addrKey) => (addrKey === targetAddr.toString() ? {
        address: targetAddr, binaryId:'game', sliceIndex:0,
        goalId: 'hp',
        query: 'HPを減らす',
        rank: 1,
        score: 88,
        epoch: 5,
        reasons: [
          {
            kind: 'store',
            text: '状態フィールドへの書き込み',
            sourceAddress: sourceAddr,
            hop: 2,
            weight: 42,
          },
        ],
      } : null),
    },
    analysisQueries: {
      snapshot: async () => ({ binaryId:'game', analysisEpoch: 5 }),
      evidence: async () => ({ value: [], completeness: 'complete', page: { next: null } }),
    },
  };
  const router = {
    current: null,
    onRoute: () => ({ root: globalThis.document.createElement('div') }),
    navigate: (p) => { navigated.push(p); return true; },
  };
  installCanonicalProductEvidence(app, { router, actions: null });

  const view = router.onRoute({
    route: { id: 'function' },
    params: { address: targetAddr.toString(), tab: 'evidence' },
    fullPath: `/function/${targetAddr.toString()}/evidence`,
  }, {});
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(view.root.querySelector('.ui-empty-state'), null, 'must not show empty state when pinpoint reasons exist');
  const section = view.root.querySelector('.ui-pinpoint-evidence-section');
  assert.ok(section, 'must render pinpoint evidence section');
  assert.ok(section.textContent.includes('目的検索の採点理由（推定）'));
  assert.ok(section.textContent.includes('hop 2'));
  assert.equal(section.querySelector('.ui-pinpoint-stale-note'), null, 'epoch matches so must not show stale note');

  const badge = section.querySelector('.evidence-badge');
  assert.ok(badge);
  assert.equal(badge.dataset.evidence, 'unverified', 'pinpoint reasons must always have unverified badge');

  const srcBtn = section.querySelector('.ui-pinpoint-source-addr');
  assert.ok(srcBtn, 'must render clickable sourceAddress button');
  srcBtn.click();
  assert.equal(navigated.at(-1), `/code/${sourceAddr.toString()}`);
  view.dispose();
});

test('Evidence tab shows stale notice when pinpoint entry epoch is older than current analysis epoch', async () => {
  setupDom('ja');
  const targetAddr = 0x2000n;
  const app = {
    analysisEpoch: 7,
    store: { get: k => k === 'fileInfo' ? { name:'game.bin' } : k === 'sliceIndex' ? 0 : null },
    pinpointEvidence: {
      get: () => ({
        address: targetAddr, binaryId:'game', sliceIndex:0,
        goalId: null,
        query: '攻撃力',
        rank: 2,
        score: 50,
        epoch: 3,
        reasons: [{ kind: 'string-ref', text: '文字列参照', sourceAddress: null, hop: 0, weight: 10 }],
      }),
    },
    analysisQueries: {
      snapshot: async () => ({ binaryId:'game', analysisEpoch: 7 }),
      evidence: async () => ({ value: [{ title: 'engine-ev', verdict: 'likely' }], completeness: 'complete', page: { next: null } }),
    },
  };
  const router = { current: null, onRoute: () => ({ root: globalThis.document.createElement('div') }), navigate: () => true };
  installCanonicalProductEvidence(app, { router, actions: null });

  const view = router.onRoute({
    route: { id: 'function' },
    params: { address: targetAddr.toString(), tab: 'evidence' },
    fullPath: `/function/${targetAddr.toString()}/evidence`,
  }, {});
  await new Promise((r) => setTimeout(r, 20));

  const stale = view.root.querySelector('.ui-pinpoint-stale-note');
  assert.ok(stale, 'must render stale notice when entry.epoch < current epoch');
  assert.ok(stale.textContent.includes('古い検索結果'));
  view.dispose();
});

test('Evidence tab renders standard empty state when both engine evidence and pinpoint entry are absent', async () => {
  setupDom('ja');
  const targetAddr = 0x3000n;
  const app = {
    analysisEpoch: 1,
    store: { get: (k) => (k === 'fileInfo' ? { name: 'game.bin' } : null) },
    analysisQueries: {
      snapshot: async () => ({ analysisEpoch: 1 }),
      evidence: async () => ({ value: [], completeness: 'complete', page: { next: null } }),
    },
  };
  const router = { current: null, onRoute: () => ({ root: globalThis.document.createElement('div') }), navigate: () => true };
  installCanonicalProductEvidence(app, { router, actions: null });

  const view = router.onRoute({
    route: { id: 'function' },
    params: { address: targetAddr.toString(), tab: 'evidence' },
    fullPath: `/function/${targetAddr.toString()}/evidence`,
  }, {});
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(view.root.querySelector('.ui-empty-state'), 'must render empty state when both are empty');
  assert.equal(view.root.querySelector('.ui-pinpoint-evidence-section'), null);
  view.dispose();
});

// REG-DEVICE-EVIDENCE-11: opening main directly on arm64.elf returns
// evidence-store-unavailable. The route must explain how a goal gets linked
// to this function, even when there are some independent evidence rows.
for (const [lang, reason, rows] of [
  ['en', 'evidence-store-unavailable', []],
  ['ja', 'invalid-function-range', []],
  ['en', null, [{ title: 'Function boundary', verdict: 'unverified' }]],
]) {
  test(`Standalone Evidence explains goal search and links to Investigate (${lang}, ${reason || 'rows'})`, async () => {
    setupDom(lang);
    const navigated = [];
    const app = {
      store: { get: k => k === 'fileInfo' ? { name: 'arm64.elf' } : null },
      analysisQueries: {
        snapshot: async () => ({ analysisEpoch: 1 }),
        evidence: async (_, query) => {
          assert.equal(query.functionId, 4096n);
          return { value: rows, completeness: 'partial', status: { reason }, page: { next: null } };
        },
      },
    };
    const router = { current: null, onRoute: () => null, navigate: path => navigated.push(path) };
    installCanonicalProductEvidence(app, { router, actions: null });
    const view = router.onRoute({
      route: { id: 'function' }, params: { address: '4096', tab: 'evidence' },
      fullPath: '/function/4096/evidence',
    });
    await new Promise(resolve => setImmediate(resolve));
    const panel = view.root.querySelector('.ui-workspace-content');
    assert.match(panel.textContent, lang === 'ja' ? /目的.*候補.*根拠/ : /goal.*candidate.*Evidence/i);
    assert.equal(panel.querySelector('.ui-pinpoint-evidence-section'), null);
    if (rows.length) {
      assert.match(panel.textContent, /Function boundary/);
      assert.ok(panel.querySelector('.ui-partial-note'));
    } else {
      assert.ok(panel.querySelector('.ui-empty-state'));
      assert.equal(panel.querySelector('.evidence-badge'), null);
    }
    const investigate = panel.querySelector('.ui-evidence-investigate');
    assert.ok(investigate);
    investigate.click();
    assert.equal(navigated.at(-1), '/investigate');
    if (reason === 'invalid-function-range') {
      panel.querySelector('.ui-evidence-code').click();
      assert.equal(navigated.at(-1), '/code/4096');
    }
    view.dispose();
  });
}

const fixtureAddress = 0x1000n;
const inferenceTitle = 'Function name inferred by signature matching';

function mountNameEvidence(symbols, getEvidence, analyzeFunction = undefined) {
  setupDom('en');
  const store = { get: k => k === 'fileInfo' ? { binaryId:'fixture-signature-evidence' } : null };
  const analysisQueries = new AnalysisQueryAPI(createAppAnalysisQueryAdapter({ store, symbols, getEvidence, analyzeFunction }));
  const app = {
    store,
    analysisQueries,
    symbols: {
      nameAt: address => symbols.nameAt(address), // shared navigation label, not evidence
      nameEvidence() { assert.fail('Evidence rendering must not read live symbol provenance'); },
    },
  };
  const router = { onRoute:() => ({}), navigate:() => true };
  installCanonicalProductEvidence(app, { router, actions:null });
  const view = router.onRoute({
    route:{ id:'function' }, params:{ address:'4096', tab:'evidence' }, fullPath:'/function/4096/evidence',
  }, {});
  return { analysisQueries, view };
}

for (const [source, libraryName, upstream] of [
  ['hexsig', 'Fixture Library', null],
  ['hexsig-masked', 'Masked Fixture Library', [{ id:'fixture-call', detail:'Reference from caller', verdict:'confirmed' }]],
  ['hexsig-struct', null, []],
]) {
  test('snapshot Evidence renders one unverified signature suggestion: ' + source, async () => {
    const symbols = new SymbolIndex();
    assert.equal(symbols.addNames([{ addr:fixtureAddress, name:'fixture_symbol' }], {
      source, confirmed:false, confidence:1, libName:libraryName,
      // Conflicting metadata must not promote an inferred name to verified.
      verdict:'confirmed',
    }), 1);
    const { analysisQueries, view } = mountNameEvidence(symbols, async () => upstream);
    const snapshot = await analysisQueries.snapshot();
    const result = await analysisQueries.evidence(snapshot, { functionId:fixtureAddress }, { offset:0, limit:1 });
    const [name] = result.value;
    assert.deepEqual(name.nameInference, { method:'signature-match', libraryName });
    assert.equal(name.kind, 'function-name');
    assert.equal(name.verdict, 'unverified');
    assert.equal(name.detail, 'fixture_symbol');
    assert.ok(Object.isFrozen(name.nameInference));

    await new Promise(resolve => setImmediate(resolve));
    const panel = view.root.querySelector('.ui-workspace-content');
    assert.equal(panel.textContent.split(inferenceTitle).length, 2);
    assert.match(panel.textContent, /fixture_symbol/);
    assert.equal(panel.querySelector('.ui-empty-state'), null);
    if (libraryName) assert.ok(panel.textContent.includes(libraryName));
    assert.equal(panel.querySelector('.evidence-badge').dataset.evidence, 'unverified');
    if (upstream?.length) assert.match(panel.textContent, /Reference from caller/);
    view.dispose();
  });
}

test('snapshot Evidence does not attribute a separate engine row or user rename to a signature match', async () => {
  const symbols = new SymbolIndex();
  symbols.addNames([{ addr:fixtureAddress, name:'replaced_guess' }], {
    source:'hexsig', confirmed:false, libName:'Old Guess Library',
  });
  symbols.rename(fixtureAddress, 'user_fixture_name');
  const { analysisQueries, view } = mountNameEvidence(symbols, async () => [
    { id:'metadata-lookalike', kind:'function-name', source:'hexsig', detail:'Independent evidence', verdict:'confirmed',
      nameInference:{ method:'signature-match', libraryName:'Untrusted provider field' } },
  ]);
  const snapshot = await analysisQueries.snapshot();
  const result = await analysisQueries.evidence(snapshot, { functionId:fixtureAddress });
  assert.ok(result.value.every(row => row.nameInference == null));
  assert.equal(result.value[0].source, 'user');
  assert.equal(result.value[1].verdict, 'confirmed');

  await new Promise(resolve => setImmediate(resolve));
  const panel = view.root.querySelector('.ui-workspace-content');
  assert.match(panel.textContent, /user_fixture_name/);
  assert.match(panel.textContent, /Independent evidence/);
  assert.ok(!panel.textContent.includes(inferenceTitle));
  assert.ok(!panel.textContent.includes('Old Guess Library'));
  assert.ok(!panel.textContent.includes('Untrusted provider field'));
  view.dispose();
});

test('Evidence retries a stale snapshot and displays newly arrived name and analysis evidence together', async () => {
  const symbols = new SymbolIndex();
  let signalStarted, releaseOld;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const firstResult = new Promise(resolve => { releaseOld = resolve; });
  let calls = 0;
  const { view } = mountNameEvidence(symbols, async () => {
    if (++calls === 1) {
      signalStarted();
      await firstResult;
      return [{ id:'obsolete', detail:'Obsolete result' }];
    }
    return [{ id:'fresh', detail:'New call evidence', verdict:'supported' }];
  });
  await started;
  symbols.addNames([{ addr:fixtureAddress, name:'arrived_guess' }], {
    source:'hexsig', confirmed:false, libName:'New Fixture Library',
  });
  releaseOld();
  await new Promise(resolve => setImmediate(resolve));
  const panel = view.root.querySelector('.ui-workspace-content');
  assert.equal(calls, 2, 'one stale query and one fresh query');
  assert.equal(panel.textContent.split(inferenceTitle).length, 2);
  assert.match(panel.textContent, /New Fixture Library/);
  assert.match(panel.textContent, /New call evidence/);
  assert.doesNotMatch(panel.textContent, /Obsolete result/);
  view.dispose();
});

import { renderProductResultsRoute } from '../../js/ui/product-results.js';
import { createAnalysisSnapshot } from '../../js/analysis/query/snapshot.js';
import { lang, setLang, t as translate } from '../../js/i18n.js';
import { wrapHardenedRoutes } from '../../js/ui/product-hardened.js';
import { createProductSurfaceQueries } from '../../js/analysis/query/product-surface.js';
import { createPinpointEvidenceStore, recordPinpointEvidence } from '../../js/analysis/pinpoint-evidence-store.js';
import { collectReport } from '../../js/ui/investigation-report.js';
import { showFileInfo } from '../../js/ui/panels/file.js';
import { closeAllSheets } from '../../js/ui.js';
import { Store } from '../../js/state.js';

const rendered = () => new Promise(resolve => setImmediate(resolve));

function showEvidence(app) {
  const router = { onRoute() {}, navigate() {} };
  installCanonicalProductEvidence(app, { router });
  return router.onRoute({ route: { id:'function' }, params:{ address:'4096', tab:'evidence' } });
}

for (const [locale, unknown] of [['en', 'Unknown'], ['ja', '不明']]) {
  test('REG-RESULT-GAPS preserves partial evidence and distinguishes missing hops from zero ' + locale, async () => {
    setupDom(locale);
    const app = {
      store: new Store(),
      analysisQueries: {
        snapshot: async () => ({ snapshotId:'a', binaryId:'fixture', analysisEpoch:1 }),
        evidence: async (_, query, page) => page.offset === 0
          ? { value:[{ title:'Function boundary', address:' ', verdict:'unverified' }], completeness:'partial', page:{ next:1 } }
          : { value:[{ title:'Zero', address:0n, verdict:'confirmed' }], completeness:'complete', page:{ next:null } },
      },
      pinpointEvidence: createPinpointEvidenceStore(),
    };
    app.store.set({ fileInfo:{ name:'fixture' }, sliceIndex:0 });
    app.pinpointEvidence.record({ address:4096n, binaryId:'fixture', sliceIndex:0, epoch:1, reasons:[{ kind:'store' }, { kind:'store', hop:0 }] });
    const view = showEvidence(app);
    await rendered();
    const rows = view.root.querySelectorAll('.ui-list-row');
    assert.ok(view.root.querySelector('.ui-partial-note')?.textContent.includes(unknown));
    assert.ok(rows[0].textContent.includes(unknown));
    assert.doesNotMatch(rows[0].textContent, /0x0/);
    assert.equal(rows[0].querySelector('.evidence-badge').dataset.certainty, 'unknown');
    assert.equal(rows[1].querySelector('.evidence-badge').dataset.certainty, 'confirmed');
    assert.match(rows[1].textContent, /0x0/);
    assert.doesNotMatch(rows[2].textContent, /hop 0/);
    assert.ok(rows[2].textContent.includes(unknown));
    assert.match(rows[3].textContent, /hop 0/);
    view.dispose();
  });

  test('REG-RESULT-GAPS avoids empty negatives and synthetic confidence in finding details ' + locale, async t => {
    setupDom(locale);
    const previous = lang();
    t.after(() => setLang(previous));
    setLang(locale);
    const snapshot = createAnalysisSnapshot({ binaryId:'results', analysisEpoch:1 });
    const report = { truncated:true, findings:[] };
    const app = { analysisQueries:{ snapshot:async () => snapshot }, autoReport:{ report } };
    const open = id => renderProductResultsRoute(app, {}, { route:{ id:id ? 'finding' : 'results' }, params:{ id } });
    for (const id of [null, 'missing']) {
      const view = open(id);
      await rendered();
      assert.ok(view.root.textContent.includes(unknown));
      assert.doesNotMatch(view.root.textContent, /No analysis results yet|Finding not found|まだ解析結果がありません|結果が見つかりません/);
      view.dispose();
    }
    report.structuralLeads = [{ structuralOnly:true, addr:10n, reasons:[] }];
    report.findings.push({ id:'real', verdict:'confirmed', confidence:0, addr:0n });
    const lead = open('structure-0'), real = open('real');
    await rendered();
    assert.equal(lead.root.querySelector('.evidence-badge').dataset.certainty, 'unknown');
    assert.ok(lead.root.querySelector('.ui-list-row-meta').textContent.includes(unknown));
    assert.doesNotMatch(lead.root.textContent, /0\.00/);
    assert.equal(real.root.querySelector('.evidence-badge').dataset.certainty, 'confirmed');
    assert.match(real.root.textContent, /0\.00/);
    lead.dispose();
    real.dispose();
  });
}

test('REG-RESULT-SWITCH a stale second page clears earlier claims and saved length', async () => {
  setupDom('en');
  let snapshot = createAnalysisSnapshot({ binaryId:'a' });
  const app = {
    analysisQueries:{ snapshot: async () => snapshot },
    autoReport:{ report:{ findings:Array.from({ length:81 }, (_, i) => ({ title:'old binary ' + i })) } },
  };
  const view = renderProductResultsRoute(app, {}, { route:{ id:'results' } });
  await rendered();
  assert.match(view.root.textContent, /old binary/);
  snapshot = createAnalysisSnapshot({ binaryId:'b' });
  view.root.querySelector('.ui-secondary-action').click();
  await rendered();
  assert.doesNotMatch(view.root.textContent, /old binary/);
  assert.equal(view.getState().loaded, 0);
  assert.ok(view.root.querySelector('.ui-error-state'));
  view.dispose();
});

test('REG-RESULT-SWITCH file changes invalidate mounted and pending Evidence views', async () => {
  setupDom('en');
  for (const pending of [true, false]) {
    const store = new Store();
    store.set({ fileInfo:{ name:'a' } });
    const { promise, resolve } = Promise.withResolvers();
    const app = { store, analysisQueries:{ snapshot:async () => ({}), evidence:() => promise } };
    const view = showEvidence(app);
    await rendered();
    if (pending) store.set({ fileInfo:{ name:'b' } });
    resolve({ value:[{ title:'previous file' }], completeness:'complete', page:{ next:null } });
    await rendered();
    if (!pending) {
      assert.match(view.root.textContent, /previous file/);
      store.set({ sliceIndex:1 });
    }
    assert.doesNotMatch(view.root.textContent, /previous file/);
    assert.match(view.root.textContent, /Unknown/);
    view.dispose();
    assert.equal(store.listeners.size, 0);
  }
});

test('REG-RESULT-GAPS indirect assembly calls keep operands and never link blanks to 0x0', async t => {
  const { createAssemblyPane } = await import('../../js/ui/assembly-pane.js');
  const prior = globalThis.ResizeObserver;
  t.after(() => {
    if (prior === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = prior;
  });
  for (const [locale, unknown] of [['en','Unknown'], ['ja','不明']]) {
    const { doc } = setupDom(locale);
    doc.createDocumentFragment = () => doc.createElement('fragment');
    let load;
    globalThis.ResizeObserver = class {
      constructor(fn) { this.fn = fn; }
      observe(node) { if (node.classList.contains('ui-asm-pane')) load = this.fn; }
      disconnect() {}
    };
    const targets = [];
    const pane = createAssemblyPane({
      text:(j, e) => locale === 'ja' ? j : e,
      load:async () => [
        { address:' ', mnemonic:'bad' },
        { address:4n, mnemonic:'blr', operands:'x8', isCall:true, callTarget:' ' },
        { address:8n, mnemonic:'bl', operands:'0', isCall:true, callTarget:0n },
        { address:12n, mnemonic:'ret' },
      ],
      nameAt:() => null, onOpenTarget:address => targets.push(address),
      onClose() {}, onOpenCode() {}, onSelect() {},
    });
    pane.root.offsetWidth = 500;
    load();
    await rendered();
    const rows = pane.root.querySelectorAll('.ui-asm-row');
    assert.equal(rows.length, 3);
    assert.ok(rows[0].textContent.includes(unknown));
    assert.match(rows[0].textContent, /x8/);
    assert.equal(rows[0].querySelector('.asm-target'), null);
    rows[1].querySelector('.asm-target').click();
    assert.deepEqual(targets, [0n]);
    assert.ok(!rows[2].textContent.includes(unknown));
    pane.destroy();
  }
});

function hardenedFixture(locale) {
  setupDom(locale);
  const store = new Store();
  store.set({ fileInfo:{ binaryId:'a' }, sliceIndex:0, symbolsReady:true });
  const snapshot = createAnalysisSnapshot({ binaryId:'a', analysisEpoch:1 });
  const app = { store, autoReport:{ report:{ findings:[] } }, analysisQueries:{ snapshot:async () => snapshot } };
  const router = { onRoute(){ assert.fail('route bypassed the hardened wrapper'); }, navigate() {} };
  wrapHardenedRoutes(app, { router });
  const open = async (id, params = {}) => {
    const view = router.onRoute({ route:{ id }, params });
    await rendered();
    return view;
  };
  return { app, open, snapshot, router };
}

for (const [locale, unknown] of [['en', 'Unknown'], ['ja', '不明']]) {
  test('REG-RESULT-HARDENED incomplete Results and missing Finding stay unknown ' + locale, async () => {
    const { app, open } = hardenedFixture(locale);
    for (const flags of [{ truncated:true }, { status:'failed' }, { complete:false }, { partial:true }, { completeness:'partial' }]) {
      app.autoReport.report = { ...flags, findings:[] };
      for (const id of ['results', 'finding']) {
        const view = await open(id, id === 'finding' ? { id:'missing' } : {});
        const title = view.root.querySelector('.ui-state-title');
        assert.ok(title?.textContent.includes(unknown), view.root.textContent);
        assert.equal(title.parentElement.dataset.certainty, 'unknown');
        assert.doesNotMatch(view.root.textContent, /No matches|Finding not found|該当する結果はありません|結果が見つかりません/);
        view.dispose();
      }
    }
    app.autoReport.report = { findings:[] };
    const view = await open('results');
    assert.match(view.root.textContent, /No matches|該当する結果はありません/);
    view.dispose();
  });

  test('REG-RESULT-HARDENED list and detail badges reflect producer verdicts ' + locale, async () => {
    const { app, open } = hardenedFixture(locale);
    app.autoReport.report = { truncated:true, findings:[
      { id:'maybe', title:'Unresolved' }, { id:'likely', verdict:'supported' }, { id:'known', verdict:'confirmed' },
    ] };
    const results = await open('results');
    const badges = results.root.querySelectorAll('.evidence-badge');
    assert.deepEqual(badges.map(b => b.dataset.certainty), ['unknown', 'inferred', 'confirmed']);
    assert.equal(badges[0].textContent, unknown);
    assert.equal(badges[0].getAttribute('aria-label'), unknown);
    assert.ok(results.root.querySelector('.ui-partial-note').textContent.includes(unknown));
    results.dispose();
    const detail = await open('finding', { id:'maybe' });
    const badge = detail.root.querySelector('.evidence-badge');
    assert.equal(badge.textContent, unknown);
    assert.equal(badge.dataset.certainty, 'unknown');
    detail.dispose();
  });

  test('PR #10239 confirmed finding retains partial report warning ' + locale, async () => {
    const { app, open } = hardenedFixture(locale);
    for (const flags of [{ truncated:true }, { completeness:'partial' }, {}]) {
      app.autoReport.report = { ...flags, findings:[{ id:'known', verdict:'confirmed' }] };
      const view = await open('finding', { id:'known' });
      const detail = view.root.querySelector('.ui-finding-detail');
      assert.equal(detail.querySelector('.evidence-badge').dataset.certainty, 'confirmed');
      const notice = view.root.querySelector('.ui-partial-note');
      if (flags.truncated || flags.completeness === 'partial') {
        assert.equal(notice?.dataset.certainty, 'unknown');
        assert.ok(notice.textContent.includes(unknown));
        assert.equal(notice.parentElement, detail.parentElement);
      } else assert.equal(notice, null);
      view.dispose();
    }
  });

  test('REG-RESULT-HARDENED overview preserves absent and measured zero confidence ' + locale, async () => {
    const { app, open, snapshot } = hardenedFixture(locale);
    for (const record of [null, {}, { confidence:null }, { confidence:0 }, { confidence:0.4 }, { confidence:'0' }]) {
      app.recognition = { records:record ? [{ address:4096n, ...record }] : [] };
      const result = await createProductSurfaceQueries(app).classification(snapshot, 4096n);
      const measured = typeof record?.confidence === 'number';
      assert.equal(result.value.confidence, record?.confidence === '0' ? 0 : record?.confidence ?? null);
      const view = await open('function', { address:'4096', tab:'overview' });
      const confidence = view.root.querySelector('.ui-role-reasons')?.querySelector('span');
      assert.ok(confidence, view.root.textContent);
      // PR #10283: UNKNOWN still describes the evidence and score, including
      // when no base classification paragraph exists (no MutationObserver here).
      const note = view.root.querySelectorAll('.ui-note').find(node => node.querySelector('.ui-role-reasons'));
      const button = note.querySelector('.ui-note-button');
      const popover = note.querySelector('.ui-note-popover');
      assert.equal(button.getAttribute('aria-controls'), popover.id);
      const reasons = popover.querySelector('.ui-role-reasons');
      assert.ok(reasons.id);
      assert.equal(reasons.querySelector('span'), confidence);
      const descriptions = record ? [reasons, popover.querySelector('p')] : [reasons];
      assert.equal(button.getAttribute('aria-describedby'), descriptions.map(node => node.id).join(' '));
      assert.equal(confidence.dataset.certainty, measured ? 'confirmed' : 'unknown');
      assert.ok(confidence.textContent.endsWith(measured ? record.confidence * 100 + '%' : unknown));
      view.dispose();
    }
  });

  test('REG-RESULT-HARDENED File Info reserves no-symbols hint for confirmed zero ' + locale, t => {
    const { app } = hardenedFixture(locale);
    const previous = lang();
    t.after(() => { closeAllSheets(); setLang(previous); });
    setLang(locale);
    app.currentSlice = () => ({ info:{}, size:20n });
    for (const [symbols, ready, expected] of [[null,true,unknown], [{ symbolCount:0 },false,unknown], [{ symbolCount:0 },true,'0'], [{ symbolCount:3 },true,'3']]) {
      app.symbols = symbols;
      app.store.set({ symbolsReady:ready });
      showFileInfo(app);
      const sheet = document.body.querySelector('.sheet');
      const row = sheet.querySelectorAll('.kv-row').find(node => node.querySelector('.k').textContent === translate('l5.counts.symbolTableFunctions'));
      assert.equal(row.querySelector('.v').textContent, expected);
      assert.equal(row.dataset.certainty, expected === unknown ? 'unknown' : 'confirmed');
      assert.equal(sheet.textContent.includes(translate('functions.hintNoSymbols')), expected === '0');
      closeAllSheets();
    }
  });
}

test('REG-RESULT-HARDENED claims and export agree on incomplete report flags', async () => {
  const { app, snapshot } = hardenedFixture('en');
  for (const flags of [{ status:'failed' }, { partial:true }, { complete:false }, { completeness:'partial' }, { status:'timed-out' }, { stats:{ capped:true } }, {}]) {
    app.autoReport.report = { ...flags, findings:[] };
    const result = await createProductSurfaceQueries(app).claims(snapshot);
    const partial = collectReport(app).partialFindings;
    assert.equal(partial, Object.keys(flags).length > 0);
    assert.equal(result.completeness, partial ? 'partial' : 'complete');
    assert.equal(result.page.total, partial ? null : 0);
  }
});

test('REG-RESULT-HARDENED producer and store preserve unknown hop distances', () => {
  const store = createPinpointEvidenceStore();
  for (const hop of [undefined, null, false, '', '0', -1, 0.5, NaN, Infinity, 0, 2]) {
    const expected = hop === 0 || hop === 2 ? hop : null;
    recordPinpointEvidence(store, { candidates:[
      { addr:1n, pinpointReasons:[{ kind:'store', hop }] },
      { addr:2n, evidence:[{ code:'fn-callee-match', detail:{ hop } }] },
      { addr:3n, evidence:[{ code:'fn-string-ref', detail:{ hop } }] },
      { addr:4n, reasons:[{ code:'store', detail:{ hop } }] },
    ] });
    assert.deepEqual(store.list().map(entry => entry.reasons[0].hop), Array(4).fill(expected));
    if (expected == null) assert.doesNotMatch(store.get(2n).reasons[0].text, /hop [01]|[01]段/);
  }
});

test('REG-RESULT-HARDENED a reopened Evidence tab cannot reuse addresses across binaries or slices', async () => {
  for (const change of ['binary', 'slice', 'epoch']) {
    const { app } = hardenedFixture('en');
    app.backend = { gen:1 };
    app.pinpointEvidence = createPinpointEvidenceStore();
    app.analysisQueries.evidence = async () => ({ completeness:'complete', value:[], page:{ next:null } });
    const router = { onRoute(){}, navigate() {} };
    installCanonicalProductEvidence(app, { router });
    app.pinpointEvidence.record({ address:4096n, epoch:1, reasons:[{ text:'Only A', sourceAddress:8192n, hop:0 }] });
    const open = () => router.onRoute({ route:{ id:'function' }, params:{ address:'4096', tab:'evidence' } });
    const first = open();
    await rendered();
    assert.match(first.root.textContent, /Only A/);
    assert.ok(first.root.querySelector('.ui-pinpoint-source-addr'));
    first.dispose();
    if (change === 'binary') app.store.set({ fileInfo:{ binaryId:'b' } });
    if (change === 'slice') app.store.set({ sliceIndex:1 });
    if (change === 'epoch') app.backend.gen++;
    app.analysisQueries.snapshot = async () => createAnalysisSnapshot({ binaryId:app.store.get('fileInfo').binaryId, analysisEpoch:app.backend.gen });
    const second = open();
    await rendered();
    assert.doesNotMatch(second.root.textContent, /Only A|0x2000/);
    assert.equal(second.root.querySelector('.ui-pinpoint-source-addr'), null);
    assert.equal(second.root.querySelector('.ui-pinpoint-reason'), null);
    second.dispose();
  }
});

test('REG-RESULT-HARDENED mounted Results and Finding discard stale counts and badges on source change', async () => {
  for (const id of ['results', 'finding']) {
    const { app, open } = hardenedFixture('en');
    app.autoReport.report = { findings:[{ id:'first', title:'Only A', verdict:'confirmed' }] };
    const view = await open(id, id === 'finding' ? { id:'first' } : {});
    assert.match(view.root.textContent, /Only A/);
    app.store.set({ sliceIndex:1 });
    assert.doesNotMatch(view.root.textContent, /Only A/);
    assert.match(view.root.textContent, /Unknown/);
    assert.equal(view.root.querySelector('.ui-result-count'), null);
    assert.equal(view.root.querySelector('.evidence-badge'), null);
    view.dispose();
    assert.equal(app.store.listeners.size, 0);
  }
});

test('REG-RESULT-HARDENED stale legacy cache cannot leak old reasons or source links on the first visit', async () => {
  const { app } = hardenedFixture('en');
  const stale = { address:4096n, epoch:0, query:'previous search', reasons:[{ text:'Only A', sourceAddress:8192n }] };
  app.analysisQueries.evidence = async () => ({ value:[], completeness:'complete', page:{ next:null } });
  for (const fields of [{}, { epoch:1, binaryId:'b' }, { epoch:1, sliceIndex:2 }]) {
    app.pinpointEvidence = new Map([['4096', { ...stale, ...fields }]]);
    const view = showEvidence(app);
    await rendered();
    assert.doesNotMatch(view.root.textContent, /Only A|previous search|0x2000/);
    assert.equal(view.root.querySelector('.ui-pinpoint-source-addr'), null);
    view.dispose();
  }
});

// Run App.selectSlice, applySlice and syncSymbolsStore. The surrounding
// persistence, navigation and viewer services are unrelated to symbol loading.
function sliceFixture(locale) {
  const fixture = hardenedFixture(locale);
  const { app, router } = fixture;
  const slice = { info:{ isArm64:true }, regions:[], size:20n };
  app.store.set({ fileInfo:{ binaryId:'a', slices:[slice] }, symbolsReady:false, patches:0, deltaRestored:null });
  Object.assign(app, {
    selectSlice:App.prototype.selectSlice, applySlice:App.prototype.applySlice,
    currentSlice:App.prototype.currentSlice, syncSymbolsStore:App.prototype.syncSymbolsStore,
    backend:{
      gen:1, binaryId:'a', advanceEpoch(){ this.gen++; },
      analyze:async () => ({ addrs:new BigUint64Array(0), names:[], funcs:new BigUint64Array(0) }),
    },
    preferredMode:'hex', viewer:{ setMode(){}, setSymbols(){} }, navigation:{ reset(){} },
    flushDeltaSave(){}, persistAnalysisSession(){}, _clearSaveError(){}, forgetSemantics(){},
    _resetDeltaReadiness(){}, clearUndoHistory(){}, _createPatchSet(){}, _renderIntegrityBanner(){},
    updateModeUI(){}, pickDefaultRegion:() => null, selectRegion(){}, _applySymbolRenames(){},
    updateChrome(){}, ensureSwift:async () => null, attachNotes:async () => null,
    restoreAnalysisSession:async () => false, sampleOpen:true, _startV6AutoAnalysis(){},
    pinpointEvidence:createPinpointEvidenceStore(),
  });
  app.analysisQueries.snapshot = async () => createAnalysisSnapshot({ binaryId:'a', analysisEpoch:app.backend.gen });
  app.analysisQueries.evidence = async () => ({ value:[], completeness:'complete', page:{ next:null } });
  installCanonicalProductEvidence(app, { router });
  return fixture;
}

function assertSymbolTableRow(app, certainty, value) {
  assert.equal(getCanonicalCounts(app).functions.symbolTableCertainty, certainty);
  showFileInfo(app);
  const sheet = document.body.querySelector('.sheet');
  const row = sheet.querySelectorAll('.kv-row').find(node => node.querySelector('.k').textContent === translate('l5.counts.symbolTableFunctions'));
  assert.equal(row.dataset.certainty, certainty);
  assert.equal(row.querySelector('.v').textContent, value);
  assert.equal(sheet.textContent.includes(translate('functions.hintNoSymbols')), certainty === 'confirmed' && value === '0');
  closeAllSheets();
}

for (const [locale, unknown] of [['en','Unknown'], ['ja','不明']]) {
  for (const id of ['results', 'finding', 'function']) {
    test('REG-RESULT-GENERATION reselecting the same slice clears mounted ' + id + ' ' + locale, async () => {
      const { app, open } = sliceFixture(locale);
      app.autoReport.report = { findings:[{ id:'previous', title:'Old finding', verdict:'confirmed' }] };
      app.pinpointEvidence.record({ address:4096n, query:'Old query', reasons:[{ text:'Old reason', sourceAddress:8192n, hop:0 }] });
      const params = id === 'function' ? { tab:'evidence', address:'4096' } : id === 'finding' ? { id:'previous' } : {};
      const view = await open(id, params);
      if (id === 'function') {
        assert.match(view.root.textContent, /Old query/);
        assert.match(view.root.textContent, /Old reason/);
        assert.ok(view.root.querySelector('.ui-pinpoint-source-addr'));
      } else assert.match(view.root.textContent, /Old finding/);
      const file = app.store.get('fileInfo');
      app.store.set({ symbolsGen:1 });
      assert.match(view.root.textContent, /Old /, 'unrelated symbol updates keep the active view');
      app.store.set({ symbolsGen:0 });
      // Symbols were already pending, so readiness need not change. The
      // invalidation must happen at the epoch transition, before applySlice.
      app.forgetSemantics = () => assert.doesNotMatch(view.root.textContent, /Old |0x0*2000/);
      const reselect = app.selectSlice(0);
      assert.equal(app.backend.gen, 2);
      assert.equal(app.store.get('fileInfo'), file);
      assert.equal(app.store.get('sliceIndex'), 0);
      assert.doesNotMatch(view.root.textContent, /Old |0x0*2000/);
      assert.ok(view.root.textContent.includes(unknown));
      assert.equal(view.root.querySelector('.ui-state-title').parentElement.dataset.certainty, 'unknown');
      assert.equal(view.root.querySelector('.ui-pinpoint-source-addr'), null);
      assert.equal(view.root.querySelector('.ui-result-count'), null);
      await reselect;
      await app.analysisResumeReady;
      assert.doesNotMatch(view.root.textContent, /Old |0x0*2000/);
      view.dispose();
      assert.equal(app.store.listeners.size, 0);
    });
  }

  test('REG-RESULT-GENERATION unbound and incomplete legacy cache identities never expose evidence ' + locale, async () => {
    const { app, open } = sliceFixture(locale);
    const legacy = { epoch:1, address:4096n, query:'Old query', reasons:[{ text:'Old reason', sourceAddress:8192n }] };
    for (const fields of [{}, { binaryId:'a' }, { sliceIndex:0 }, { binaryId:'', sliceIndex:0 },
      { binaryId:'a', sliceIndex:'0' }, { binaryId:'a', sliceIndex:null }]) {
      app.pinpointEvidence = new Map([['4096', { ...legacy, ...fields }]]);
      const view = await open('function', { address:'4096', tab:'evidence' });
      assert.doesNotMatch(view.root.textContent, /Old |0x0*2000/);
      assert.equal(view.root.querySelector('.ui-pinpoint-reason'), null);
      assert.equal(view.root.querySelector('.ui-pinpoint-source-addr'), null);
      view.dispose();
    }
  });

  test('REG-RESULT-GENERATION File Info distinguishes failed and successfully empty symbol reads ' + locale, async t => {
    const { app } = sliceFixture(locale);
    const previous = lang();
    t.after(() => { closeAllSheets(); setLang(previous); });
    setLang(locale);
    const readEmpty = app.backend.analyze;
    for (const failed of [false, true, false]) {
      app.backend.analyze = failed ? async () => { throw new Error('symbols unavailable'); } : readEmpty;
      await app.selectSlice(0);
      await app.analysisResumeReady;
      assert.equal(await app.analysisBaseSymbolsReady, !failed);
      assert.equal(app.store.get('symbolsReady'), true, 'loading has settled');
      assertSymbolTableRow(app, failed ? 'unknown' : 'confirmed', failed ? unknown : '0');
    }
  });
}

test('REG-RESULT-GENERATION an old symbol read cannot confirm a failed replacement at the same slice', async () => {
  const { app } = sliceFixture('en');
  const old = Promise.withResolvers();
  app.backend.analyze = () => old.promise;
  await app.selectSlice(0);
  const previous = app.analysisBaseSymbolsReady;
  app.backend.analyze = async () => { throw new Error('failed replacement'); };
  await app.selectSlice(0);
  await app.analysisResumeReady;
  old.resolve({ addrs:[], names:[], funcs:[] });
  assert.equal(await previous, false);
  assert.equal(getCanonicalCounts(app).functions.symbolTableCertainty, 'unknown');
});

test('REG-RESULT-GENERATION missing or malformed symbol transport cannot establish a loaded empty table', async () => {
  const { app } = sliceFixture('en');
  for (const result of [{ funcs:[] }, { addrs:[4096n], names:[], funcs:[] }]) {
    app.backend.analyze = async () => result;
    await app.selectSlice(0);
    await app.analysisResumeReady;
    assert.equal(getCanonicalCounts(app).functions.symbolTableCertainty, 'unknown');
  }
});

// REG-RESULT-SYMTAB (#8835): one LC_SYMTAB in a thin arm64 Mach-O.
// The malformed table starts at EOF and claims a 16-byte nlist_64.
// The control has zero entries with both table offsets inside the slice.
function machOSymbolBytes(outOfRange, capStarts) {
  const bytes = new Uint8Array(256);
  const view = new DataView(bytes.buffer);
  const header = [0xfeedfacf, 0x0100000c, 0, 2, capStarts ? 3 : 1, capStarts ? 112 : 24, 0, 0];
  const symtab = [2, 24, outOfRange ? bytes.length : 160, outOfRange ? 1 : 0, 176, 1];
  [...header, ...symtab].forEach((word, i) => view.setUint32(i * 4, word, true));
  if (capStarts) {
    // Valid __TEXT mapping, but LC_FUNCTION_STARTS points past this slice.
    view.setUint32(56, 0x19, true);
    view.setUint32(60, 72, true);
    bytes.set(new TextEncoder().encode('__TEXT'), 64);
    view.setBigUint64(80, 0x100000000n, true);
    view.setBigUint64(88, 4096n, true);
    view.setBigUint64(104, BigInt(bytes.length), true);
    [0x26, 16, bytes.length, 2].forEach((word, i) => view.setUint32(128 + i * 4, word, true));
  }
  return bytes;
}

function elfSymbolTable(size) {
  const bytes = makeElf64Fixture();
  // Section 3 is .dynsym. Keep just STN_UNDEF or all three 24-byte records,
  // optionally followed by a single trailing byte (incomplete final record).
  new DataView(bytes.buffer).setBigUint64(0x280 + 3 * 64 + 32, BigInt(size), true);
  return bytes;
}

for (const [locale, unknown] of [['en', 'Unknown'], ['ja', '不明']]) {
  test('PR #10239 File Info distinguishes missing PE COFF symbols from a stripped file ' + locale, async t => {
    const { app } = sliceFixture(locale);
    const previous = lang();
    t.after(() => { closeAllSheets(); setLang(previous); });
    setLang(locale);
    for (const count of [0, 1]) {
      const bytes = makePe64Fixture();
      const view = new DataView(bytes.buffer);
      const coff = 0x84, imports = coff + 20 + 112 + 8;
      view.setBigUint64(imports, 0n, true); // Remove the ExitProcess import.
      view.setUint32(coff + 8, 0, true);
      view.setUint32(coff + 12, count, true);
      const image = await openBinarySource(bytes);
      const result = analysisFromBinaryImage(image);
      assert.equal(result.symbolCount, 0);
      assert.equal(image.metadata.peMetadata.reasons.includes('coff:symbol-table-missing'), count === 1);
      if (count) assert.equal(result.symbolTruth.complete, false);
      app.backend.analyze = async () => result;
      await app.selectSlice(0);
      await app.analysisResumeReady;
      assert.equal(await app.analysisBaseSymbolsReady, true);
      assert.equal(app.symbolTableLoaded, count === 0);
      assertSymbolTableRow(app, count ? 'unknown' : 'confirmed', count ? unknown : '0');
    }
  });

  test('PR #10239 File Info distinguishes partial ELF tables from confirmed counts ' + locale, async t => {
    const { app } = sliceFixture(locale);
    const previous = lang();
    t.after(() => { closeAllSheets(); setLang(previous); });
    setLang(locale);
    for (const [size, count, complete] of [[73, 1, false], [25, 0, false], [24, 0, true], [72, 1, true]]) {
      const image = await openBinarySource(elfSymbolTable(size));
      assert.equal(image.metadata.elfMetadata.complete, complete);
      const result = analysisFromBinaryImage(image);
      assert.equal(result.symbolCount, count);
      app.backend.analyze = async () => result;
      await app.selectSlice(0);
      await app.analysisResumeReady;
      assert.equal(await app.analysisBaseSymbolsReady, true);
      assert.equal(app.symbolTableLoaded, complete);
      assertSymbolTableRow(app, complete ? 'confirmed' : 'unknown', complete ? String(count) : unknown);
      assert.equal(result.symbolTruth.complete, complete);
      if (!complete) assert.ok(result.symbolTruth.reasons.some(reason => reason.includes('symbols:3:trailing-bytes')));
    }
  });
}

test('PR #10239 an ELF unwind cap alone does not invalidate the symbol table', async () => {
  const image = await openBinarySource(elfSymbolTable(24));
  const budget = image.metadata.elfMetadata;
  budget.complete = false;
  budget.reasons.push('budget:eh-frame-function:objects');
  assert.equal(analysisFromBinaryImage(image).symbolTruth.complete, true);
  budget.reasons.push('symbols:3:source-cache-budget');
  assert.equal(analysisFromBinaryImage(image).symbolTruth.complete, false);
});

test('PR #10239 an incomplete PE COFF table cannot certify the remaining import count', async () => {
  const bytes = makePe64Fixture();
  const view = new DataView(bytes.buffer);
  view.setUint32(0x84 + 8, bytes.length - 1, true);
  view.setUint32(0x84 + 12, 1, true);
  const image = await openBinarySource(bytes);
  assert.ok(image.metadata.peMetadata.reasons.includes('coff:symbol-table-span'));
  const result = analysisFromBinaryImage(image);
  assert.deepEqual(result.names, ['ExitProcess']);
  assert.equal(result.symbolTruth.complete, false);
});

test('PR #10239 Backend invalidates v2 ELF artifacts without symbol coverage', async t => {
  const bytes = elfSymbolTable(25);
  const normalized = analysisFromBinaryImage(await openBinarySource(bytes));
  const runtime = new ArtifactAnalysisOrchestrator({
    store:new ArtifactStore({ backend:new MemoryArtifactBackend({ reason:'elf-symbol-coverage-regression' }) }),
  });
  const backend = new Backend({ artifactOrchestrator:runtime, analysisRoute:BACKEND_DEFAULT_ANALYSIS_ROUTE });
  t.after(() => backend.dispose());
  backend.file = new File([bytes], 'partial.elf');
  backend.formatId = 'elf';
  backend.platformInfo = { capability:{ architecture:'x86_64' } };
  let calls = 0;
  backend.platformWorker = {
    postMessage({ t:operation, id, epoch }) {
      assert.equal(operation, 'analyze');
      calls++;
      queueMicrotask(() => this.onmessage({ data:{ t:'ok', id, epoch, result:structuredClone(normalized) } }));
    },
    terminate() {},
  };
  const v2 = { producerVersion:'hex-current-backend-analysis-v2' };
  const descriptor = backend._analysisArtifactDescriptor(0, { ...v2, binaryId:await backend.ensureBinaryId() });
  await runtime.request({ descriptor, completeness:'complete', produce:async () => ({ ...normalized, symbolTruth:null }) });
  assert.equal((await backend.analyze(0, v2)).symbolTruth, null);
  assert.equal(calls, 0);
  for (const warm of [false, true]) {
    const result = await backend.analyze(0);
    assert.equal(calls, 1);
    assert.equal(result.symbolTruth.complete, false);
    assert.equal(runtime.stats().warmReuses, warm ? 2 : 1);
  }
});

async function readMachOSymbols(outOfRange, capStarts) {
  const bytes = machOSymbolBytes(outOfRange, capStarts);
  const backend = new NodeBackend();
  const file = new File([bytes], 'symbol-table.macho');
  const info = await backend.open(file);
  assert.equal(info.slices[0].info.symtab.valid, !outOfRange);
  // Exercise the same legacy + platform merge as Backend's hybrid Mach-O path.
  const legacy = await backend.analyze(0);
  const image = await parseMachOSource(new MemoryByteSource(bytes));
  if (capStarts) {
    assert.equal(image.metadata.functionStarts.complete, false);
    assert.equal(image.metadata.machoMetadata.complete, false, 'retain #3765 aggregate coverage');
    assert.ok(image.metadata.machoMetadata.reasons.includes('function-starts-invalid-payload'));
  }
  const normalized = analysisFromBinaryImage(image);
  const result = mergeMachOAnalysisResults(await augmentAnalysisResultWithChainedImports(file, 0, legacy), normalized);
  assert.equal(result.capped, outOfRange || capStarts);
  assert.equal(result.functionDiscovery.capped, capStarts);
  assert.equal(result.symbolsCapped, outOfRange);
  assert.equal(result.addrs.length, 0);
  assert.equal(result.names.length, 0);
  return { info, result, file, legacy, normalized };
}

for (const [locale, unknown] of [['en', 'Unknown'], ['ja', '不明']]) {
  for (const capStarts of [false, true]) {
    test('REG-RESULT-SYMTAB File Info distinguishes invalid and empty Mach-O symbols, capped starts=' + capStarts + ' ' + locale, async t => {
      const { app } = sliceFixture(locale);
      const previous = lang();
      t.after(() => { closeAllSheets(); setLang(previous); });
      setLang(locale);
      for (const outOfRange of [true, false]) {
        const { info, result } = await readMachOSymbols(outOfRange, capStarts);
        app.store.set({ fileInfo:info });
        app.backend.analyze = async () => result;
        await app.selectSlice(0);
        await app.analysisResumeReady;
        assert.equal(await app.analysisBaseSymbolsReady, true);
        assert.equal(app.symbolTableLoaded, !outOfRange);
        assert.equal(result.symbolTruth.complete, !outOfRange);
        assert.equal(app.symbols.functionDiscovery.capped, capStarts);
        assert.equal(app.symbols.capped, outOfRange);
        assertSymbolTableRow(app, outOfRange ? 'unknown' : 'confirmed', outOfRange ? unknown : '0');
      }
    });
  }
}

for (const locale of ['en', 'ja']) {
  test('REG-RESULT-SYMTAB Backend replaces stale v1 symbol truth and reuses the corrected artifact ' + locale, async t => {
    const { app } = sliceFixture(locale);
    const previous = lang();
    const { info, file, legacy, normalized, result } = await readMachOSymbols(false, true);
    const runtime = new ArtifactAnalysisOrchestrator({
      store:new ArtifactStore({ backend:new MemoryArtifactBackend({ reason:'symbol-coverage-regression' }) }),
    });
    const backend = new Backend({ artifactOrchestrator:runtime, analysisRoute:BACKEND_DEFAULT_ANALYSIS_ROUTE });
    t.after(() => { backend.dispose(); closeAllSheets(); setLang(previous); });
    setLang(locale);
    backend.file = file;
    backend.formatId = 'macho';
    backend.legacyInfo = info;
    backend.platformInfo = { normalizedDyldTruth:true, capability:{ architecture:'arm64' } };
    const calls = [];
    const port = (name, payload) => ({
      postMessage({ t:operation, id, epoch }) {
        assert.equal(operation, 'analyze');
        calls.push(name);
        queueMicrotask(() => this.onmessage({ data:{ t:'ok', id, epoch, result:structuredClone(payload) } }));
      },
      terminate() {},
    });
    backend.legacyWorker = port('legacy', legacy);
    backend.platformWorker = port('platform', normalized);

    // A pre-fix artifact was fully published even though it misclassified
    // the invalid function-start stream as missing symbol evidence.
    const v1 = { producerVersion:'hex-current-backend-analysis-v1' };
    const descriptor = backend._analysisArtifactDescriptor(0, { ...v1, binaryId:await backend.ensureBinaryId() });
    await runtime.request({
      descriptor, completeness:'complete',
      produce:async () => ({ ...result, symbolTruth:{ ...result.symbolTruth, complete:false,
        reasons:['metadata-budget:incomplete', 'metadata-budget:function-starts-invalid-payload'] } }),
    });
    assert.equal((await backend.analyze(0, v1)).symbolTruth.complete, false);
    assert.deepEqual(calls, [], 'the old artifact is a real cache hit');

    app.store.set({ fileInfo:info });
    app.backend.analyze = index => backend.analyze(index);
    for (const warm of [false, true]) {
      await app.selectSlice(0);
      await app.analysisResumeReady;
      assert.equal(await app.analysisBaseSymbolsReady, true);
      assert.deepEqual(calls, ['legacy', 'platform'], 'only the first default request runs both workers');
      assert.equal(runtime.stats().warmReuses, warm ? 2 : 1);
      assert.equal(app.symbols.symbolTruth.complete, true);
      assertSymbolTableRow(app, 'confirmed', '0');
    }
  });
}

test('REG-RESULT-SYMTAB a source cache miss confined to function starts preserves symbol coverage', () => {
  const bytes = machOSymbolBytes(false, true);
  // The two function-start bytes are in bounds but absent from the cache.
  const sparse = new SparseByteBuffer(bytes.length + 2);
  sparse.add(0n, bytes);
  const image = parseMachO(sparse, { cacheBudgetExhausted:true });
  assert.equal(image.metadata.functionStarts.complete, false);
  assert.equal(image.metadata.functionStarts.partialReason, 'source-cache-budget');
  assert.equal(machoSymbolTruth(image).complete, true);
  assert.equal(image.metadata.machoMetadata.complete, false);
});

test('REG-RESULT-SYMTAB partial function starts never mask incomplete normalized symbols or dyld metadata', () => {
  const image = parseMachO(machOSymbolBytes(false, true));
  const { metadata } = image;
  const truth = updates => machoSymbolTruth({ format:'macho', metadata:{ ...metadata, ...updates } });
  assert.equal(truth({}).complete, true);
  assert.equal(truth({ loadCommands:0 }).complete, false);
  assert.equal(truth({ exportTrie:{ complete:false } }).complete, false);
  assert.equal(truth({ chainedFixups:{ complete:true, importsComplete:false } }).complete, false);
  assert.equal(truth({ dyldBindings:{ lazy:{ complete:false } } }).complete, false);
  assert.equal(truth({ machoMetadata:{ complete:false, reasons:['budget:function-start-record:records'] } }).complete, false);
  const damaged = parseMachO(machOSymbolBytes(true, true));
  assert.ok(machoSymbolTruth(damaged).reasons.includes('metadata-budget:symbol-table-truncated'));
});

test('REG-RESULT-SYMTAB incomplete symbol metadata cannot establish zero even when transport succeeded', async () => {
  const { app } = sliceFixture('en');
  const empty = await app.backend.analyze();
  for (const flags of [
    { truncated:true }, { complete:false }, { completeness:{ complete:false } }, { completeness:'partial' },
    { symbolsComplete:false }, { symbolTruth:{ complete:true, capped:true } },
    { capped:true }, { symbolsCapped:true }, { symbolsCapped:false, symbolTruth:{ complete:false } },
    { symbolTruth:{ complete:false, reasons:['normalized-macho-analysis-unavailable'] } },
    { symbolTruth:{ complete:true, symbolsComplete:false } },
  ]) {
    app.backend.analyze = async () => ({ ...empty, ...flags });
    await app.selectSlice(0);
    await app.analysisResumeReady;
    assert.equal(app.symbolTableLoaded, false, JSON.stringify(flags));
    assert.equal(getCanonicalCounts(app).functions.symbolTableCertainty, 'unknown');
  }
  app.backend.analyze = async () => ({ ...empty, symbolTruth:{ complete:true }, functionDiscovery:{ complete:false } });
  await app.selectSlice(0);
  await app.analysisResumeReady;
  assert.equal(getCanonicalCounts(app).functions.symbolTableCertainty, 'confirmed', 'function discovery is independent');
  for (const flags of [{ capped:true }, { symbolTruth:{ complete:false } }]) {
    app.symbols = new SymbolIndex({ ...empty, ...flags });
    assert.equal(getCanonicalCounts(app).functions.symbolTableCertainty, 'unknown', 'a restored index carries its own coverage');
  }
  app.symbols = new SymbolIndex({ capped:true, addrs:[4096n], names:['seen'] });
  const counts = getCanonicalCounts(app).functions;
  assert.equal(counts.symbolTable, 1, 'keep observed entries when the total is unknown');
  assert.equal(counts.symbolTableCertainty, 'unknown');
});

test('#10239 incomplete PE imports do not certify zero symbols', async () => {
  const bytes = makePe64Fixture();
  new DataView(bytes.buffer).setUint32(0x98 + 112 + 12, 0x900, true);
  const image = await openBinarySource(bytes);
  assert.ok(image.metadata.peMetadata.reasons.includes('imports-partial'));
  assert.equal(analysisFromBinaryImage(image).symbolTruth?.complete, false);
});

test('#10239 ELF relocation and section diagnostics are independent of symbols', async () => {
  const image = await openBinarySource(elfSymbolTable(24));
  const budget = image.metadata.elfMetadata;
  budget.complete = false;
  budget.reasons.push('relocations:1:target-span', 'dynamic-section:4:entry-size');
  assert.equal(analysisFromBinaryImage(image).symbolTruth.complete, true);
  budget.reasons.push('symbols:3:trailing-bytes');
  assert.equal(analysisFromBinaryImage(image).symbolTruth.complete, false);
});

test('#10239 complete final evidence page clears only pagination status', async () => {
  setupDom('en');
  const app = { store:new Store(), analysisQueries:{
    snapshot:async () => ({ snapshotId:'a', binaryId:'fixture', analysisEpoch:1 }),
    evidence:async (_, query, page) => page.offset === 0
      ? { value:[{ title:'First' }], completeness:'partial', status:{ reason:'upstream-evidence-pagination' }, page:{ next:1 } }
      : { value:[{ title:'Last' }], completeness:'complete', page:{ next:null, total:2 } },
  }};
  app.store.set({ fileInfo:{ name:'fixture' }, sliceIndex:0 });
  const view = showEvidence(app);
  await rendered();
  assert.equal(view.root.querySelectorAll('.ui-list-row').length, 2);
  assert.equal(view.root.querySelector('.ui-partial-note'), null);
});

test('#10239 production adapter returns all 101 evidence rows without an unknown total', async () => {
  const rows = Array.from({length:101}, (_,i) => ({id:'row'+i, title:'Row '+i, verdict:'confirmed'}));
  const { view } = mountNameEvidence(new SymbolIndex(), async () => rows, async () => ({ evidence:[] }));
  await rendered();
  assert.equal(view.root.querySelectorAll('.ui-list-row').length, 101);
  assert.ok(!view.root.querySelector('.ui-partial-note'));
});

// REG-EVIDENCE-RAW-CODES / REG-EVIDENCE-AUTO-ROW / REG-EVIDENCE-LAYOUT: for
// sub_100025110 of bainary-test-small this tab read "スコア 37.849999999999994",
// "calls-match: calls-match · 段数不明" and "根拠 1 不明", outside the tab's margins.
test('Evidence tab says what each row means instead of printing codes', async () => {
  setLang('ja'); setupDom('ja');
  const address = 0x100025110n;
  const reasons = extractCandidateReasons({ reasons: [
    { code:'calls-match', points:8, detail:{ to:0x1000255bcn } },
    { code:'called-by-match', points:8, detail:{ from:0x100030000n, fromName:'addExp' } },
    { code:'string-ref', points:9, detail:{ text:'exp' } },
    { code:'unlisted-code', points:1 },
  ] });
  const app = {
    analysisEpoch:5,
    store:{ get:k => k === 'fileInfo' ? { name:'game.bin' } : k === 'sliceIndex' ? 0 : null },
    pinpointEvidence:{ get:() => ({ address, binaryId:'game', sliceIndex:0, query:'経験値', rank:1, score:37.849999999999994, epoch:5, reasons }) },
    analysisQueries:{
      snapshot:async () => ({ binaryId:'game', analysisEpoch:5 }),
      evidence:async () => ({ value:[
        { addr:address, why:'goal', goal:'exp', goalLabel:'経験値', updates:[{}, {}], compares:[{}, {}, {}, {}], strings:['exp_gain', {text:'noise\0scoreTotal\0tail', term:'score'}], instructions:70 },
      ], completeness:'complete', page:{ next:null } }),
    },
  };
  const router = { current:null, onRoute:() => null, navigate:() => true };
  installCanonicalProductEvidence(app, { router, actions:null });
  const view = router.onRoute({ route:{ id:'function' }, params:{ address:address.toString(), tab:'evidence' }, fullPath:'/function/1/evidence' }, {});
  await new Promise(r => setTimeout(r, 20));
  const panel = view.root.querySelector('.ui-workspace-content'), shown = panel.textContent;
  assert.match(shown, /スコア 37\.8(?!\d)/);
  assert.doesNotMatch(shown, /calls-match|called-by-match|string-ref|段数不明|根拠 1/);
  assert.match(shown, /sub_1000255BC/);
  assert.match(shown, /addExp/);
  assert.match(shown, /unlisted-code/, 'an unknown code is still shown rather than dropped');
  assert.match(shown, /「経験値」の候補/);
  assert.match(shown, /「scoreTotal」/);
  assert.doesNotMatch(shown, /noise|tail/);
  assert.match(shown, /書き換える所 2 か所(?!以上).*比べる所 4 か所以上.*「exp_gain」/);
  assert.deepEqual(panel.children.map(n => n.className), ['ui-stack']);
  assert.equal(panel.querySelector('.ui-pinpoint-reason').querySelector('.evidence-badge').dataset.evidence, 'unverified');
  view.dispose();
});
