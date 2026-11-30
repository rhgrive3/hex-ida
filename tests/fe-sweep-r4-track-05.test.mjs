import test from 'node:test';
import assert from 'node:assert/strict';
import { showClassTree } from '../js/ui/panels/class-tree.js';
import { showStrings } from '../js/ui/panels/navigation.js';
import { collectReport } from '../js/ui/investigation-report.js';

function createMockClassList(el) {
  const set = new Set();
  return {
    add(...names) { for (const n of names) if (n) set.add(n); el._className = [...set].join(' '); },
    remove(...names) { for (const n of names) set.delete(n); el._className = [...set].join(' '); },
    toggle(name, force) {
      const on = force === undefined ? !set.has(name) : !!force;
      if (on) set.add(name); else set.delete(name);
      el._className = [...set].join(' ');
      return on;
    },
    contains(name) { return set.has(name); },
    _syncFromString(str) {
      set.clear();
      for (const token of String(str || '').split(/\s+/).filter(Boolean)) set.add(token);
    },
  };
}

class MockNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.parentElement = null;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this._className = '';
    this.classList = createMockClassList(this);
    this._listeners = [];
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.isConnected = false;
    this._textContent = '';
  }
  get childNodes() { return this.children; }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); this.classList._syncFromString(this._className); }
  get textContent() { return this._textContent || this.children.map((c) => c.textContent ?? c.nodeValue ?? '').join(''); }
  set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
  _setConnected(on) {
    this.isConnected = on;
    for (const ch of this.children) ch._setConnected?.(on);
  }
  append(...nodes) {
    for (const n of nodes) {
      if (!n) continue;
      if (n.isFragment) {
        for (const ch of n.children.slice()) this.append(ch);
      } else if (typeof n === 'string') {
        this.children.push({ nodeValue: n, textContent: n });
      } else {
        if (n.parentElement) n.remove();
        n.parentElement = this;
        this.children.push(n);
        if (this.isConnected) n._setConnected?.(true);
      }
    }
  }
  appendChild(n) { this.append(n); return n; }
  replaceChildren(...nodes) {
    for (const ch of this.children.slice()) ch.remove?.();
    this.children = [];
    this._textContent = '';
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
    this._setConnected(false);
  }
  setAttribute(k, v) {
    const val = String(v);
    this.attributes[k] = val;
    if (k === 'class') this.className = val;
    if (k === 'id') this.id = val;
  }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) { this._listeners.push({ type, fn }); }
  removeEventListener(type, fn) { this._listeners = this._listeners.filter((r) => !(r.type === type && r.fn === fn)); }
  dispatch(type, init = {}) {
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...init };
    for (const r of this._listeners.slice()) {
      if (r.type === type) r.fn(ev);
    }
  }
  querySelectorAll(sel) {
    const out = [];
    const cls = sel.startsWith('.') ? sel.slice(1) : null;
    const tag = !cls ? sel.toUpperCase() : null;
    const walk = (n) => {
      for (const ch of n.children || []) {
        if ((cls && ch.classList?.contains(cls)) || (tag && ch.tagName === tag)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function withMockDom(fn) {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const rootEl = new MockNode('html');
  rootEl.isConnected = true;
  const bodyEl = new MockNode('body');
  const overlaysEl = new MockNode('div');
  overlaysEl.id = 'overlays';
  bodyEl.append(overlaysEl);
  rootEl.append(bodyEl);

  globalThis.document = {
    documentElement: rootEl,
    body: bodyEl,
    createElement: (tag) => new MockNode(tag),
    createTextNode: (text) => ({ nodeValue: String(text ?? ''), textContent: String(text ?? '') }),
    createDocumentFragment: () => ({ isFragment: true, children: [], append(...nodes) { for (const n of nodes) this.children.push(n); } }),
    getElementById: (id) => (id === 'overlays' ? overlaysEl : null),
    querySelector: (sel) => rootEl.querySelector(sel),
    addEventListener() {},
    removeEventListener() {},
  };

  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  const cleanup = () => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCaf;
  };
  try {
    const res = fn({ overlaysEl });
    if (res && typeof res.then === 'function') return res.finally(cleanup);
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('R4-T5-01: class-tree search runs on compositionend after IME commit without extra input event', async () => {
  await withMockDom(async () => {
    const queries = [];
    const tree = {
      rootId: 'root',
      stats: { totalFolders: 1, totalFunctions: 1 },
      getChildren: () => ({ folders: [], functions: [], hasMore: false }),
      search: (q) => {
        queries.push(q);
        return { matches: [{ kind: 'function', addr: 0x1000n, label: '攻撃処理', fullPath: 'Battle/攻撃処理' }] };
      },
    };
    const panel = showClassTree({}, { tree });
    panel.searchInput.value = '攻撃';
    // Last input during IME commit has isComposing=true (ignored), followed by compositionend
    panel.searchInput.dispatch('input', { isComposing: true });
    panel.searchInput.dispatch('compositionend');

    await new Promise((r) => setTimeout(r, 180));
    assert.deepEqual(queries, ['攻撃'], 'compositionend must schedule and run class-tree search');
    panel.close();
  });
});

test('R4-T5-02: showStrings filters rows on compositionend after IME commit without extra input event', async () => {
  await withMockDom(async ({ overlaysEl }) => {
    const region = { id: 'r1', name: '__cstring', section: '__cstring', size: 128n, cstrings: true };
    const rows = [
      { addr: 0x1000n, text: '攻撃力', region },
      { addr: 0x1020n, text: '防御力', region },
    ];
    rows.complete = true;
    const fileInfo = { name: 'game.bin' };
    const app = {
      backend: { gen: 1 },
      store: {
        get: (k) => {
          if (k === 'fileInfo') return fileInfo;
          if (k === 'regions') return [region];
          if (k === 'currentRegion') return region;
          return null;
        },
      },
      ensureStrings: async () => rows,
    };

    showStrings(app);
    await new Promise((r) => setTimeout(r, 20));

    const input = overlaysEl.querySelector('input');
    const ul = overlaysEl.querySelector('ul');
    assert.ok(input && ul);
    assert.equal(ul.children.length, 2);

    input.value = '攻撃';
    input.dispatch('input', { isComposing: true });
    input.dispatch('compositionend');
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(ul.children.length, 1, 'compositionend must trigger string filtering');
    assert.match(ul.children[0].textContent, /攻撃力/);
  });
});

test('R4-T5-03: investigation-report toBig rejects blank strings and booleans instead of coercing to 0x0', () => {
  const app = {
    store: { get: (k) => (k === 'fileInfo' ? { name: 'app.bin', size: 1024 } : null) },
    notes: {
      nameEntries: () => [{ addr: '', name: 'BlankName' }, { addr: '   ', name: 'SpaceName' }, { addr: 0x1000n, name: 'RealFn' }],
      comments: new Map([['', 'blank comment'], ['0x1000', 'real comment']]),
    },
    bookmarks: {
      list: () => [{ addr: false, note: 'bool bm' }, { addr: '', note: 'empty bm' }],
    },
    patches: {
      list: () => [{ offset: 0x10n, addr: '', before: [0x00], after: [0x01], label: 'empty addr patch' }],
    },
  };

  const report = collectReport(app, { now: new Date('2026-11-30T00:00:00Z') });
  assert.equal(report.functions.length, 1, 'blank/boolean addresses must not create phantom 0x0 function rows');
  assert.equal(report.functions[0].addr, 0x1000n);
  assert.equal(report.patches.length, 1);
  assert.equal(report.patches[0].addr, null, 'empty patch addr must remain null, not 0n');
});
