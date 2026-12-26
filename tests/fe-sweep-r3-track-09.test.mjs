import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setLang } from '../js/i18n.js';
import { installAssistant } from '../js/ai/ui/assistant.js';
import { createAiEngine } from '../js/ai/ui/bridge.js';

class MiniClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const n of names) if (n) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.set.add(name); else this.set.delete(name);
    return next;
  }
  contains(name) { return this.set.has(name); }
}

class MiniEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.classList = new MiniClassList();
    this.attrs = new Map();
    this.dataset = {};
    this.style = { setProperty() {}, getPropertyValue() { return ''; } };
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.title = '';
    this.placeholder = '';
    this.value = '';
    this._text = '';
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this.clientHeight = 100;
  }
  set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classList.set].join(' '); }
  get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v ?? ''); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  removeAttribute(k) { this.attrs.delete(k); }
  append(...nodes) {
    for (const n of nodes) {
      if (!n || typeof n === 'string') continue;
      n.parentElement = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    const i = this.parentElement.children.indexOf(this);
    if (i >= 0) this.parentElement.children.splice(i, 1);
    this.parentElement = null;
  }
  focus() {}
  addEventListener(type, fn) {
    let arr = this.listeners.get(type);
    if (!arr) { arr = []; this.listeners.set(type, arr); }
    arr.push(fn);
  }
  removeEventListener(type, fn) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
  }
  click() {
    for (const fn of [...(this.listeners.get('click') || [])]) {
      fn({ type: 'click', target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
    }
  }
  matches(sel) {
    return sel.split(',').some((part) => {
      const s = part.trim();
      if (!s) return false;
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      if (s.startsWith('#')) return this.id === s.slice(1);
      return this.tagName === s.toUpperCase();
    });
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

function withFakeUi(fn, { querySelector = () => null } = {}) {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const docEl = new MiniEl('html');
  const body = new MiniEl('body');
  docEl.append(body);
  const docListeners = new Map();
  const winListeners = new Map();

  const doc = {
    documentElement: docEl,
    body,
    activeElement: body,
    createElement: (tag) => new MiniEl(tag),
    createElementNS: (_ns, tag) => new MiniEl(tag),
    getElementById: (id) => body.querySelector(`#${id}`),
    querySelector,
    addEventListener(type, fn) {
      let arr = docListeners.get(type);
      if (!arr) { arr = []; docListeners.set(type, arr); }
      arr.push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    dispatch(type, ev = {}) {
      for (const fn of [...(docListeners.get(type) || [])]) fn({ type, preventDefault() {}, stopPropagation() {}, ...ev });
    },
  };
  const win = {
    innerWidth: 1200,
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
  };
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  const restore = () => {
    setLang('ja');
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  };
  try {
    const res = fn({ doc, win, body });
    if (res && typeof res.then === 'function') return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('[R3-T9-01, R3-T9-02, R3-T9-03, R3-T9-04] assistant honors open({ mode }), Escape parked-sheet selector, data-selection context tap, and language change', () => {
  let lastOverlayQuery = null;
  let overlayOpen = false;
  withFakeUi(({ doc }) => {
    setLang('ja');
    const jumped = [];
    const app = {
      store: {
        get(k) {
          if (k === 'fileInfo') return { name: 'demo.bin', format: 'macho' };
          if (k === 'currentRegion') return { id: 'data', name: '__DATA', exec: false, vmAddr: 0x2000n, size: 0x100n };
          if (k === 'regions') return [{ id: 'data', name: '__DATA', exec: false, vmAddr: 0x2000n, size: 0x100n }];
          return null;
        },
        subscribe: () => () => {},
      },
      viewer: {
        rangeMode: true,
        selectedRow: -1,
        selectionRange: () => ({ start: 0, end: 2, count: 3 }),
        rowAddress: () => null, // tests R3-T9-03 null address formatting
      },
      goToAddress: (addr) => { jumped.push(addr); return true; },
    };

    const assistant = installAssistant(app, { router: { navigate: (p) => { jumped.push(p); return true; } } });
    assert.ok(assistant);

    // R3-T9-01: open({ mode: 'agent' }) switches mode both when closed and when already open
    assistant.open({ mode: 'agent' });
    assert.equal(assistant.isOpen(), true);
    assert.equal(assistant.session.mode, 'agent');
    assistant.open({ mode: 'chat' });
    assert.equal(assistant.session.mode, 'chat');

    // R3-T9-03: null selection address must not produce "null · 3 rows" and must not be actionable
    const chip = assistant.panel.root.querySelector('.ai-context-chip');
    assert.equal(chip.textContent.includes('null'), false);
    assert.equal(chip.disabled, true);

    // Now provide a data-region selection address (no function) -> chip is actionable and navigates via open-address
    app.viewer.rowAddress = () => 0x2010n;
    assistant.panel.update({ stick: false });
    assert.equal(chip.disabled, false);
    chip.click();
    assert.ok(jumped.length > 0, 'tapping context chip on data selection must navigate to address');

    // R3-T9-04: hex:language-changed updates static labels on panel and launcher
    setLang('en');
    doc.dispatch('hex:language-changed');
    assert.equal(assistant.panel.root.dataset.locale, 'en');
    assert.equal(assistant.panel.input.placeholder, 'Ask about this screen');
    assert.equal(assistant.launcher.root.title, 'AI assistant');
    const modeTexts = assistant.panel.root.querySelectorAll('.ai-seg').map((b) => b.textContent);
    assert.ok(modeTexts.includes('Agent') && modeTexts.includes('Chat'));

    // R3-T9-02: Escape ignores parked sheets and closes assistant, but yields to open popovers
    overlayOpen = true;
    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(assistant.isOpen(), true, 'Escape must yield when an open overlay/popover is present');
    assert.ok(lastOverlayQuery.includes('#overlays .sheet:not(.parked)'));
    assert.ok(lastOverlayQuery.includes('.hex-popover:not([data-open="false"])'));

    overlayOpen = false;
    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(assistant.isOpen(), false, 'Escape must close assistant when only parked sheets exist');

    assistant.destroy();
  }, {
    querySelector: (sel) => {
      lastOverlayQuery = sel;
      return overlayOpen ? {} : null;
    },
  });
});

test('[R3-T9-05] bridge.js localizes session-rebind and core-unavailable activity labels', async () => {
  const activitiesEn = [];
  const activitiesJa = [];
  let calls = 0;
  const makeApp = () => ({ store: { get: () => null } });

  const makeEngine = () => createAiEngine(makeApp(), {
    loadCore: async () => ({
      async turn() {
        calls += 1;
        if (calls === 1) {
          const err = new Error('requested AI session belongs to a different binary or project');
          err.type = 'scope_violation';
          throw err;
        }
        return { answer: 'ok', sessionId: 's2' };
      },
    }),
  });

  try {
    setLang('en');
    const e1 = makeEngine();
    await e1.run({ question: 'hi', mode: 'chat', style: 'beginner', scope: 'auto', onActivity: (ev) => activitiesEn.push(ev) });
    assert.ok(activitiesEn.some((ev) => ev.type === 'session-rebind' && ev.label === 'Switched AI session to new analysis target'));

    calls = 0;
    setLang('ja');
    const e2 = makeEngine();
    await e2.run({ question: 'hi', mode: 'chat', style: 'beginner', scope: 'auto', onActivity: (ev) => activitiesJa.push(ev) });
    assert.ok(activitiesJa.some((ev) => ev.type === 'session-rebind' && ev.label === '新しい解析対象へ AI セッションを切り替えました。'));

    const bridgeSrc = fs.readFileSync('js/ai/ui/bridge.js', 'utf8');
    assert.ok(bridgeSrc.includes("pick('AI コアを利用できません', 'AI core unavailable')"));
  } finally {
    setLang('ja');
  }
});
