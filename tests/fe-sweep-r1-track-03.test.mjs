import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ProductRouter } from '../js/ui/router.js';
import { ROUTES } from '../js/ui/registry.js';
import { VirtualList, listRow, uiButton } from '../js/ui/primitives.js';
import { openDataOrXrefTarget, safeNonNegativeBigInt, syncRouteNavigation } from '../js/ui/product-base.js';
import { renderProductResultsRoute } from '../js/ui/product-results.js';
import { installCanonicalProductEvidence } from '../js/ui/product-evidence-hardened.js';
import { wrapHardenedRoutes } from '../js/ui/product-hardened.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';

class MiniClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...names) { for (const n of names) if (n) this.set.add(n); this._sync(); }
  remove(...names) { for (const n of names) this.set.delete(n); this._sync(); }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.set.add(name); else this.set.delete(name);
    this._sync();
    return next;
  }
  contains(name) { return this.set.has(name); }
  _sync() { this.el._className = [...this.set].join(' '); }
}

class MiniStyle {
  constructor() { this.props = new Map(); }
  setProperty(k, v) { this.props.set(k, String(v)); }
  getPropertyValue(k) { return this.props.get(k) || ''; }
}

class MiniNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.parentElement = null;
    this.childNodes = [];
    this.attrs = new Map();
    this.dataset = {};
    this.style = new MiniStyle();
    this.classList = new MiniClassList(this);
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.tabIndex = -1;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.clientHeight = 480;
    this.clientWidth = 360;
    this.scrollWidth = 360;
    this._text = '';
    this._className = '';
    this.id = '';
  }
  get className() { return this._className; }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
    this._className = [...this.classList.set].join(' ');
  }
  get children() { return this.childNodes.filter((n) => n instanceof MiniNode); }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] || null; }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get textContent() {
    if (!this.childNodes.length) return this._text;
    return this.childNodes.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v) {
    this.childNodes = [];
    this._text = String(v ?? '');
  }
  setAttribute(k, v) {
    const val = String(v);
    this.attrs.set(k, val);
    if (k === 'id') this.id = val;
    if (k === 'tabindex') this.tabIndex = Number(val);
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      if (typeof node === 'string') { this.childNodes.push(node); continue; }
      if (node._isFragment) {
        const kids = [...node.childNodes];
        node.childNodes = [];
        for (const k of kids) this.append(k);
        continue;
      }
      if (node.parentElement) {
        const idx = node.parentElement.childNodes.indexOf(node);
        if (idx >= 0) node.parentElement.childNodes.splice(idx, 1);
      }
      node.parentElement = this;
      this.childNodes.push(node);
    }
  }
  prepend(...nodes) {
    const prev = [...this.childNodes];
    this.childNodes = [];
    this.append(...nodes);
    for (const p of prev) {
      if (p instanceof MiniNode) p.parentElement = this;
      this.childNodes.push(p);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) {
      if (c instanceof MiniNode) {
        if (this.ownerDocument.activeElement && (this.ownerDocument.activeElement === c || c.contains(this.ownerDocument.activeElement))) {
          this.ownerDocument.activeElement = this.ownerDocument.body;
        }
        c.parentElement = null;
      }
    }
    this.childNodes = [];
    this.append(...nodes);
  }
  insertBefore(node, ref) {
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) { this.append(node); return node; }
    node.parentElement = this;
    this.childNodes.splice(idx, 0, node);
    return node;
  }
  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.childNodes.indexOf(this);
    if (idx >= 0) parent.childNodes.splice(idx, 1);
    this.parentElement = null;
  }
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  matches(sel) {
    return sel.split(',').some((part) => {
      const s = part.trim();
      if (!s) return false;
      if (s === 'button') return this.tagName === 'BUTTON';
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      if (s.startsWith('#')) return this.id === s.slice(1);
      const attrExact = /^\[([^=\]]+)="([^"]*)"\]$/.exec(s);
      if (attrExact) {
        const [, k, v] = attrExact;
        if (k === 'data-virtual-index') return this.dataset.virtualIndex === v;
        return this.getAttribute(k) === v;
      }
      const attrPres = /^\[([^\]]+)\]$/.exec(s);
      if (attrPres) {
        const k = attrPres[1];
        if (k === 'data-virtual-index') return this.dataset.virtualIndex != null;
        if (k === 'tabindex') return this.tabIndex >= 0 || this.attrs.has('tabindex');
        return this.attrs.has(k);
      }
      return this.tagName === s.toUpperCase();
    });
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn) {
    let arr = this.listeners.get(type);
    if (!arr) { arr = []; this.listeners.set(type, arr); }
    arr.push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const arr = [...(this.listeners.get(ev.type) || [])];
    for (const fn of arr) fn(ev);
  }
  click() {
    this.dispatchEvent({ type: 'click', target: this, currentTarget: this, stopPropagation() {}, preventDefault() {} });
  }
  focus() { this.ownerDocument.activeElement = this; }
  getBoundingClientRect() { return { top: 0, left: 0, bottom: 40, right: 100, width: 100, height: 40 }; }
}

function withFakeEnv(fn) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHistory = globalThis.history;
  const prevRaf = globalThis.requestAnimationFrame;

  const doc = {
    title: '',
    activeElement: null,
    createElement(tag) { return new MiniNode(tag, doc); },
    createDocumentFragment() {
      const f = new MiniNode('#fragment', doc);
      f._isFragment = true;
      return f;
    },
    getElementById(id) { return doc.body.querySelector(`#${id}`); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new MiniNode('html', doc);
  doc.body = new MiniNode('body', doc);
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;

  const winListeners = new Map();
  const entries = [{ state: null, url: 'https://hex.test/#/code' }];
  let idx = 0;

  const loc = {
    get href() { return entries[idx].url; },
    get hash() {
      const u = entries[idx].url;
      const i = u.indexOf('#');
      return i >= 0 ? u.slice(i) : '';
    },
    set hash(v) {
      const base = entries[idx].url.split('#')[0];
      const h = String(v).startsWith('#') ? String(v) : '#' + String(v);
      entries.splice(idx + 1);
      entries.push({ state: null, url: base + h });
      idx = entries.length - 1;
    },
  };

  const hist = {
    get state() { return entries[idx].state; },
    replaceState(state, _title, url) {
      entries[idx] = { state, url: String(url || entries[idx].url) };
    },
    pushState(state, _title, url) {
      entries.splice(idx + 1);
      entries.push({ state, url: String(url || entries[idx].url) });
      idx = entries.length - 1;
    },
    back() {
      if (idx > 0) { idx -= 1; win.dispatch('popstate'); }
    },
    forward() {
      if (idx + 1 < entries.length) { idx += 1; win.dispatch('popstate'); }
    },
  };

  const win = {
    location: loc,
    history: hist,
    addEventListener(type, fn) {
      let arr = winListeners.get(type);
      if (!arr) { arr = []; winListeners.set(type, arr); }
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type) {
      for (const fn of [...(winListeners.get(type) || [])]) fn({ type });
    },
  };

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.history = hist;
  globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };

  const restore = () => {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.history = prevHistory;
    globalThis.requestAnimationFrame = prevRaf;
  };

  try {
    const res = fn({ doc, win, hist, loc, entries });
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('[T3-01] external hash navigation updates router depth, canBack, stack, and history.state', () => {
  withFakeEnv(({ win, hist, loc }) => {
    const visited = [];
    const router = new ProductRouter(ROUTES, {
      defaultPath: '/code',
      onRoute: (route) => { visited.push(route.fullPath); return {}; },
    });
    router.start();
    assert.equal(router.depth, 0);
    assert.equal(router.canBack(), false);

    // Simulate user editing address bar hash -> browser pushes null state and fires popstate + hashchange.
    loc.hash = '#/settings';
    win.dispatch('popstate');
    win.dispatch('hashchange');

    assert.equal(router.current.fullPath, '/settings');
    assert.equal(router.depth, 1);
    assert.equal(router.canBack(), true);
    assert.equal(router.backLabel(), '/code');
    assert.equal(hist.state?.hexUi, true);
    assert.equal(hist.state?.depth, 1);
    assert.deepEqual(visited, ['/code', '/settings']);
    router.stop();
  });
});

test('[T3-02] synchronous re-entrant navigate inside onRoute is not overwritten by outer _render', () => {
  withFakeEnv(() => {
    let outerDisposed = false;
    let outerSignal = null;
    const router = new ProductRouter(ROUTES, {
      defaultPath: '/code',
      onRoute: (route, ctx) => {
        if (route.fullPath === '/investigate') {
          outerSignal = ctx.signal;
          router.navigate('/settings', { replace: true });
          return { dispose: () => { outerDisposed = true; } };
        }
        return { id: route.fullPath };
      },
    });
    router.start();
    router.navigate('/investigate');

    assert.equal(router.current.fullPath, '/settings');
    assert.equal(router.view.id, '/settings');
    assert.equal(outerDisposed, true);
    assert.equal(outerSignal.aborted, true);
    router.stop();
  });
});

test('[T3-03] safeNonNegativeBigInt rejects negative and blank/whitespace addresses', () => {
  assert.equal(safeNonNegativeBigInt('0'), 0n);
  assert.equal(safeNonNegativeBigInt('0x1000'), 0x1000n);
  assert.equal(safeNonNegativeBigInt(4096), 4096n);
  assert.equal(safeNonNegativeBigInt(0xffffffffffffffffn), 0xffffffffffffffffn);
  assert.equal(safeNonNegativeBigInt('-1'), null);
  assert.equal(safeNonNegativeBigInt(-16), null);
  assert.equal(safeNonNegativeBigInt(-1n), null);
  assert.equal(safeNonNegativeBigInt(''), null);
  assert.equal(safeNonNegativeBigInt('   '), null);
  assert.equal(safeNonNegativeBigInt('not-an-addr'), null);
});

test('[T3-08] A string address with one reference opens the real referencing instruction', async () => {
  const requests = [];
  const routes = [];
  const app = {
    store: { get() { return null; } },
    analysisQueries: {
      async snapshot() { return { snapshotId: 'fixture' }; },
      async xrefs(snapshot, address, page) {
        requests.push([snapshot.snapshotId, address, page]);
        return { value: [{ site: 0x1004n, caller: 0x1000n }], page: { next: null, total: 1 } };
      },
    },
  };
  const router = { navigate(path) { routes.push(path); return true; } };
  assert.equal(await openDataOrXrefTarget(app, router, 'not an address'), false);
  assert.deepEqual(requests, []);
  assert.equal(await openDataOrXrefTarget(app, router, 0x2000n), true);
  assert.deepEqual(requests, [['fixture', 0x2000n, { offset: 0, limit: 2 }]]);
  assert.deepEqual(routes, ['/function/4096/pseudocode?addr=4100']);
});

test('[T3-05 & T3-06] VirtualList preserves button semantics via listitem wrapper and restores child button focus', () => {
  withFakeEnv(({ doc }) => {
    const items = Array.from({ length: 100 }, (_, i) => ({ id: i, title: `fn_${i}` }));
    const vl = new VirtualList({
      items,
      rowHeight: 60,
      overscan: 2,
      renderRow: (item) => {
        const star = uiButton('☆', { cls: 'ui-row-star', onClick: () => {} });
        return listRow({ title: item.title, action: star, onClick: () => {} });
      },
    });
    doc.body.append(vl.root);

    const firstWrapper = vl.window.children[0];
    assert.equal(firstWrapper.getAttribute('role'), 'listitem');
    assert.equal(firstWrapper.dataset.virtualIndex, '0');
    assert.equal(firstWrapper.firstElementChild.getAttribute('role'), 'button', 'inner interactive row must keep role="button"');

    // Focus the child star button inside row 2, then trigger re-render (e.g. slight scroll shifting window).
    const row2Wrapper = vl.window.querySelector('[data-virtual-index="2"]');
    const starBtn = row2Wrapper.querySelector('.ui-row-star');
    starBtn.focus();
    assert.equal(doc.activeElement, starBtn);

    vl.root.scrollTop = 180; // shifts first/last while keeping index 2 in overscan
    vl.render();

    assert.notEqual(doc.activeElement, doc.body, 'focus must not fall back to document.body');
    assert.equal(doc.activeElement.classList.contains('ui-row-star'), true);
    assert.equal(doc.activeElement.closest('[data-virtual-index]').dataset.virtualIndex, '2');
    vl.dispose();
  });
});

test('[T3-09 & T3-10] product-results avoids NaN confidence and preserves VirtualList scrollTop across Load more & restoreState', async () => {
  await withFakeEnv(async ({ doc }) => {
    const allClaims = Array.from({ length: 160 }, (_, i) => ({
      claimId: `c-${i}`,
      title: `Claim ${i}`,
      verdict: 'likely',
      confidence: i === 0 ? 'high' : 0.85,
      address: 0x1000 + i * 4,
      snapshotId: 'snap-1',
    }));

    const snap = createAnalysisSnapshot({ binaryId: 'bin-1', sliceIndex: 0, generation: 1 });
    for (const c of allClaims) c.snapshotId = snap.snapshotId;
    const app = {
      autoReport: {
        snapshotId: snap.snapshotId,
        report: { snapshotId: snap.snapshotId, findings: allClaims },
      },
      analysisQueries: {
        async snapshot() { return snap; },
      },
    };
    const router = { navigate() { return true; } };

    // T3-09: non-numeric confidence must not render "confidence NaN"
    const detailView = renderProductResultsRoute(app, router, { route: { id: 'finding' }, params: { id: 'c-0' } });
    doc.body.append(detailView.root);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(detailView.root.textContent.includes('NaN'), false);
    detailView.dispose();

    // T3-10: Load more preserves scrollTop on VirtualList and getState/restoreState round-trip
    const listView = renderProductResultsRoute(app, router, { route: { id: 'results' }, params: {} });
    doc.body.append(listView.root);
    await new Promise((r) => setTimeout(r, 10));
    // Click "Load more" to cross >80 items into VirtualList
    const loadMoreBtn = listView.root.querySelector('.ui-secondary-action');
    assert.ok(loadMoreBtn);
    loadMoreBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    const vlistEl = listView.root.querySelector('.ui-virtual-list');
    assert.ok(vlistEl, 'VirtualList should be active for >80 claims');
    vlistEl.scrollTop = 420;
    const saved = listView.getState();
    assert.equal(saved.virtual.scrollTop, 420);

    // Restore state on a fresh list view
    const listView2 = renderProductResultsRoute(app, router, { route: { id: 'results' }, params: {} }, { restoredState: saved });
    doc.body.append(listView2.root);
    await new Promise((r) => setTimeout(r, 10));
    listView2.root.querySelector('.ui-secondary-action')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(listView2.root.querySelector('.ui-virtual-list').scrollTop, 420);

    listView.dispose();
    listView2.dispose();
  });
});

test('[T3-11, T3-12, T3-13] product-evidence-hardened guards unbound binary, invalid pagination, and disposed async writes', async () => {
  await withFakeEnv(async ({ doc }) => {
    const appEl = doc.createElement('div');
    appEl.id = 'app';
    const routeHost = doc.createElement('main');
    routeHost.id = 'ui-route-host';
    appEl.append(routeHost);
    doc.body.append(appEl);

    let fileLoaded = false;
    let evidenceCalls = 0;
    let resolveDeferred = null;
    const app = {
      store: { get(k) { return k === 'fileInfo' ? (fileLoaded ? { name: 'bin' } : null) : null; } },
      analysisQueries: {
        async snapshot() { return { snapshotId: 's1' }; },
        async evidence(_snap, _q, page) {
          evidenceCalls += 1;
          if (resolveDeferred) {
            await new Promise((r) => { resolveDeferred = r; });
          }
          // Return regressive page.next = 0 to test T3-12 infinite loop guard.
          return {
            value: [{ title: `ev-${evidenceCalls}`, verdict: 'confirmed' }],
            completeness: 'complete',
            page: { next: page.offset === 0 ? 1 : 0 },
          };
        },
      },
    };
    const router = {
      current: null,
      onRoute: () => ({ root: doc.createElement('div') }),
      navigate: () => true,
    };
    installCanonicalProductEvidence(app, { router, actions: null });

    // T3-13: unbound binary renders binary-unbound card instead of errorState
    const unboundView = router.onRoute({ route: { id: 'function' }, params: { address: '4096', tab: 'evidence' }, fullPath: '/function/4096/evidence' }, {});
    assert.ok(unboundView.root.querySelector('.ui-binary-unbound-card'), 'must render binary unbound card when no file is open');
    assert.equal(evidenceCalls, 0);

    // T3-03: negative address rejected
    fileLoaded = true;
    const negView = router.onRoute({ route: { id: 'function' }, params: { address: '-16', tab: 'evidence' }, fullPath: '/function/-16/evidence' }, {});
    assert.ok(negView.root.querySelector('.ui-error-state'), 'negative address must render errorState');

    // T3-12: regressive page.next (1 -> 0) terminates after 2 pages instead of looping
    const evView = router.onRoute({ route: { id: 'function' }, params: { address: '4096', tab: 'evidence' }, fullPath: '/function/4096/evidence' }, {});
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(evidenceCalls, 2, 'regressive page.next must stop pagination loop');
    evView.dispose();
  });
});

const waitFor = async (get, message) => {
  for (let i = 0; i < 100; i++) {
    const value = get();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
};

test('REG-RESULTS-STARTERS: compact classifications retain details and the action opens the full scan', async () => {
  await withFakeEnv(async ({ doc }) => {
    doc.documentElement.setAttribute('lang', 'ja');
    const root = doc.createElement('div');
    root.id = 'app';
    const host = doc.createElement('main');
    host.id = 'ui-route-host';
    root.append(host);
    doc.body.append(root);
    const snapshot = createAnalysisSnapshot({ binaryId:'starter-file', analysisEpoch:1 });
    const file = { name:'fixture' };
    let runs = 0;
    const app = {
      store:{ get:key => key === 'fileInfo' ? file : null },
      analysisQueries:{ async snapshot() { return snapshot; } },
      getAutoAnalysisState:() => ({ staged:{ goalCandidatesSummary:[
        { vaHex:'0x1000', name:'_start', goal:'entrypoint', reason:'Program entry point.' },
        { vaHex:'0x2000', name:'add', goal:'app_logic', reason:'Demangled name.' },
        { vaHex:'0x3000', name:'custom', goal:'other', reason:'Custom reason' },
      ] } }),
      openOverview() { runs++; },
    };
    let destination;
    const router = { onRoute() {}, navigate(path) { destination = path; } };
    wrapHardenedRoutes(app, { router });
    const view = router.onRoute({ route:{ id:'results' }, params:{} });
    try {
      await waitFor(() => host.querySelector('.ui-empty-state'), 'missing empty report state');
      const rows = host.querySelectorAll('.ui-list-row');
      assert.equal(rows.length, 3);
      assert.match(rows[0].textContent, /エントリポイント/);
      assert.match(rows[1].textContent, /アプリ固有の処理候補/);
      assert.doesNotMatch(rows[1].textContent, /Demangled/);
      assert.equal(rows[1].title, 'Demangled name.');
      assert.match(rows[2].textContent, /Custom reason/);
      assert.equal(host.querySelector('.ui-state-title').textContent, '全体解析の結果はまだありません');
      host.querySelector('.ui-primary-action').click();
      assert.equal(runs, 1);
      rows[1].click();
      assert.equal(destination, '/function/8192/pseudocode');
    } finally { view.dispose(); }
  });
});

const MiB = 1024 * 1024;

function openStrings(doc, sizes, strings, q = '', currentSnapshot = null, extra = {}) {
  const appEl = doc.createElement('div');
  appEl.id = 'app';
  const host = doc.createElement('main');
  host.id = 'ui-route-host';
  appEl.append(host);
  doc.body.append(appEl);
  const snapshot = createAnalysisSnapshot({ binaryId:'scan-fixture', analysisEpoch:1 });
  const regions = sizes.map((size, id) => ({
    id:String(id), section:'__cstring', vmAddr:BigInt((id + 1) * MiB), size:BigInt(size),
  }));
  const fixture = { fileInfo:{ name:'fixture' }, sliceIndex:0, regions };
  const route = new AbortController();
  const signals = new Set();
  const app = {
    ...extra,
    store:{ get:key => fixture[key] ?? extra.fixture?.[key] },
    backend:{ gen:1, strings },
    analysisQueries:{ async snapshot({ signal }) { signals.add(signal); return currentSnapshot?.() ?? snapshot; } },
  };
  const router = { onRoute() {}, navigate() {} };
  wrapHardenedRoutes(app, { router });
  const view = router.onRoute({
    route:{ id:'explorer' }, params:{ scope:'strings' }, query:new URLSearchParams({ q }),
  }, { signal:route.signal });
  return { host, view, route, signals };
}

test('#10201: an update before the next batch cannot consume the Continue click', async () => {
  await withFakeEnv(async ({ doc }) => {
    let snapshots = 0;
    let continuing = false;
    const reads = [];
    const { host, view } = openStrings(doc, Array(15).fill(MiB), async ({ regionId, maxBytes }) => {
      reads.push(regionId);
      return { complete:true, scannedBytes:maxBytes, results:[{addr:BigInt((Number(regionId)+1)*MiB),text:'row-'+regionId}] };
    }, '', () => createAnalysisSnapshot({
      binaryId:'scan-fixture', analysisEpoch:1,
      artifactVersions:{ symbolsGeneration:continuing && ++snapshots > 1 ? 1 : 0 },
    }));
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
      continuing = true;
      button.click();
      await waitFor(() => host.querySelector('.ui-complete-note'), 'stopped on the same cursor');
      assert.deepEqual(reads, Array.from({ length:15 }, (_, i) => String(i)));
    } finally { view.dispose(); }
  });
});

test('#10201: continuing Strings survives symbol updates while scanning the same 15 regions', async () => {
  await withFakeEnv(async ({ doc }) => {
    const reads = [];
    let symbolsGeneration = 0;
    const { host, view } = openStrings(doc, Array(15).fill(MiB), async ({ regionId, maxBytes }) => {
      reads.push(regionId);
      if (['4', '8', '12'].includes(regionId)) symbolsGeneration++;
      return { complete:true, scannedBytes:maxBytes, results:[{addr:BigInt((Number(regionId)+1)*MiB),text:'row-'+regionId}] };
    }, '', () => createAnalysisSnapshot({
      binaryId:'scan-fixture', analysisEpoch:1, artifactVersions:{ symbolsGeneration },
    }));
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
      button.click();
      await waitFor(() => host.querySelector('.ui-complete-note'), 'lost the scan during symbol discovery');
      assert.deepEqual(reads, Array.from({ length:15 }, (_, i) => String(i)));
    } finally { view.dispose(); }
  });
});

test('REG-STRINGS-KEEP-ROWS: progress, stop, and resume preserve visible rows and ignore stale actions', async () => {
  await withFakeEnv(async ({ doc }) => {
    let finish, cancelled = 0;
    const { host, view } = openStrings(doc, Array(15).fill(MiB), ({ regionId, maxBytes }) => {
      const reply = { complete:true, scannedBytes:maxBytes, results:[{ addr:BigInt(Number(regionId)+1)*BigInt(MiB), text:'row-'+regionId }] };
      if (regionId !== '8' || finish) return Promise.resolve(reply);
      const pending = new Promise(resolve => { finish = () => resolve(reply); });
      pending.cancel = () => { cancelled++; };
      return pending;
    });
    try {
      const start = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
      const previous = host.querySelector('.ui-virtual-list');
      assert.ok(previous);
      start.click();
      await waitFor(() => finish, 'third batch never started');
      assert.equal(previous.isConnected, true);
      assert.match(host.textContent, /row-0/);
      assert.match(host.querySelector('.ui-strings-status').textContent, /8\/15/);
      const stop = host.querySelector('.ui-scan-stop');
      stop.click();
      assert.equal(cancelled, 1);
      assert.equal(previous.isConnected, true);
      const resume = host.querySelector('.ui-status-action');
      assert.notEqual(resume, start);
      finish();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(previous.isConnected, true);
      resume.click();
      stop.click();
      await waitFor(() => host.querySelector('.ui-complete-note'), 'resume failed');
      assert.match(host.textContent, /15\/15/);
      assert.match(host.textContent, /row-14/);
      assert.equal(previous.listeners.get('scroll')?.length ?? 0, 0);
      assert.equal(cancelled, 1);
    } finally { view.dispose(); }
  });
});

test('REG-STRINGS-DRAIN: one click covers 15 regions and repeated clicks cannot restart the request', async () => {
  await withFakeEnv(async ({ doc }) => {
    const reads = [];
    const { host, view, signals } = openStrings(doc, Array(15).fill(MiB), async ({ regionId, maxBytes }) => {
      reads.push(regionId);
      const base = BigInt((Number(regionId) + 1) * MiB);
      const results = [{ addr:base, text:'region-' + regionId }];
      if (regionId === '14') {
        for (let i = 1; i <= 5000; i++) results.push({ addr:base + BigInt(i * 16), text:'extra-' + i });
      }
      return { complete:true, scannedBytes:maxBytes, results };
    });
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
      assert.deepEqual(reads, ['0','1','2','3']);
      button.click();
      button.click();
      const note = await waitFor(() => host.querySelector('.ui-complete-note'), 'one click did not cover all regions');
      assert.match(note.textContent, /5000/);
      assert.match(note.textContent, /^5,015 /, 'REG-INDEX-RESULT-COUNT: the total stands before the display limit');
      assert.deepEqual(reads, Array.from({ length:15 }, (_, i) => String(i)));
      assert.equal(signals.size, 2, 'one initial query and one continuation');
      assert.match(host.textContent, /15\/15/);
      assert.match(host.textContent, /region-14/);
      assert.equal(host.querySelector('.ui-status-action'), null);
    } finally { view.dispose(); }
  });
});

test('REG-INDEX-RESULT-COUNT: the strings index states its total, its hits and a floor while it is partial', async () => {
  const rows = ({ regionId, maxBytes }) => ({ complete:true, scannedBytes:maxBytes, results:[
    { addr:BigInt((Number(regionId) + 1) * MiB), text:'CALayer' + regionId }, { addr:BigInt((Number(regionId) + 1) * MiB + 16), text:'other' + regionId },
  ] });
  for (const [lang, query, complete, partial] of [
    ['ja', '', '30 件 · ', '8 件以上'], ['ja', 'layer', '「layer」に一致 15 件 · ', null],
    ['en', '', '30 items · ', 'at least 8 items'], ['en', 'layer', '15 matches for “layer” · ', null],
  ]) {
    await withFakeEnv(async ({ doc }) => {
      doc.documentElement.setAttribute('lang', lang);
      const { host, view } = openStrings(doc, Array(15).fill(MiB), async request => rows(request), query);
      try {
        if (partial) {
          const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
          const status = host.querySelector('.ui-strings-status');
          assert.ok(status.textContent.includes(partial), status.textContent);
          assert.equal(status.dataset.resultCount, partial);
          button.click();
        }
        const note = await waitFor(() => host.querySelector('.ui-complete-note'), 'the scan did not finish');
        assert.ok(note.textContent.startsWith(complete), note.textContent);
        assert.equal(note.dataset.resultCount, lang === 'ja' ? (query ? '15 件' : '30 件') : (query ? '15 items' : '30 items'));
      } finally { view.dispose(); }
    });
  }
});

test('REG-STRINGS-OPEN: with the engine the first rows show at once and the rest follows without a press', async () => {
  await withFakeEnv(async ({ doc }) => {
    let release;
    const rest = new Promise(resolve => { release = resolve; });
    const { host, view, signals } = openStrings(doc, Array(15).fill(MiB), async ({ regionId, maxBytes }) => {
      if (Number(regionId) >= 4) await rest;
      return { complete:true, scannedBytes:maxBytes, results:[{ addr:BigInt((Number(regionId) + 1) * MiB), text:'row-' + regionId }] };
    }, '', null, { engineOnly:true, fixture:{ architecture:'arm64e' } });
    try {
      await waitFor(() => /row-0/.test(host.textContent), 'the first rows wait for the whole file');
      assert.match(host.querySelector('.ui-strings-status').textContent, /4\/15/);
      assert.ok(host.querySelector('.ui-scan-stop'), 'the automatic continuation must remain cancellable');
      assert.ok(!host.querySelector('.ui-status-action'), 'a press would abort the scan that it asks for');
      assert.ok(!host.querySelector('.ui-complete-note'));
      release();
      await waitFor(() => host.querySelector('.ui-complete-note'), 'the scan still needs a press');
      assert.match(host.textContent, /row-14/);
      assert.equal(signals.size, 2, 'one initial query and one continuation');
    } finally { release(); view.dispose(); }
  });
});

test('REG-STRINGS-OPEN: empty first regions go on by themselves, and a failed rest can be continued', async () => {
  let broken = false;
  const open = (doc, first) => openStrings(doc, Array(15).fill(MiB), async ({ regionId, maxBytes }) => {
    const id = Number(regionId);
    if (id >= 4 && broken) throw new Error('read failed');
    return { complete:true, scannedBytes:maxBytes, results:id < first ? [] : [{ addr:BigInt((id + 1) * MiB), text:'row-' + id }] };
  }, '', null, { engineOnly:true, fixture:{ architecture:'arm64e' } });
  await withFakeEnv(async ({ doc }) => {
    const { host, view } = open(doc, 4);
    try { await waitFor(() => /row-14/.test(host.textContent), 'four empty regions stopped the scan'); } finally { view.dispose(); }
  });
  await withFakeEnv(async ({ doc }) => {
    broken = true;
    const { host, view, signals } = open(doc, 0);
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'a failed continuation left no way on');
      const before = signals.size;
      button.click();
      button.click();
      const again = await waitFor(() => host.querySelector('.ui-status-action'), 'a second failure left no way on');
      assert.equal(signals.size, before + 1, 'two presses start one scan');
      assert.match(host.textContent, /row-0/, 'the rows found so far stay');
      broken = false;
      again.click();
      await waitFor(() => /row-14/.test(host.textContent), 'the button did nothing');
    } finally { view.dispose(); }
  });
  await withFakeEnv(async ({ doc }) => {
    broken = true;
    const { host, view } = open(doc, 4);
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'empty first regions and a failure left no way on');
      broken = false;
      button.click();
      await waitFor(() => /row-14/.test(host.textContent), 'the button did nothing');
    } finally { view.dispose(); }
  });
});

test('REG-STRINGS-EMPTY: a partial scan with no hits cannot rule out a match', async () => {
  for (const lang of ['en', 'ja']) await withFakeEnv(async ({ doc }) => {
    doc.documentElement.setAttribute('lang', lang);
    const { host, view } = openStrings(doc, Array(5).fill(MiB), async ({ maxBytes }) =>
      ({ complete:true, scannedBytes:maxBytes, results:[] }));
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
      const empty = host.querySelector('.ui-empty-state');
      assert.doesNotMatch(empty.textContent, /Nothing found|見つかりません/);
      assert.match(empty.textContent, /No matches in the regions checked|確認できた範囲/);
      button.click();
      await waitFor(() => /completely scanned|完全走査済み/.test(host.textContent), 'scan did not end');
      assert.match(host.textContent, /Nothing found|見つかりません/);
    } finally { view.dispose(); }
  });
});

test('REG-STRINGS-DRAIN: a zero-hit search advances inside a single region after its automatic budget', async () => {
  await withFakeEnv(async ({ doc }) => {
    const reads = [];
    const { host, view } = openStrings(doc, [64 * MiB], async ({ maxBytes }) => {
      reads.push(maxBytes / MiB);
      return { complete:maxBytes === 64 * MiB, scannedBytes:maxBytes, results:[] };
    }, 'absent');
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing sparse continuation');
      // native.css hides direct role=status children at phone widths.
      const notice = button.closest('[role="status"]');
      assert.ok(notice && !notice.parentElement.matches('.ui-explorer-content'));
      assert.deepEqual(reads, [16,32]);
      button.click();
      await waitFor(() => reads.length === 4 && host.querySelector('.ui-empty-state'), 'zero-hit scan did not finish');
      assert.deepEqual(reads, [16,32,48,64]);
      assert.equal(host.querySelector('.ui-partial-note'), null);
      assert.match(host.textContent, /completely scanned|完全走査済み/);
    } finally { view.dispose(); }
  });
});

test('REG-STRINGS-DRAIN: a stalled prefix keeps earlier rows and discloses the unread suffix', async () => {
  await withFakeEnv(async ({ doc }) => {
    let reads = 0;
    const { host, view } = openStrings(doc, [16 * MiB], async ({ maxBytes }) => {
      reads++;
      if (reads === 1) return { complete:false, scannedBytes:maxBytes, results:[{ addr:BigInt(MiB), text:'retained' }] };
      return { complete:false, capped:true, scannedBytes:0, results:[] };
    });
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
      button.click();
      await waitFor(() => host.textContent.includes('backend-partial'), 'missing stall reason');
      assert.equal(reads, 2);
      assert.match(host.textContent, /retained/);
      assert.match(host.textContent, /0\/1/);
      assert.equal(host.querySelector('.ui-complete-note'), null);
      assert.equal(host.querySelector('.ui-status-action'), null);
    } finally { view.dispose(); }
  });
});

test('REG-STRINGS-DRAIN: a stalled A remains partial and one click reaches readable B', async () => {
  await withFakeEnv(async ({ doc }) => {
    const reads = [];
    const { host, view } = openStrings(doc, [16 * MiB, 64], async ({ regionId, maxBytes }) => {
      reads.push(regionId);
      if (regionId === '1') return { complete:true, scannedBytes:maxBytes, results:[{ addr:2n * BigInt(MiB), text:'later-region' }] };
      if (reads.length === 1) return { complete:false, scannedBytes:maxBytes, results:[] };
      return { complete:false, capped:true, scannedBytes:0, results:[] };
    });
    try {
      const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
      button.click();
      await waitFor(() => host.textContent.includes('backend-partial'), 'missing stall reason');
      assert.deepEqual(reads, ['0','0','1']);
      assert.match(host.textContent, /later-region/);
      assert.match(host.textContent, /1\/2/);
      assert.equal(host.querySelector('.ui-complete-note'), null);
      assert.equal(host.querySelector('.ui-status-action'), null);
    } finally { view.dispose(); }
  });
});

test('REG-STRINGS-DRAIN: IME candidates leave a pending scan live until composition commits', async () => {
  await withFakeEnv(async ({ doc }) => {
    let finish, cancelled = 0;
    const { host, view, signals } = openStrings(doc, [64], () => {
      const pending = new Promise(resolve => { finish = resolve; });
      pending.cancel = () => { cancelled++; };
      return pending;
    });
    try {
      await waitFor(() => finish, 'initial read never started');
      const search = host.querySelector('.ui-search-field');
      search.dispatchEvent({ type:'compositionstart' });
      search.value = '検索';
      search.dispatchEvent({ type:'input', isComposing:true });
      search.dispatchEvent({ type:'input' });
      assert.equal(cancelled, 0);
      finish({ complete:true, scannedBytes:64, results:[{ addr:BigInt(MiB), text:'before-commit' }] });
      await waitFor(() => host.textContent.includes('before-commit'), 'original scan never rendered');
      assert.equal(signals.size, 1);
      search.dispatchEvent({ type:'compositionend' });
      await waitFor(() => host.querySelector('.ui-empty-state'), 'committed text did not filter results');
      assert.equal(signals.size, 2);
    } finally { view.dispose(); }
  });
});

for (const stop of ['route', 'dispose', 'input']) {
  test('REG-STRINGS-DRAIN: ' + stop + ' cancels a later batch and stale clicks cannot resume it', async () => {
    await withFakeEnv(async ({ doc }) => {
      let reads = 0, cancelled = 0, finish;
      const { host, view, route, signals } = openStrings(doc, [16 * MiB], ({ maxBytes }) => {
        reads++;
        const reply = { complete:maxBytes === 16 * MiB, scannedBytes:maxBytes, results:[] };
        if (reads !== 3) return Promise.resolve(reply);
        const pending = new Promise(resolve => { finish = () => resolve(reply); });
        pending.cancel = () => { cancelled++; };
        return pending;
      });
      try {
        const button = await waitFor(() => host.querySelector('.ui-status-action'), 'missing continuation');
        button.click();
        await waitFor(() => finish, 'third batch never started');
        if (stop === 'route') route.abort();
        if (stop === 'dispose') view.dispose();
        if (stop === 'input') {
          const search = host.querySelector('.ui-search-field');
          search.value = 'absent';
          search.dispatchEvent({ type:'input' });
        }
        assert.equal(cancelled, 1);
        const before = host.textContent;
        finish();
        button.click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(reads, 3);
        assert.equal(signals.size, 2);
        assert.equal(host.textContent, before);
        if (stop === 'input') {
          await waitFor(() => host.querySelector('.ui-empty-state'), 'replacement query did not finish');
          assert.equal(reads, 5, 'retry the cancelled prefix then scan the last prefix');
        }
      } finally { view.dispose(); }
    });
  });
}

test('[T3-17] Canonical strings disposes detached results before loading and after failure', async () => {
  await withFakeEnv(async ({ doc }) => {
    const appEl = doc.createElement('div');
    appEl.id = 'app';
    const host = doc.createElement('main');
    host.id = 'ui-route-host';
    appEl.append(host);
    doc.body.append(appEl);

    const snapshot = createAnalysisSnapshot({ binaryId: 'strings-fixture', analysisEpoch: 1 });
    const fixture = { fileInfo: { name: 'fixture' }, sliceIndex: 0, regions: [{ id: 'text', section: '__cstring', vmAddr: 0x1000n, size: 64n }] };
    let deferSnapshot = false;
    let failSnapshot;
    const app = {
      store: { get(key) { return fixture[key] ?? null; } },
      backend: {
        gen: 1,
        strings() {
          const reply = Promise.resolve({ complete: true, scannedBytes: 64, results: [{ addr: 0x1000n, text: 'alpha' }] });
          reply.cancel = () => {};
          return reply;
        },
      },
      analysisQueries: {
        async snapshot() {
          if (deferSnapshot) return new Promise((_, reject) => { failSnapshot = reject; });
          return snapshot;
        },
      },
    };
    const router = { current: null, onRoute() {}, navigate() { return true; } };
    wrapHardenedRoutes(app, { router });
    const view = router.onRoute({ route: { id: 'explorer' }, params: { scope: 'strings' }, query: new URLSearchParams() });
    try {
      const previous = await waitFor(() => host.querySelector('.ui-virtual-list'), 'initial string results are missing');
      assert.equal(previous.listeners.get('scroll')?.length, 1);
      const search = host.querySelector('.ui-search-field');
      deferSnapshot = true;
      search.value = 'alpha';
      search.dispatchEvent({ type: 'input' });
      await waitFor(() => failSnapshot, 'replacement query did not start');
      assert.equal(previous.isConnected, false);
      assert.equal(previous.listeners.get('scroll')?.length ?? 0, 0, 'the replaced list must dispose immediately, even while the query is pending');
      failSnapshot(new Error('fixture search failure'));
      await waitFor(() => host.querySelector('.ui-error-state'), 'search failure not shown');
      assert.equal(previous.listeners.get('scroll')?.length ?? 0, 0);
      assert.equal(host.querySelector('.ui-virtual-list'), null);

      deferSnapshot = false;
      search.dispatchEvent({ type: 'input' });
      const current = await waitFor(() => host.querySelector('.ui-virtual-list'), 'rescanning did not recover');
      assert.notEqual(current, previous);
      assert.equal(current.listeners.get('scroll')?.length, 1);
    } finally {
      if (deferSnapshot) failSnapshot?.(new Error('fixture cleanup'));
      view.dispose();
    }
  });
});

test('[T3-14] syncRouteNavigation marks user navigation for all hardened routes', () => {
  let marked = 0;
  const router = {
    setCurrentLabel() {},
    _onUserNavigation() { marked += 1; },
  };
  const app = { store: { get() { return null; } } };
  syncRouteNavigation(app, router, { route: { id: 'results' }, fullPath: '/results', params: {} }, {});
  assert.equal(marked, 1);
  // Replace / history navigation or bare /code should not mark user navigation.
  syncRouteNavigation(app, router, { route: { id: 'results' }, fullPath: '/results', params: {} }, { replace: true });
  syncRouteNavigation(app, router, { route: { id: 'results' }, fullPath: '/results', params: {} }, { historyNavigation: true });
  syncRouteNavigation(app, router, { route: { id: 'code' }, fullPath: '/code', params: {} }, {});
  assert.equal(marked, 1);
});

test('[T3-04, T3-07, T3-08, T3-11, T3-15, T3-16, T3-17] targeted source invariants for product-base and product-hardened', () => {
  const baseSrc = fs.readFileSync('js/ui/product-base.js', 'utf8');
  const hardenedSrc = fs.readFileSync('js/ui/product-hardened.js', 'utf8');

  // T3-04: captureShortcut must not preventDefault during fileLoading
  assert.ok(!baseSrc.includes('if (isFileLoading(app)) { event.preventDefault(); return; }'));
  assert.ok(baseSrc.includes('if (isFileLoading(app)) return;'));

  // T3-07 & T3-08 & T3-11: product-hardened uses safeNonNegativeBigInt and checks overviewDisposed
  assert.ok(hardenedSrc.includes('const target = safeNonNegativeBigInt(claim.address);'));
  // Strings now share the data/xref resolver. Keep the address guard at
  // the row boundary and check the actual fallback destination below.
  assert.ok(hardenedSrc.includes('const bigAddr = safeNonNegativeBigInt(item.addr);'));
  assert.ok(hardenedSrc.includes('onClick:bigAddr != null ? () => { void openDataOrXrefTarget(app, router, bigAddr, { region: item.region, label: item.text }); } : null'));
  assert.ok(hardenedSrc.includes('if (overviewDisposed || signal?.aborted) return;'));
  assert.ok(hardenedSrc.includes('if (!overviewDisposed && !localController.signal.aborted && !signal?.aborted)'));

  // T3-15: stale suggestions stay visible while the replacement is loading.
  // The old selection must be cleared immediately, before the debounce.
  assert.ok(baseSrc.includes('if (!results.hidden && dropdownItems.length) markResultsStale();'));
  const stale = baseSrc.slice(baseSrc.indexOf('const markResultsStale ='), baseSrc.indexOf('const clearResultsStale ='));
  assert.ok(stale.includes('activeIndex = -1;'));
  assert.ok(stale.includes("results.dataset.stale = 'true';"));
  assert.ok(stale.includes("row.setAttribute('aria-selected', 'false')"));
  assert.ok(stale.includes("input.removeAttribute('aria-activedescendant');"));
  assert.match(baseSrc, /input\.addEventListener\('input', \(\) => \{[\s\S]{0,700}markResultsStale\(\);/);
  assert.match(baseSrc, /const markResultsStale = \(\) => \{[\s\S]{0,600}input\.removeAttribute\('aria-activedescendant'\);/);
  assert.match(baseSrc, /if \(resultsAreStale\(\)\) \{\s*clearTimeout\(dropdownTimer\);\s*void refreshDropdown\(\);\s*return;/);

  // T3-16: onLanguageChanged re-renders unbound /code/:address deep link
  assert.ok(baseSrc.includes('const isUnboundCodeDeepLink ='));

  // T3-17: renderExplorer disposes virtual list before loadingState/errorState
  assert.ok(baseSrc.includes("virtual?.dispose(); virtual = null;\n      content.replaceChildren(loadingState(text('索引を検索しています…'"));
  assert.ok(baseSrc.includes("virtual?.dispose(); virtual = null;\n      const loadingEl = loadingState(text('文字列を集めています…', 'Collecting strings…'));\n      content.replaceChildren(loadingEl);"));
});

test('[T3-08] an unreferenced mapped string opens its exact address, including zero', async () => {
  for (const vmAddr of [0n, 0x20000000000001n]) {
    const paths = [];
    const router = { navigate(path) { paths.push(path); return true; } };
    const region = { vmAddr, size: 16n };
    await openDataOrXrefTarget({}, router, vmAddr, { region, label: 'sample' });
    assert.deepEqual(paths, ['/code/' + vmAddr.toString()]);
    await openDataOrXrefTarget({}, router, safeNonNegativeBigInt('-1'), { region });
    assert.equal(paths.length, 1);
  }
});

test('REG-CLAIM-PREFIX: a complete report over the display limit needs a known count and no rerun', async () => {
  await withFakeEnv(async ({ doc }) => {
    doc.documentElement.setAttribute('lang', 'en');
    const root = doc.createElement('div'), host = doc.createElement('main');
    root.id = 'app';
    host.id = 'ui-route-host';
    root.append(host);
    doc.body.append(root);
    const snapshot = createAnalysisSnapshot({binaryId:'large-report', analysisEpoch:1});
    const findings = Array.from({length:5001}, (_, i) => ({claimId:'row-' + i, title:'Match ' + i, verdict:'confirmed'}));
    const app = {store:{get:key => key === 'fileInfo' ? {name:'fixture'} : null},
      autoReport:{report:{findings}}, analysisQueries:{snapshot:async () => snapshot}};
    const router = { onRoute() {}, navigate() {} };
    wrapHardenedRoutes(app, {router});
    const view = router.onRoute({ route:{id:'results'}, params:{} });
    try {
      await waitFor(() => host.querySelector('.ui-result-count'), 'no findings');
      assert.equal(host.textContent.includes('Showing 5,000 of 5,001'), true);
      assert.equal(/Total: Unknown|Run again/.test(host.textContent), false);
    } finally { view.dispose(); }
  });
});

test('REG-CONTINUE-PREFIX: repeated and absent first cursors keep the mounted virtual list and retry', async () => {
  const {renderCanonicalStrings} = await import('../js/ui/product-hardened.js');
  await withFakeEnv(async ({doc}) => {
    let calls = 0;
    const queries = {snapshot:async () => ({}), async strings() {
      calls++;
      const done = calls === 4;
      return {value:[{text:calls === 1 ? 'verified' : done ? 'finished' : 'replacement'}],
        completeness:done ? 'complete' : 'partial', page:{offset:0,limit:200,returned:1,total:null,next:null},
        status:{canContinue:!done, scannedRegions:done ? 2 : 1, totalRegions:2,
          cursor:calls === 3 ? null : {regionIndex:0,byteOffset:1,acceptedInRegion:1}}};
    }};
    const app = {store:{get:key => key === 'fileInfo' ? {} : null}};
    const view = renderCanonicalStrings(app,{navigate() {}},{query:new URLSearchParams()}, {}, queries);
    doc.body.append(view.root);
    try {
      const button = () => waitFor(() => view.root.querySelector('.ui-status-action'), 'missing retry action');
      let retry = await button();
      const list = view.root.querySelector('.ui-virtual-list');
      for (let i=0; i<2; i++) {
        retry.click();
        retry = await button();
        assert.equal(view.root.querySelector('.ui-virtual-list'),list);
        assert.match(view.root.textContent,/verified/);
        assert.doesNotMatch(view.root.textContent,/replacement/);
      }
      retry.click();
      await waitFor(() => view.root.textContent.includes('finished'), 'terminal page did not replace verified list');
      assert.equal(calls,4);
      assert.equal(list.isConnected,false);
    } finally { view.dispose(); }
  });
});

test('REG-EMPTY-RESET: the complete empty view explains why Continue discarded verified rows', async () => {
  const {renderCanonicalStrings} = await import('../js/ui/product-hardened.js');
  await withFakeEnv(async ({doc}) => {
    let calls = 0;
    const queries = {snapshot:async () => ({}), async strings() {
      const done = ++calls > 1;
      return {value:done ? [] : [{text:'verified'}],completeness:done ? 'complete' : 'partial',
        page:{offset:0,limit:200,returned:done ? 0 : 1,total:done ? 0 : null,next:null},
        status:{canContinue:!done,epochReset:done,scannedRegions:done ? 2 : 1,totalRegions:2,cursor:{regionIndex:1}}};
    }};
    const view = renderCanonicalStrings({store:{get:key => key === 'fileInfo' ? {} : null}},
      {navigate() {}},{query:new URLSearchParams()}, {}, queries);
    doc.body.append(view.root);
    try {
      const retry = await waitFor(() => view.root.querySelector('.ui-status-action'),'missing Continue');
      assert.match(view.root.textContent,/verified/);
      retry.click();
      await waitFor(() => /Nothing found|見つかりません/.test(view.root.textContent),'missing empty state');
      assert.doesNotMatch(view.root.textContent,/verified/);
      assert.match(view.root.textContent,/previous scan cursor was discarded|前回の走査位置を破棄/);
    } finally { view.dispose(); }
  });
});
