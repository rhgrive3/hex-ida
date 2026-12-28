import assert from 'node:assert/strict';
import test from 'node:test';

class MockClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(...tokens) { for (const t of tokens) if (t) this.set.add(t); }
  remove(...tokens) { for (const t of tokens) this.set.delete(t); }
  contains(t) { return this.set.has(t); }
  toggle(t, force) {
    if (force === undefined) {
      if (this.set.has(t)) { this.set.delete(t); return false; }
      this.set.add(t); return true;
    }
    if (force) this.set.add(t); else this.set.delete(t);
    return Boolean(force);
  }
}

class MockElement {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.classList = new MockClassList(this);
    this.attributes = new Map();
    this.style = { setProperty() {}, getPropertyValue() { return ''; } };
    this.dataset = {};
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this._textContent = '';
    this.isConnected = true;
  }
  get childNodes() { return this.children; }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
  }
  get className() { return [...this.classList.set].join(' '); }
  set textContent(v) {
    this._textContent = String(v ?? '');
    this.children = [];
  }
  get textContent() {
    if (this.children.length) return this.children.map((c) => c.textContent).join('');
    return this._textContent;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') {
        const span = new MockElement('span');
        span.textContent = n;
        span.parentNode = this;
        this.children.push(span);
      } else if (n.tagName === '#FRAGMENT') {
        const moved = n.children.splice(0);
        for (const c of moved) { c.parentNode = this; this.children.push(c); }
      } else {
        n.parentNode = this;
        this.children.push(n);
      }
    }
  }
  prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (!n || typeof n === 'string') continue;
      n.parentNode = this;
      this.children.unshift(n);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this._textContent = '';
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const event = typeof ev === 'string' ? { type: ev, target: this, preventDefault() {} } : ev;
    if (!event.target) event.target = this;
    for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
  }
  click() { this.dispatchEvent({ type: 'click', target: this, preventDefault() {} }); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  querySelectorAll(sel) {
    const out = [];
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    const walk = (node) => {
      for (const child of node.children) {
        if ((cls && child.classList.contains(cls)) || (!cls && child.tagName === sel.toUpperCase())) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  focus() {}
  blur() {}
}

function setupMockDom() {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const body = new MockElement('body');
  const overlays = new MockElement('div');
  overlays.id = 'overlays';
  body.append(overlays);
  const documentElement = new MockElement('html');
  const mockDoc = {
    body,
    documentElement,
    activeElement: null,
    createElement: (tag) => new MockElement(tag),
    createDocumentFragment: () => new MockElement('#fragment'),
    getElementById: (id) => {
      const find = (node) => {
        if (node.id === id) return node;
        for (const c of node.children) { const r = find(c); if (r) return r; }
        return null;
      };
      return find(body);
    },
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  const mockWin = {
    innerWidth: 1024,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.document = mockDoc;
  globalThis.window = mockWin;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  return {
    body,
    restore() {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.requestAnimationFrame = prevRaf;
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

test('showXrefs retries on first AnalysisSnapshotStaleError and renders rows without duplicates or empty status', async () => {
  const dom = setupMockDom();
  try {
    const { showXrefs } = await import('../../js/ui/panels/navigation.js');
    let snapEpoch = 0;
    let xrefsCalls = 0;
    const app = {
      backend: { gen: 1 },
      store: (() => { const fi = { name: 'synth.bin' }; return { get: (k) => (k === 'fileInfo' ? fi : null) }; })(),
      symbols: {
        functionAt: () => ({ start: 0x1000n }),
        nameAt: () => 'caller_fn',
      },
      goToAddress() {},
      analysisQueries: {
        async snapshot() {
          snapEpoch += 1;
          return { snapshotId: `snap-${snapEpoch}`, analysisEpoch: snapEpoch };
        },
        async xrefs() {
          xrefsCalls += 1;
          if (xrefsCalls === 1) {
            const err = new Error('Snapshot became stale during query');
            err.name = 'AnalysisSnapshotStaleError';
            err.code = 'analysis-snapshot-stale';
            throw err;
          }
          return {
            snapshotId: `snap-${snapEpoch}`,
            analysisEpoch: snapEpoch,
            completeness: 'complete',
            value: [
              { site: 0x1010n, caller: 0x1000n, kind: 'call' },
              { site: 0x1020n, caller: 0x1000n, kind: 'call' },
            ],
            page: { offset: 0, limit: 400, returned: 2, total: 2, next: null },
          };
        },
      },
    };

    showXrefs(app, 0x3000n);
    await flush();

    assert.equal(xrefsCalls, 2);
    const listEl = dom.body.querySelector('.list');
    assert.ok(listEl, 'results list must be rendered');
    assert.equal(listEl.children.length, 2, 'must render 2 rows without duplicates');
    const hints = dom.body.querySelectorAll('.hint');
    const statusHint = hints[1];
    assert.ok(statusHint.textContent.length > 0, 'status must not be empty');
    assert.match(statusHint.textContent, /2/);
  } finally {
    dom.restore();
  }
});

test('showXrefs discards partial pages on mid-pagination stale error and restarts cleanly from offset 0', async () => {
  const dom = setupMockDom();
  try {
    const { showXrefs } = await import('../../js/ui/panels/navigation.js');
    let snapEpoch = 0;
    let callNum = 0;
    const offsetsSeen = [];
    const app = {
      backend: { gen: 1 },
      store: (() => { const fi = { name: 'synth.bin' }; return { get: (k) => (k === 'fileInfo' ? fi : null) }; })(),
      symbols: {
        functionAt: (addr) => ({ start: addr }),
        nameAt: (addr) => `fn_${addr.toString(16)}`,
      },
      goToAddress() {},
      analysisQueries: {
        async snapshot() {
          snapEpoch += 1;
          return { snapshotId: `snap-${snapEpoch}`, analysisEpoch: snapEpoch };
        },
        async xrefs(snapshot, target, page) {
          callNum += 1;
          offsetsSeen.push({ callNum, offset: page.offset, snapshotId: snapshot.snapshotId });
          if (callNum === 1) {
            return {
              snapshotId: 'snap-1',
              analysisEpoch: 1,
              completeness: 'complete',
              value: Array.from({ length: 400 }, (_, i) => ({ site: BigInt(0x1000 + i * 4), kind: 'call' })),
              page: { offset: 0, limit: 400, returned: 400, total: 401, next: 400 },
            };
          }
          if (callNum === 2) {
            const err = new Error('Snapshot became stale during query');
            err.name = 'AnalysisSnapshotStaleError';
            throw err;
          }
          return {
            snapshotId: 'snap-2',
            analysisEpoch: 2,
            completeness: 'complete',
            value: [
              { site: 0x5000n, kind: 'call' },
              { site: 0x5004n, kind: 'call' },
            ],
            page: { offset: 0, limit: 400, returned: 2, total: 2, next: null },
          };
        },
      },
    };

    showXrefs(app, 0x3000n);
    await flush();

    const listEl = dom.body.querySelector('.list');
    assert.equal(listEl.children.length, 401, 'first page (400) + showMore row');
    // Tap "show more" to request offset 400 -> triggers stale -> discards 400 rows and restarts at offset 0 on snap-2
    const moreRow = listEl.children[400];
    moreRow.click();
    await flush();

    assert.equal(offsetsSeen[1].offset, 400);
    assert.equal(offsetsSeen[2].offset, 0);
    assert.equal(offsetsSeen[2].snapshotId, 'snap-2');
    assert.equal(listEl.children.length, 2, 'old page rows must be discarded, leaving only the 2 rows from snap-2');
  } finally {
    dom.restore();
  }
});

test('showXrefs shows non-empty reason and Retry button when stale retries are exhausted', async () => {
  const dom = setupMockDom();
  try {
    const { showXrefs } = await import('../../js/ui/panels/navigation.js');
    let failMode = true;
    const app = {
      backend: { gen: 1 },
      store: (() => { const fi = { name: 'synth.bin' }; return { get: (k) => (k === 'fileInfo' ? fi : null) }; })(),
      symbols: { functionAt: () => null, nameAt: () => null },
      goToAddress() {},
      analysisQueries: {
        async snapshot() { return { snapshotId: 'snap-1', analysisEpoch: 1 }; },
        async xrefs() {
          if (failMode) {
            const err = new Error('Snapshot became stale during query');
            err.name = 'AnalysisSnapshotStaleError';
            throw err;
          }
          return {
            snapshotId: 'snap-2',
            analysisEpoch: 2,
            completeness: 'complete',
            value: [{ site: 0x7000n, kind: 'call' }],
            page: { offset: 0, limit: 400, returned: 1, total: 1, next: null },
          };
        },
      },
    };

    showXrefs(app, 0x3000n);
    await flush();

    const hints = dom.body.querySelectorAll('.hint');
    const statusHint = hints[1];
    assert.ok(statusHint.textContent.length > 0, 'status must explain why it stopped');
    const buttons = dom.body.querySelectorAll('button');
    const retryBtn = buttons.find((b) => !b.hidden && /もう一度|Retry/.test(b.textContent));
    assert.ok(retryBtn, 'Retry button must be visible');

    failMode = false;
    retryBtn.click();
    await flush();
    const listEl = dom.body.querySelector('.list');
    assert.equal(listEl.children.length, 1, 'Retry button reloads xrefs');
  } finally {
    dom.restore();
  }
});

// REG-XREF-UNNAMED-CALLER / REG-XREF-BACK: in bainary-test the reference
// 0x100007728 in the unnamed function 0x10000761C was listed as two bare
// addresses, and opening it left a listing nobody had asked for behind Back.
test('showXrefs names an unnamed caller sub_… and opens a reference as one step', async () => {
  const dom = setupMockDom();
  try {
    const { showXrefs } = await import('../../js/ui/panels/navigation.js');
    const visited = [];
    let navigation;
    const router = { current: { route: { id: 'function' }, fullPath: '/function/1' }, navigate(path) { visited.push(path); router.current = { route: { id: path.split('/')[1] }, fullPath: path }; } };
    const app = {
      backend: { gen: 1 },
      router,
      store: (() => { const fi = { name: 'synth.bin' }; return { get: (k) => (k === 'fileInfo' ? fi : null) }; })(),
      symbols: { functionAt: () => ({ start: 0x10000761cn }), nameAt: () => null },
      goToAddress(site, options) {
        navigation = options;
        router.navigate(`/function/4294997532/pseudocode?addr=${site}`);
        return true;
      },
      analysisQueries: {
        async snapshot() { return { snapshotId: 's', analysisEpoch: 1 }; },
        async xrefs() {
          return { snapshotId: 's', analysisEpoch: 1, completeness: 'complete', value: [{ site: 0x100007728n, caller: 0x10000761cn, kind: 'call' }],
            page: { offset: 0, limit: 400, returned: 1, total: 1, next: null } };
        },
      },
    };
    const savedUi = globalThis.window?.__hexUi;
    if (globalThis.window) globalThis.window.__hexUi = { router };
    showXrefs(app, 0x3000n);
    await flush();
    const row = dom.body.querySelector('.list').children[0];
    assert.match(row.textContent, /sub_10000761C/);
    assert.match(row.textContent, /\+0x10C/i);
    row.click();
    await flush();
    assert.equal(navigation.preferPseudocode, true);
    assert.equal(navigation.functionStart, 0x10000761cn);
    assert.deepEqual(visited, ['/function/4294997532/pseudocode?addr=4294997800']);
    if (globalThis.window) globalThis.window.__hexUi = savedUi;
  } finally {
    dom.restore();
  }
});

test('REG-MACHO-DATA-XREF opens a data pointer as data without borrowing a function label', async () => {
  const dom = setupMockDom();
  try {
    const { showXrefs } = await import('../../js/ui/panels/navigation.js');
    const site = 0x102304698n;
    let visit;
    const app = {
      backend:{gen:1},
      symbols:{ functionAt:() => ({start:0x1000772f0n}), nameAt:() => null },
      goToAddress(addr, options) { visit = {addr,options}; },
      analysisQueries:{
        async snapshot() { return {snapshotId:'s'}; },
        async xrefs() {
          return {snapshotId:'s',completeness:'complete',value:[{kind:'data-pointer',site}],
            page:{offset:0,limit:400,returned:1,total:1,next:null}};
        },
      },
    };
    showXrefs(app,0x1000772f0n);
    await flush();
    const row = dom.body.querySelector('.list').children[0];
    assert.match(row.textContent,/102304698/);
    assert.doesNotMatch(row.textContent,/sub_/);
    assert.match(row.textContent,/pointer|ポインタ/i);
    row.click();
    await flush();
    assert.equal(visit.addr,site);
    assert.equal(visit.options.preferPseudocode,false);
    assert.equal(visit.options.functionStart, undefined);
  } finally { dom.restore(); }
});

test('REG-OBJC-IMP-XREF opens the implementation field as data and never labels it as a caller', async () => {
  const dom = setupMockDom();
  try {
    const { showXrefs } = await import('../../js/ui/panels/navigation.js');
    const site = 0x102304698n;
    let visit;
    const app = {
      backend:{gen:1},
      symbols:{ functionAt:() => ({start:0x1000772f0n}), nameAt:() => 'wrongCaller' },
      goToAddress(addr, options) { visit = {addr,options}; },
      analysisQueries:{
        async snapshot() { return {snapshotId:'s'}; },
        async xrefs() {
          return {snapshotId:'s',completeness:'complete',
            value:[{kind:'objc-method',site,name:'-[Demo viewDidLoad]'}],
            page:{offset:0,limit:400,returned:1,total:1,next:null}};
        },
      },
    };
    showXrefs(app,0x1005b1c70n);
    await flush();
    const row = dom.body.querySelector('.list').children[0];
    assert.match(row.textContent,/102304698/);
    assert.match(row.textContent,/viewDidLoad/);
    assert.match(row.textContent,/メソッド表|method table/);
    assert.doesNotMatch(row.textContent,/wrongCaller/);
    row.click();
    await flush();
    assert.equal(visit.addr,site);
    assert.equal(visit.options.preferPseudocode,false);
    assert.equal(visit.options.functionStart,undefined);
  } finally { dom.restore(); }
});
