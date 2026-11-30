import assert from 'node:assert/strict';
import test from 'node:test';
import { showSearch } from '../js/ui/panels/search.js';

function createFakeDom() {
  const createNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      children: [],
      get childNodes() { return this.children; },
      parentNode: null,
      dataset: {},
      attributes: new Map(),
      listeners: new Map(),
      style: {},
      _textContent: '',
      isConnected: true,
      get textContent() {
        return this._textContent + this.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        this._textContent = String(v ?? '');
        this.children = [];
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === 'string') {
            this._textContent += n;
          } else if (n) {
            n.parentNode = this;
            this.children.push(n);
          }
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        this._textContent = '';
        this.append(...nodes);
      },
      remove() {
        this.isConnected = false;
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        }
      },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      getAttribute(k) { return this.attributes.get(k) ?? null; },
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      },
      removeEventListener() {},
      focus() {},
      click() {
        for (const fn of (this.listeners.get('click') || [])) fn({ preventDefault() {}, stopPropagation() {} });
      },
      querySelectorAll(pred) {
        const match = typeof pred === 'function'
          ? pred
          : (n) => {
              const s = String(pred || '');
              if (s.startsWith('.')) return String(n.className || '').split(/\s+/).includes(s.slice(1));
              return false;
            };
        const out = [];
        const walk = (n) => {
          if (match(n)) out.push(n);
          for (const c of n.children) walk(c);
        };
        walk(this);
        return out;
      },
      querySelector(pred) {
        return this.querySelectorAll(pred)[0] || null;
      },
      classList: { add() {}, remove() {}, toggle() {} },
    };
    return node;
  };
  const body = createNode('body');
  const overlays = createNode('div');
  overlays.id = 'overlays';
  body.append(overlays);
  return {
    body,
    createElement: (tag) => createNode(tag),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    activeElement: null,
  };
}

test('showSearch shows Class Tree (Analyze) chip before whole-app analysis and triggers app.openOverview()', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const fakeDoc = createFakeDom();
  globalThis.document = fakeDoc;
  globalThis.window = { innerWidth: 1024, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 0; };

  let overviewCalls = 0;
  try {
    const app = {
      symbols: { functionList: () => [] },
      store: { get: () => null, set: () => {} },
      openOverview: () => { overviewCalls += 1; },
    };
    showSearch(app);
    const analyzeBtns = fakeDoc.body.querySelectorAll((n) => n.dataset?.action === 'analyze-class-tree');
    assert.equal(analyzeBtns.length, 1, 'Analyze Class Tree chip must appear when virtualTree is not built yet');
    analyzeBtns[0].click();
    assert.equal(overviewCalls, 1, 'Clicking Analyze Class Tree chip must invoke app.openOverview()');
    await new Promise((r) => setTimeout(r, 260));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  }
});
