import test from 'node:test';
import assert from 'node:assert/strict';
import { installCanonicalProductEvidence } from '../../js/ui/product-evidence-hardened.js';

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
    this.style = { setProperty() {} };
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
    getElementById: (id) => (id === 'app' ? appEl : id === 'ui-route-host' ? routeHost : null),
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
    store: { get: (k) => (k === 'fileInfo' ? { name: 'game.bin' } : null) },
    pinpointEvidence: {
      get: (addrKey) => (addrKey === targetAddr.toString() ? {
        address: targetAddr,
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
      snapshot: async () => ({ analysisEpoch: 5 }),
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
    store: { get: (k) => (k === 'fileInfo' ? { name: 'game.bin' } : null) },
    pinpointEvidence: {
      get: () => ({
        address: targetAddr,
        goalId: null,
        query: '攻撃力',
        rank: 2,
        score: 50,
        epoch: 3,
        reasons: [{ kind: 'string-ref', text: '文字列参照', sourceAddress: null, hop: 0, weight: 10 }],
      }),
    },
    analysisQueries: {
      snapshot: async () => ({ analysisEpoch: 7 }),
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

for (const projected of [false, true]) {
  test('inferred signature name is visible once even without goal evidence (projected=' + projected + ')', async () => {
    setupDom('en');
    const app = {
      store: { get: k => k === 'fileInfo' ? {} : null },
      symbols: { nameEvidence: a => a === 0x1000n ? { source:'hexsig', confirmed:false, libName:'Fixture Library' } : null },
      analysisQueries: {
        snapshot: async () => ({}),
        evidence: async () => ({ value:projected ? [{ kind:'function-name', source:'hexsig', verdict:'unverified' }] : [], completeness:'complete' }),
      },
    };
    const router = { onRoute:() => ({}), navigate:() => true };
    installCanonicalProductEvidence(app, { router, actions:null });
    const view = router.onRoute({ route:{ id:'function' }, params:{ address:'4096', tab:'evidence' }, fullPath:'/function/4096/evidence' }, {});
    await new Promise(r => setTimeout(r, 20));
    const panel = view.root.querySelector('.ui-workspace-content');
    assert.equal(panel.textContent.split('Function name inferred by signature matching').length, 2);
    assert.match(panel.textContent, /Fixture Library/);
    assert.equal(panel.querySelector('.evidence-badge').dataset.evidence, 'unverified');
    view.dispose();
  });
}
