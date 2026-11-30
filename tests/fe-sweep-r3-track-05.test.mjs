import test from 'node:test';
import assert from 'node:assert/strict';

function createFakeDom() {
  class FakeClassList {
    constructor(el) { this._el = el; this._set = new Set(); }
    add(...names) { for (const n of names) if (n) this._set.add(n); this._sync(); }
    remove(...names) { for (const n of names) this._set.delete(n); this._sync(); }
    toggle(name, force) {
      const next = force === undefined ? !this._set.has(name) : !!force;
      if (next) this._set.add(name); else this._set.delete(name);
      this._sync();
      return next;
    }
    contains(name) { return this._set.has(name); }
    _sync() { this._el._className = [...this._set].join(' '); }
    _setFromString(val) {
      this._set = new Set(String(val || '').split(/\s+/).filter(Boolean));
      this._el._className = [...this._set].join(' ');
    }
  }

  class FakeEventTarget {
    constructor() { this._listeners = new Map(); }
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
      const list = this._listeners.get(type) || [];
      list.push({ fn, capture });
      this._listeners.set(type, list);
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(type, list.filter((entry) => entry.fn !== fn || entry.capture !== capture));
    }
    dispatchEvent(event) {
      event.target = event.target || this;
      event.currentTarget = this;
      if (typeof event.preventDefault !== 'function') {
        event.defaultPrevented = false;
        event.preventDefault = () => { event.defaultPrevented = true; };
      }
      if (typeof event.stopPropagation !== 'function') {
        event.propagationStopped = false;
        event.stopPropagation = () => { event.propagationStopped = true; };
      }
      const list = (this._listeners.get(event.type) || []).slice();
      for (const { fn } of list) fn.call(this, event);
      return !event.defaultPrevented;
    }
  }

  class FakeElement extends FakeEventTarget {
    constructor(tagName, ownerDocument) {
      super();
      this.tagName = String(tagName).toUpperCase();
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.classList = new FakeClassList(this);
      this._className = '';
      this._textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.id = '';
    }
    get children() { return this.childNodes.filter((n) => n && n.tagName); }
    get className() { return this._className; }
    set className(val) { this.classList._setFromString(val); }
    get textContent() {
      if (this._textContent) return this._textContent;
      return this.childNodes.map((n) => (typeof n === 'string' ? n : n.textContent)).join('');
    }
    set textContent(val) {
      this._textContent = String(val ?? '');
      this.childNodes = [];
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'id') this.id = str;
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    removeAttribute(name) { this.attributes.delete(name); }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (n.isFragment) {
          this.append(...n.childNodes.slice());
          n.childNodes = [];
          continue;
        }
        if (typeof n === 'string') { this.childNodes.push(n); continue; }
        if (n.parentNode) n.remove();
        n.parentNode = this;
        this.childNodes.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) if (c && typeof c === 'object') c.parentNode = null;
      this.childNodes = [];
      this._textContent = '';
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    focus() { this.ownerDocument.activeElement = this; }
    click() { this.dispatchEvent({ type: 'click' }); }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (!child || typeof child !== 'object') continue;
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  }

  function matchesSimple(el, sel) {
    if (!sel) return false;
    const tokens = sel.match(/(?:#[^.#\[]+|\.[^.#\[]+|\[[^\]]+\]|^[a-zA-Z0-9_-]+)/g) || [];
    if (!tokens.length) return false;
    for (const tok of tokens) {
      if (tok.startsWith('#')) { if (el.id !== tok.slice(1)) return false; }
      else if (tok.startsWith('.')) { if (!el.classList.contains(tok.slice(1))) return false; }
      else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq === -1) { if (el.getAttribute(inner) == null) return false; }
        else {
          const k = inner.slice(0, eq);
          const v = inner.slice(eq + 1).replace(/^"|"$/g, '');
          if (el.getAttribute(k) !== v) return false;
        }
      } else if (el.tagName !== tok.toUpperCase()) return false;
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some((group) => {
      const parts = group.trim().split(/\s+/);
      if (!matchesSimple(el, parts[parts.length - 1])) return false;
      let cur = el.parentNode;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentNode;
        if (!cur) return false;
        cur = cur.parentNode;
      }
      return true;
    });
  }

  const doc = new FakeEventTarget();
  doc.documentElement = new FakeElement('html', doc);
  doc.documentElement.lang = 'en';
  doc.body = new FakeElement('body', doc);
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  const overlays = new FakeElement('div', doc);
  overlays.id = 'overlays';
  doc.body.append(overlays);
  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.createDocumentFragment = () => {
    const frag = new FakeElement('fragment', doc);
    frag.isFragment = true;
    return frag;
  };
  doc.getElementById = (id) => doc.documentElement.querySelector('#' + id);
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel);
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel);

  return { doc, overlays };
}

function withFakeGlobals(fn) {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
  };
  const { doc, overlays } = createFakeDom();
  globalThis.document = doc;
  globalThis.window = { innerWidth: 1280, innerHeight: 800, document: doc };
  globalThis.requestAnimationFrame = (cb) => { cb(); return 1; };
  return Promise.resolve()
    .then(() => fn({ doc, overlays }))
    .finally(() => {
      globalThis.document = prev.document;
      globalThis.window = prev.window;
      globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    });
}

test('R3-T5-01: class-tree Escape stops propagation when clearing active search, and allows propagation when already empty', async () => {
  await withFakeGlobals(async () => {
    const { showClassTree } = await import('../js/ui/panels/class-tree.js');
    const tree = {
      rootId: 'root',
      stats: { totalFolders: 1, totalFunctions: 1 },
      getChildren: () => ({ folders: [], functions: [{ addr: 0x1000n, name: 'Player::tick' }], hasMore: false }),
      search: (q) => ({ matches: [{ kind: 'function', addr: 0x1000n, label: 'Player::tick', fullPath: 'Player' }] }),
    };
    const handle = showClassTree({}, { tree });
    const input = handle.searchInput;

    // 1. With active search text: Escape clears search AND stops propagation (sheet stays open)
    input.value = 'Player';
    input.dispatchEvent({ type: 'keydown', key: 'Enter' });
    const escClear = { type: 'keydown', key: 'Escape' };
    input.dispatchEvent(escClear);
    assert.equal(escClear.defaultPrevented, true);
    assert.equal(escClear.propagationStopped, true, 'Escape clearing search must stopPropagation so sheet does not close');
    assert.equal(input.value, '');

    // 2. When already empty at root: Escape does NOT stop propagation (allows sheet to close)
    const escEmpty = { type: 'keydown', key: 'Escape' };
    input.dispatchEvent(escEmpty);
    assert.equal(escEmpty.propagationStopped, false, 'Escape on empty root view must bubble to close sheet');

    handle.close();
  });
});

test('R3-T5-02: showStrings includes __objc_methname / __swift5_reflstr / dynamic collection regions instead of empty view', async () => {
  await withFakeGlobals(async ({ doc }) => {
    const { showStrings } = await import('../js/ui/panels/navigation.js');
    const textRegion = { id: 'r-text', section: '__text', name: '__text', vmAddr: 0x1000n, size: 0x1000n, exec: true };
    const methRegion = { id: 'r-meth', section: '__objc_methname', name: '__objc_methname', vmAddr: 0x2000n, size: 0x400n };
    const swiftRegion = { id: 'r-swift', section: '__swift5_reflstr', name: '__swift5_reflstr', vmAddr: 0x3000n, size: 0x400n };
    const customRegion = { id: 'r-custom', section: '.rodata', name: '.rodata', vmAddr: 0x4000n, size: 0x400n };

    const fileInfo = { name: 'app.bin' };
    const app = {
      backend: { gen: 1 },
      store: {
        get: (k) => {
          if (k === 'fileInfo') return fileInfo;
          if (k === 'regions') return [textRegion, methRegion, swiftRegion];
          if (k === 'currentRegion') return textRegion;
          return null;
        },
      },
      ensureStrings: async () => [
        { addr: 0x2000n, text: 'initWithFrame:', region: methRegion },
        { addr: 0x3000n, text: 'SwiftProp', region: swiftRegion },
        { addr: 0x4000n, text: 'RodataString', region: customRegion },
      ],
    };

    showStrings(app);
    await new Promise((r) => setTimeout(r, 20));

    const chipLabels = doc.querySelectorAll('.chips .chip').map((c) => c.textContent);
    assert.ok(chipLabels.includes('__objc_methname'), 'must include __objc_methname chip');
    assert.ok(chipLabels.includes('__swift5_reflstr'), 'must include __swift5_reflstr chip');
    assert.ok(chipLabels.includes('.rodata'), 'must dynamically add collection region chip');

    const rowsText = doc.querySelectorAll('ul.list li').map((li) => li.textContent).join(' ');
    assert.match(rowsText, /initWithFrame:/, 'must render extracted strings instead of strings.none');
  });
});

test('R3-T5-03: showJump sectionEnd uses totalRowsBig - 1n and guards empty viewer', async () => {
  await withFakeGlobals(async ({ doc }) => {
    const { showJump } = await import('../js/ui/panels/navigation.js');
    const bigTotal = BigInt(Number.MAX_SAFE_INTEGER) + 42n;
    const jumps = [];
    const region = { id: 'r0', name: '__text', vmAddr: 0x1000n, size: 0x8000n };
    const app = {
      store: { get: (k) => (k === 'currentRegion' ? region : null), set() {} },
      currentSlice: () => null,
      viewer: {
        totalRows: Number.MAX_SAFE_INTEGER,
        totalRowsBig: bigTotal,
        goToRow: (r, where) => jumps.push([r, where]),
      },
    };

    showJump(app);
    const rows = doc.querySelectorAll('ul.list li');
    // rows[0]=groupRow, rows[1]=sectionStart, rows[2]=sectionEnd
    rows[2].click();
    assert.deepEqual(jumps, [[bigTotal - 1n, 'top']]);

    // Empty viewer must not jump to -1
    jumps.length = 0;
    app.viewer.totalRows = 0;
    app.viewer.totalRowsBig = 0n;
    showJump(app);
    const rowsEmpty = doc.querySelectorAll('ul.list li');
    rowsEmpty[2].click();
    assert.deepEqual(jumps, []);
  });
});

test('R3-T5-04: showSearch normalizes invalid searchKind from store to unified', async () => {
  await withFakeGlobals(async ({ doc }) => {
    const { showSearch } = await import('../js/ui/panels/search.js');
    const stored = { searchKind: 'bogus_kind', searchQuery: '' };
    const app = {
      backend: { gen: 1 },
      store: {
        get: (k) => (k === 'currentRegion' ? { id: 'r0', name: '__text', vmAddr: 0x1000n, size: 0x100n } : stored[k]),
        set: (patch) => Object.assign(stored, patch),
      },
    };

    showSearch(app);
    assert.equal(stored.searchKind, 'unified', 'invalid searchKind must normalize to unified');
    const chips = doc.querySelectorAll('.chips .chip');
    assert.equal(chips[0].getAttribute('aria-pressed'), 'true', 'unified chip must be pressed');
    const input = doc.querySelector('input');
    assert.ok(!input.placeholder.startsWith('search.ph.'), 'placeholder must not expose raw i18n key');
  });
});
