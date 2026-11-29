import test from 'node:test';
import assert from 'node:assert/strict';
import { createConversation, createConversationStore } from '../js/ai/ui/conversations.js';
import { AiSession } from '../js/ai/ui/session.js';
import { normalizeCapabilities } from '../js/ai/ui/model-picker.js';
import { createHexAIContext, analyzeModelAt } from '../js/ai/ui/hex-context-legacy.js';
import { clearExpandedTracker, openModelMenu, openRename, trackExpanded } from '../js/ai/ui/session-menu.js';
import { installAssistant } from '../js/ai/ui/assistant.js';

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
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this._doc = doc;
    this.parentElement = null;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this._className = '';
    this.classList = createMockClassList(this);
    this._listeners = [];
    this.disabled = false;
    this.hidden = false;
    this.value = '';
    this.title = '';
    this._textContent = '';
    this.isConnected = false;
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); this.classList._syncFromString(this._className); }
  get textContent() { return this._textContent || this.children.map((c) => c.textContent ?? c.nodeValue ?? '').join(''); }
  set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i > 0 ? this.parentElement.children[i - 1] : null;
  }
  _setConnected(on) {
    this.isConnected = on;
    for (const ch of this.children) ch._setConnected?.(on);
  }
  append(...nodes) {
    for (const n of nodes) {
      if (!n) continue;
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.push(n);
      if (this.isConnected) n._setConnected?.(true);
    }
  }
  after(node) {
    if (!this.parentElement || !node) return;
    if (node.parentElement) node.remove();
    const idx = this.parentElement.children.indexOf(this);
    node.parentElement = this.parentElement;
    this.parentElement.children.splice(idx + 1, 0, node);
    if (this.parentElement.isConnected) node._setConnected?.(true);
  }
  replaceChildren(...nodes) {
    for (const ch of this.children.slice()) ch.remove();
    this.append(...nodes);
  }
  replaceWith(node) {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) {
      this._setConnected(false);
      this.parentElement.children.splice(idx, 1, node);
      node.parentElement = this.parentElement;
      if (this.parentElement.isConnected) node._setConnected?.(true);
      this.parentElement = null;
    }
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
  getBoundingClientRect() { return { left: 10, top: 10, width: 80, height: 28, right: 90, bottom: 38 }; }
  focus() { if (this._doc) this._doc.activeElement = this; }
  select() {}
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  matches(sel) {
    const trimmed = sel.trim();
    if (trimmed.startsWith('#')) return this.id === trimmed.slice(1);
    if (trimmed.startsWith('[')) {
      const m = trimmed.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const val = this.getAttribute(m[1]);
      return m[2] === undefined ? val != null : val === m[2];
    }
    if (trimmed.includes(':not(')) {
      const base = trimmed.split(':')[0];
      return this.matches(base) && this.getAttribute('tabindex') !== '-1';
    }
    if (trimmed.includes('.')) {
      const [tag, ...classes] = trimmed.split('.');
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      return classes.every((c) => this.classList.contains(c));
    }
    return this.tagName === trimmed.toUpperCase();
  }
  querySelectorAll(selector) {
    const groups = selector.split(',').map((s) => s.trim().split(/\s+/).filter(Boolean));
    const out = [];
    const matchesChain = (node, parts) => {
      if (!node.matches(parts[parts.length - 1])) return false;
      let cur = node.parentElement;
      for (let i = parts.length - 2; i >= 0; i--) {
        while (cur && !cur.matches(parts[i])) cur = cur.parentElement;
        if (!cur) return false;
        cur = cur.parentElement;
      }
      return true;
    };
    const walk = (n) => {
      for (const ch of n.children || []) {
        if (groups.some((parts) => matchesChain(ch, parts))) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    this._listeners.push({ type, fn, capture });
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    this._listeners = this._listeners.filter((r) => !(r.type === type && r.fn === fn && r.capture === capture));
  }
  click() {
    for (const r of this._listeners.slice()) {
      if (r.type === 'click') r.fn({ currentTarget: this, target: this, preventDefault() {}, stopPropagation() {} });
    }
  }
}

function withMockDom(fn) {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const doc = {
    _listeners: [],
    activeElement: null,
    createElement(tag) { return new MockNode(tag, doc); },
    createElementNS(_ns, tag) { return new MockNode(tag, doc); },
    createTextNode(text) { return { nodeValue: String(text ?? '') }; },
    getElementById(id) {
      const walk = (n) => {
        if (n.id === id) return n;
        for (const ch of n.children || []) {
          const found = walk(ch);
          if (found) return found;
        }
        return null;
      };
      return walk(rootEl);
    },
    querySelector(sel) { return rootEl.querySelector(sel); },
    querySelectorAll(sel) { return rootEl.querySelectorAll(sel); },
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      this._listeners.push({ type, fn, capture });
    },
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
      this._listeners = this._listeners.filter((r) => !(r.type === type && r.fn === fn && r.capture === capture));
    },
    dispatchKey(init) {
      let prevented = false;
      const ev = {
        key: '', shiftKey: false, isComposing: false, keyCode: 0,
        ...init,
        get defaultPrevented() { return prevented; },
        preventDefault() { prevented = true; },
        stopPropagation() {},
      };
      for (const r of this._listeners.slice()) {
        if (r.type === 'keydown' && r.capture) r.fn(ev);
      }
      return ev;
    },
  };
  const rootEl = new MockNode('html', doc);
  rootEl.isConnected = true;
  const bodyEl = new MockNode('body', doc);
  const overlaysEl = new MockNode('div', doc);
  overlaysEl.id = 'overlays';
  bodyEl.append(overlaysEl);
  rootEl.append(bodyEl);
  doc.documentElement = rootEl;
  doc.body = bodyEl;
  doc.activeElement = bodyEl;

  const win = {
    innerWidth: 1200,
    matchMedia: () => ({ matches: false }),
    addEventListener() {},
    removeEventListener() {},
  };

  let nextRaf = 1;
  const rafs = new Map();
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = (cb) => { const id = nextRaf++; rafs.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafs.delete(id); };

  const cleanup = () => {
    clearExpandedTracker();
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCaf;
  };

  try {
    const out = fn({ doc, bodyEl, overlaysEl, rafs });
    if (out && typeof out.then === 'function') return out.finally(cleanup);
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('R2-T9-01: opening panel clears launcher attention state when idle', () => {
  withMockDom(() => {
    const app = {
      store: { get: () => null, subscribe: () => () => {} },
    };
    const assistant = installAssistant(app, {});
    assert.ok(assistant);

    // Simulate settled turn while panel is closed
    assistant.session.emit({ type: 'settled', turn: { status: 'done' } });
    assert.equal(assistant.launcher.root.dataset.state, 'attention');
    assert.equal(assistant.launcher.root.dataset.unread, '1');

    // Opening the panel must clear unread AND reset attention -> idle
    assistant.open();
    assert.equal(assistant.launcher.root.dataset.unread, '');
    assert.equal(assistant.launcher.root.dataset.state, 'idle');

    // Closing afterward must stay idle, not stuck on attention
    assistant.close();
    assert.equal(assistant.launcher.root.dataset.state, 'idle');
    assistant.destroy();
  });
});

test('R2-T9-02 & R2-T9-03: hex-context-legacy handles BigInt range selection and rejects blank strings in toBigInt', async () => {
  const baseRow = BigInt(Number.MAX_SAFE_INTEGER) + 10n;
  const app = {
    store: {
      get: (k) => {
        if (k === 'regions') return [{ vmAddr: 0n, size: 0x1000n }];
        if (k === 'canDisassemble') return true;
        if (k === 'architecture') return 'arm64';
        if (k === 'instructionAlignment') return 4;
        return null;
      },
    },
    viewer: {
      rangeMode: true,
      selectedRow: -1,
      selectionRange: () => ({ start: baseRow, end: baseRow + 2n, count: 3n }),
      rowAddress: (r) => 0x1000n + BigInt(r) * 4n,
      rowData: (r) => ({ address: 0x1000n + BigInt(r) * 4n, mnemonic: 'nop', operands: '' }),
    },
  };
  const ctx = createHexAIContext(app);

  // R2-T9-02: BigInt range selection must not throw TypeError
  const sel = ctx.selection;
  assert.ok(sel);
  assert.equal(sel.instructions.length, 3);
  assert.equal(sel.start, 0x1000n + baseRow * 4n);
  assert.equal(sel.end, 0x1000n + (baseRow + 2n) * 4n);

  // R2-T9-03: Blank strings must not coerce to 0n
  assert.equal(ctx.addressExists(''), false);
  assert.equal(ctx.addressExists('   '), false);
  assert.equal(await analyzeModelAt(app, ''), null);
  assert.equal(await analyzeModelAt(app, '   '), null);
});

test('R2-T9-04: createConversation normalizes corrupted non-string id and non-finite timestamps', () => {
  const conv = createConversation({ id: 123, createdAt: 'bad', updatedAt: NaN });
  assert.equal(conv.id, '123');
  assert.equal(Number.isFinite(conv.createdAt), true);
  assert.equal(Number.isFinite(conv.updatedAt), true);

  const backing = new Map();
  const storage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, String(v)),
    removeItem: (k) => backing.delete(k),
  };
  backing.set('test.conv.default', JSON.stringify([
    { id: 123, title: 'Old', updatedAt: 'corrupt', turns: [{ role: 'user', text: 'hi' }] },
  ]));
  const store = createConversationStore({ namespace: 'default', storage, key: 'test.conv' });
  const session = new AiSession({ storage: store });
  assert.ok(session.get(123), 'corrupted numeric id must be addressable via session.get');
  assert.equal(session.switchTo(123), true);
  assert.equal(session.renameConversation(123, 'Renamed'), true);
  assert.equal(session.deleteConversation(123), true);
});

test('R2-T9-05: model-picker ignores empty and whitespace-only model/reasoning strings', () => {
  const caps = normalizeCapabilities({
    providers: [{
      id: 'gemini',
      models: ['', '   ', 'gemini-2.5-pro'],
      reasoning: ['', '  ', 'high'],
    }],
  });
  assert.equal(caps.providers.length, 1);
  assert.deepEqual(caps.providers[0].models.map((m) => m.id), ['gemini-2.5-pro']);
  assert.deepEqual(caps.providers[0].reasoning.map((r) => r.id), ['high']);
});

test('R2-T9-06/R2-T9-07/R2-T9-08: session-menu expanded tracker cleanup, busy guard in model actions, and dialog Tab trap', async () => {
  await withMockDom(async ({ doc, bodyEl, overlaysEl }) => {
    // R2-T9-06: trackExpanded stops when button is disconnected or clearExpandedTracker is called
    const btn = doc.createElement('button');
    bodyEl.append(btn);
    const fakeMenu = doc.createElement('div');
    fakeMenu.className = 'menu';
    overlaysEl.append(fakeMenu);

    trackExpanded(btn);
    assert.equal(btn.getAttribute('aria-expanded'), 'true');
    btn.remove();
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(btn.getAttribute('aria-expanded'), 'false', 'disconnected button must stop polling and reset aria-expanded');

    // R2-T9-07: openModelMenu item action refuses to mutate selection if session becomes busy after menu opened
    bodyEl.append(btn);
    const session = new AiSession({ storage: null });
    session.setSelection({ provider: 'gemini', model: 'm1', reasoning: 'low' });
    const caps = normalizeCapabilities({
      providers: [
        { id: 'gemini', models: ['m1', 'm2'], reasoning: ['low', 'high'] },
        { id: 'chatgpt-web', models: ['gpt-5'] },
      ],
    });
    let changed = 0;
    openModelMenu({ button: btn, session, capabilities: caps, ja: false, onChange: () => { changed++; } });
    const menuItems = overlaysEl.querySelectorAll('.menu [role="menuitem"]');
    assert.ok(menuItems.length >= 2);
    // Session becomes busy while menu is open
    session.busy = true;
    menuItems[1].click(); // attempt to switch provider to chatgpt-web
    assert.equal(session.provider, 'gemini', 'busy session must ignore stale model menu click');
    assert.equal(changed, 0);
    session.busy = false;
    clearExpandedTracker();

    // R2-T9-08: openDialog traps Tab even when document.activeElement is outside the dialog
    const dialog = openRename({ session, ja: false });
    doc.activeElement = bodyEl; // outside dialog (e.g. before rAF initial focus)
    const tabEv = doc.dispatchKey({ key: 'Tab', shiftKey: false });
    assert.equal(tabEv.defaultPrevented, true, 'Tab with focus outside dialog must be prevented');
    assert.equal(dialog.root.contains(doc.activeElement), true, 'Tab must pull focus back inside dialog');
    dialog.close();
  });
});
