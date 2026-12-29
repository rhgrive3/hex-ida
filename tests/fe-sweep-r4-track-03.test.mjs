import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { installProductUI } from '../js/ui/product-base.js';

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
    if (k.startsWith('data-')) {
      const prop = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[prop] = val;
    }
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
  before(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    for (const n of nodes) parent.insertBefore(n, this);
  }
  after(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.childNodes.indexOf(this);
    if (idx < 0) return;
    let offset = idx + 1;
    for (const n of nodes) {
      if (n == null) continue;
      if (n.parentElement) {
        const oldIdx = n.parentElement.childNodes.indexOf(n);
        if (oldIdx >= 0) {
          n.parentElement.childNodes.splice(oldIdx, 1);
          if (n.parentElement === parent && oldIdx < offset) offset--;
        }
      }
      if (n instanceof MiniNode) n.parentElement = parent;
      parent.childNodes.splice(offset++, 0, n);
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
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }; }
  addEventListener(type, fn) {
    let list = this.listeners.get(type);
    if (!list) { list = []; this.listeners.set(type, list); }
    list.push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  matches(selector) {
    return selector.split(',').some((raw) => {
      const part = raw.trim();
      if (!part) return false;
      if (part.startsWith('#')) return this.id === part.slice(1);
      if (part.startsWith('.')) {
        return part.slice(1).split('.').every((cls) => this.classList.contains(cls));
      }
      const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
      if (attrMatch) {
        const val = this.getAttribute(attrMatch[1]);
        return attrMatch[2] === undefined ? val != null : val === attrMatch[2];
      }
      return this.tagName === part.toUpperCase();
    });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches?.(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

function createMiniEnv() {
  const docListeners = new Map();
  const doc = {
    title: '',
    activeElement: null,
    createElement(tag) { return new MiniNode(tag, doc); },
    createElementNS(_ns, tag) { return new MiniNode(tag, doc); },
    createTextNode(text) { return String(text ?? ''); },
    createDocumentFragment() {
      const frag = new MiniNode('#fragment', doc);
      frag._isFragment = true;
      return frag;
    },
    getElementById(id) {
      const find = (node) => {
        if (node.id === id) return node;
        for (const c of node.children) {
          const hit = find(c);
          if (hit) return hit;
        }
        return null;
      };
      return find(doc.documentElement);
    },
    querySelector(sel) { return doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) { return doc.documentElement.querySelectorAll(sel); },
    addEventListener(type, fn, capture = false) {
      let list = docListeners.get(type);
      if (!list) { list = []; docListeners.set(type, list); }
      list.push({ fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture = false) {
      const list = docListeners.get(type);
      if (!list) return;
      const cap = Boolean(capture);
      const idx = list.findIndex((item) => item.fn === fn && item.capture === cap);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const list = [...(docListeners.get(event.type) || [])];
      for (const item of list) item.fn(event);
    },
    countListeners(type, capture = null) {
      const list = docListeners.get(type) || [];
      if (capture === null) return list.length;
      return list.filter((item) => item.capture === Boolean(capture)).length;
    },
  };
  doc.documentElement = new MiniNode('html', doc);
  doc.documentElement.lang = 'en';
  doc.head = new MiniNode('head', doc);
  doc.body = new MiniNode('body', doc);
  doc.documentElement.append(doc.head, doc.body);

  const appRoot = new MiniNode('div', doc);
  appRoot.id = 'app';
  const titlebar = new MiniNode('div', doc);
  titlebar.className = 'titlebar';
  const addrbar = new MiniNode('div', doc);
  addrbar.className = 'addrbar';
  appRoot.append(titlebar, addrbar);
  doc.body.append(appRoot);

  const winListeners = new Map();
  const win = {
    location: { href: 'https://hex.test/#/code', hash: '#/code' },
    innerHeight: 800,
    addEventListener(type, fn) {
      let list = winListeners.get(type);
      if (!list) { list = []; winListeners.set(type, list); }
      list.push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  const hist = {
    state: null,
    replaceState(state, _t, url) {
      hist.state = state;
      if (url) {
        const hashIdx = String(url).indexOf('#');
        win.location.href = String(url);
        win.location.hash = hashIdx >= 0 ? String(url).slice(hashIdx) : '';
      }
    },
    pushState(state, _t, url) { hist.replaceState(state, _t, url); },
    back() {},
    forward() {},
  };

  return { doc, win, hist };
}

test('R4-T3-01: js/ui/product-base.js calls activeProvenanceView.destroy() on re-render and dispose', async () => {
  const src = await fs.readFile(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /const disposeProvenanceView = \(\) => \{/);
  assert.match(src, /activeProvenanceView\.destroy\(\)/);
  assert.doesNotMatch(src, /activeProvenanceView\?\.tokenHighlight\?\.destroy\?\.\(\)/);
});

test('R4-T3-01: repeated in-place pseudocode refreshes do not leak document capture pointerdown listeners', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevHistory = globalThis.history;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const { doc, win, hist } = createMiniEnv();
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.history = hist;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  const storeData = new Map([
    ['fileInfo', { name: 'sample.bin', architecture: 'arm64' }],
    ['capability', { architecture: 'arm64', fixedInstructionSize: 4 }],
    ['canDisassemble', true],
    ['symbolsReady', true],
    ['sliceIndex', 0],
    ['regions', [{ id: 'text', name: '__text', vmAddr: 0x1000n, size: 0x1000n, exec: true }]],
    ['currentRegion', { id: 'text', name: '__text', vmAddr: 0x1000n, size: 0x1000n, exec: true }],
    ['currentAddress', 0x1000n],
  ]);

  let decompileCalls = 0;
  const app = {
    backend: { gen: 1 },
    store: {
      get: (k) => storeData.get(k),
      set: (patch) => { for (const [k, v] of Object.entries(patch || {})) storeData.set(k, v); },
      subscribe: () => () => {},
    },
    symbols: {
      functionCount: 1,
      nameAt: () => 'demo_fn',
      functionAt: (a) => (BigInt(a) === 0x1000n ? { start: 0x1000n, end: 0x1020n } : null),
    },
    validatedFunctionRange: () => ({ ok: true, start: 0x1000n, end: 0x1020n }),
    notes: {
      comment: () => '',
      subscribe: () => () => {},
    },
    bookmarks: {
      has: () => false,
      list: () => [],
      subscribe: () => () => {},
    },
    analysisQueries: {
      snapshot: async () => ({ snapshotId: 'snap-1' }),
      decompile: async () => {
        decompileCalls += 1;
        return {
          completeness: 'complete',
          value: {
            semantic: true,
            lines: [
              { kind: 'sig', indent: 0, text: 'int demo_fn(int x) {' },
              { kind: 'stmt', indent: 1, text: 'return x + 1;', addr: 0x1004n },
              { kind: 'stmt', indent: 0, text: '}' },
            ],
          },
        };
      },
    },
  };

  let ui = null;
  try {
    ui = installProductUI(app);
    assert.ok(ui, 'installProductUI should initialize');
    const baselineCaptureCount = doc.countListeners('pointerdown', true);

    ui.router.navigate('/function/4096/pseudocode');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(decompileCalls, 1);
    assert.equal(
      doc.countListeners('pointerdown', true),
      baselineCaptureCount + 1,
      'initial provenance view registers one capture pointerdown listener',
    );

    // Trigger 3 in-place re-renders on the same pseudocode route without navigating away
    for (let i = 0; i < 3; i++) {
      // R4-T3-01: only renames with an address enter the debounced queue.
      // Drain each change separately so all three replacement views mount.
      doc.dispatchEvent({ type: 'hex:symbol-renamed', detail: { addr: 0x1000n } });
      assert.ok(app._livePropagation.flush());
      await new Promise((r) => setImmediate(r));
      assert.equal(decompileCalls, i + 2);
      assert.equal(doc.countListeners('pointerdown', true), baselineCaptureCount + 1);
    }
    assert.equal(decompileCalls, 4);
    assert.equal(
      doc.countListeners('pointerdown', true),
      baselineCaptureCount + 1,
      'in-place re-renders must destroy prior provenanceView and never accumulate pointerdown listeners',
    );

    // Navigating away disposes the view and removes the remaining capture listener
    ui.router.navigate('/code');
    assert.equal(
      doc.countListeners('pointerdown', true),
      baselineCaptureCount,
      'leaving pseudocode route must detach the provenanceView pointerdown listener',
    );
  } finally {
    ui?.destroy?.();
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    if (prevHistory === undefined) delete globalThis.history; else globalThis.history = prevHistory;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
    if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});
