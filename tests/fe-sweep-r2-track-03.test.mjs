import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { installProductUI } from '../js/ui/product-base.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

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

class MiniNode {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.parentElement = null;
    this.childNodes = [];
    this.attrs = new Map();
    this.dataset = {};
    this.style = { setProperty() {}, getPropertyValue() { return ''; } };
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
    this.value = '';
    this.type = '';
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
  set textContent(v) { this.childNodes = []; this._text = String(v ?? ''); }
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
  insertBefore(node, ref) {
    if (!ref) { this.append(node); return node; }
    const idx = this.childNodes.indexOf(ref);
    if (idx < 0) { this.append(node); return node; }
    if (node.parentElement) {
      const oldIdx = node.parentElement.childNodes.indexOf(node);
      if (oldIdx >= 0) node.parentElement.childNodes.splice(oldIdx, 1);
    }
    node.parentElement = this;
    this.childNodes.splice(idx, 0, node);
    return node;
  }
  after(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.childNodes.indexOf(this);
    if (idx < 0) return;
    let offset = 1;
    for (const node of nodes) {
      if (!node) continue;
      if (node.parentElement) {
        const oldIdx = node.parentElement.childNodes.indexOf(node);
        if (oldIdx >= 0) node.parentElement.childNodes.splice(oldIdx, 1);
      }
      if (node instanceof MiniNode) node.parentElement = parent;
      parent.childNodes.splice(idx + offset, 0, node);
      offset++;
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.childNodes) if (c instanceof MiniNode) c.parentElement = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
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
    for (const part of String(sel).split(',').map((s) => s.trim())) {
      if (part.startsWith('#') && this.id === part.slice(1)) return true;
      if (part.startsWith('.') && this.classList.contains(part.slice(1))) return true;
      if (part === '[data-route-id]' && this.dataset.routeId != null) return true;
      if (part === 'button' && this.tagName === 'BUTTON') return true;
      if (part === 'input' && this.tagName === 'INPUT') return true;
      if (part.startsWith('[data-screen="') && this.dataset.screen === part.slice(14, -2)) return true;
    }
    return false;
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.matches?.(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children || []) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    const event = {
      type: ev.type,
      target: ev.target || this,
      currentTarget: this,
      key: ev.key || '',
      keyCode: ev.keyCode || 0,
      ctrlKey: !!ev.ctrlKey,
      metaKey: !!ev.metaKey,
      altKey: !!ev.altKey,
      shiftKey: !!ev.shiftKey,
      isComposing: !!ev.isComposing,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    for (const fn of (this.listeners.get(event.type) || []).slice()) fn(event);
    return event;
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  select() {}
  click() { this.dispatchEvent({ type: 'click', target: this }); }
  getBoundingClientRect() { return { top: 0, left: 0, bottom: 40, right: 200, width: 200, height: 40 }; }
}

function createMiniEnv() {
  const docListeners = new Map();
  const winListeners = new Map();
  const doc = {
    title: '',
    activeElement: null,
    createElement(tag) { return new MiniNode(tag, doc); },
    createElementNS(_ns, tag) { return new MiniNode(tag, doc); },
    createTextNode(t) { return String(t); },
    createDocumentFragment() { const f = new MiniNode('fragment', doc); f._isFragment = true; return f; },
    getElementById(id) { return doc.documentElement.querySelector('#' + id); },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const event = {
        type: ev.type,
        target: ev.target || doc.body,
        currentTarget: doc,
        key: ev.key || '',
        keyCode: ev.keyCode || 0,
        ctrlKey: !!ev.ctrlKey,
        metaKey: !!ev.metaKey,
        altKey: !!ev.altKey,
        shiftKey: !!ev.shiftKey,
        isComposing: !!ev.isComposing,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      for (const fn of (docListeners.get(event.type) || []).slice()) fn(event);
      return event;
    },
  };
  doc.documentElement = new MiniNode('html', doc);
  doc.documentElement.lang = 'en';
  doc.body = new MiniNode('body', doc);
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;

  const appEl = doc.createElement('div');
  appEl.id = 'app';
  const titlebar = doc.createElement('div');
  titlebar.className = 'titlebar';
  const addrbar = doc.createElement('div');
  addrbar.className = 'addrbar';
  const overlays = doc.createElement('div');
  overlays.id = 'overlays';
  appEl.append(titlebar, addrbar, overlays);
  doc.body.append(appEl);

  const hist = {
    state: null,
    replaceState(s, _t, u) { hist.state = s; if (typeof u === 'string' && u.includes('#')) win.location.hash = u.slice(u.indexOf('#')); },
    pushState(s, _t, u) { hist.state = s; if (typeof u === 'string' && u.includes('#')) win.location.hash = u.slice(u.indexOf('#')); },
    back() {},
    forward() {},
  };
  const win = {
    innerHeight: 900,
    innerWidth: 1200,
    location: { href: 'https://hex.test/', hash: '#/code' },
    history: hist,
    document: doc,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    history: globalThis.history,
    location: globalThis.location,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    getComputedStyle: globalThis.getComputedStyle,
  };
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.history = hist;
  globalThis.location = win.location;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.getComputedStyle = () => ({ position: 'static' });

  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  return { doc, win, restore };
}

function makeFakeApp(overrides = {}) {
  const storeData = new Map([
    ['fileInfo', { name: 'demo.bin', sha256: 'abc' }],
    ['regions', []],
    ['currentRegion', null],
    ['currentAddress', 0x1000n],
    ['selectedRow', 0],
    ['symbolsReady', true],
  ]);
  return {
    store: {
      get: (k) => storeData.get(k),
      set: (patch) => { for (const [k, v] of Object.entries(patch || {})) storeData.set(k, v); },
      subscribe: () => () => {},
    },
    symbols: { functionCount: 0, funcs: [], nameAt: () => null },
    bookmarks: { list: () => [], has: () => false, subscribe: () => () => {} },
    notes: { subscribe: () => () => {}, comment: () => '' },
    viewer: { render() {}, rowOfAddress: () => null, select() {} },
    goToAddress: () => true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// R2-T3-01: Omnibox input listener aborts & invalidates in-flight stale query
// ---------------------------------------------------------------------------
test('R2-T3-01: Omnibox input aborts in-flight search so stale results cannot re-open dropdown', async () => {
  const src = await fs.readFile(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  // Verify hideResults increments dropdownSerial and input listener increments dropdownSerial + aborts dropdownController
  assert.match(src, /const hideResults = \(\) => \{\s*clearTimeout\(dropdownTimer\);\s*dropdownSerial\+\+;\s*dropdownController\?\.abort\?\.\('dropdown-closed'\);/);
  assert.match(src, /input\.addEventListener\('input', \(\) => \{\s*dropdownSerial\+\+;\s*dropdownController\?\.abort\?\.\('dropdown-superseded'\);\s*dropdownController = null;/);

  const env = createMiniEnv();
  const firstSearchGate = deferred();
  let firstSignalAborted = false;
  let callCount = 0;

  const app = makeFakeApp({
    symbols: null,
    analysisQueries: {
      async snapshot() { return { snapshotId: 'snap1' }; },
      async functions(_snap, _filter, _page, opts) {
        callCount++;
        if (callCount === 1) {
          opts?.signal?.addEventListener('abort', () => { firstSignalAborted = true; });
          await firstSearchGate.promise;
          return { value: [{ addr: 0x1000n, name: 'hp_stale_func' }], completeness: 'complete', page: { offset: 0, limit: 1000, next: null, total: 1 } };
        }
        return { value: [{ addr: 0x2000n, name: 'hpc_fresh_func' }], completeness: 'complete', page: { offset: 0, limit: 1000, next: null, total: 1 } };
      },
    },
  });

  const ui = installProductUI(app);
  try {
    const input = env.doc.querySelector('.ui-global-command');
    const results = env.doc.getElementById('ui-command-results');
    input.focus();
    input.value = 'hp';
    input.dispatchEvent({ type: 'input' });

    // Wait past 80ms debounce so first async query is in flight
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(callCount, 1);

    // User types 'c' -> input must immediately abort/supersede the in-flight 'hp' query
    input.value = 'hpc';
    input.dispatchEvent({ type: 'input' });
    assert.equal(firstSignalAborted, true, 'in-flight dropdownController must be aborted immediately on new input');

    // Resolve the stale 'hp' query during the 80ms debounce window
    firstSearchGate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(results.hidden, true, 'stale query resolving during debounce must not reopen dropdown');
    assert.equal(results.children.length, 0);
  } finally {
    ui?.destroy?.();
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// R2-T3-02: renderDiff preserves controls & provides Try again button on failure
// ---------------------------------------------------------------------------
test('R2-T3-02: renderDiff error state preserves controls and allows retry without locking up', async () => {
  const env = createMiniEnv();
  let diffCalls = 0;
  const app = makeFakeApp({
    workspace: {
      baseline: { name: 'old.bin' },
      async loadBaseline() {},
      async diff() {
        diffCalls++;
        if (diffCalls === 1) throw new Error('Architecture mismatch');
      },
    },
    getBinaryDiff: () => null,
  });

  const ui = installProductUI(app);
  try {
    ui.router.navigate('/diff');
    await new Promise((r) => setTimeout(r, 15));

    const routeHost = env.doc.getElementById('ui-route-host');
    const buttonsBefore = routeHost.querySelectorAll('button');
    const compareAgainBtn = buttonsBefore.find((b) => /Compare again|再比較/.test(b.textContent));
    assert.ok(compareAgainBtn, 'Compare again button must exist');

    // Trigger failing diff
    compareAgainBtn.click();
    await new Promise((r) => setTimeout(r, 25));

    const errorEl = routeHost.querySelector('.ui-error-state');
    assert.ok(errorEl, 'error state must be shown');
    const buttonsAfter = routeHost.querySelectorAll('button');
    const retryBtn = buttonsAfter.find((b) => /Try again|やり直す/.test(b.textContent));
    const changeBaselineBtn = buttonsAfter.find((b) => /Change baseline|比較元を変更/.test(b.textContent));
    assert.ok(retryBtn, 'error state must include Try again recovery button');
    assert.ok(changeBaselineBtn, 'controls bar must remain available after diff error');

    // Clicking Try again restores the diff controls cleanly
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(routeHost.querySelector('.ui-error-state'), null);
  } finally {
    ui?.destroy?.();
    env.restore();
  }
});

// ---------------------------------------------------------------------------
// R2-T3-03: Global shortcut handler ignores IME composition keydown events
// ---------------------------------------------------------------------------
test('R2-T3-03: global shortcut() ignores Ctrl+K / Ctrl+G during IME composition', async () => {
  const env = createMiniEnv();
  const app = makeFakeApp();
  const ui = installProductUI(app);
  try {
    const otherInput = env.doc.createElement('input');
    env.doc.body.append(otherInput);
    otherInput.focus();

    const omnibox = env.doc.querySelector('.ui-global-command');
    assert.notEqual(env.doc.activeElement, omnibox);

    // IME composing Ctrl+K (e.g. macOS Katakana conversion) must NOT steal focus or preventDefault
    const ev1 = env.doc.dispatchEvent({ type: 'keydown', target: otherInput, key: 'k', ctrlKey: true, isComposing: true });
    assert.equal(ev1.defaultPrevented, false);
    assert.equal(env.doc.activeElement, otherInput);

    // keyCode === 229 fallback must also be ignored
    const ev2 = env.doc.dispatchEvent({ type: 'keydown', target: otherInput, key: 'k', ctrlKey: true, keyCode: 229 });
    assert.equal(ev2.defaultPrevented, false);
    assert.equal(env.doc.activeElement, otherInput);

    // Non-composing Ctrl+K still focuses the omnibox normally
    const ev3 = env.doc.dispatchEvent({ type: 'keydown', target: otherInput, key: 'k', ctrlKey: true, isComposing: false });
    assert.equal(ev3.defaultPrevented, true);
    assert.equal(env.doc.activeElement, omnibox);
  } finally {
    ui?.destroy?.();
    env.restore();
  }
});
