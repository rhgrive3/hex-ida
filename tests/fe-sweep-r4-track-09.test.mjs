import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang } from '../js/i18n.js';
import { installAssistant } from '../js/ai/ui/assistant.js';
import { openRename } from '../js/ai/ui/session-menu.js';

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
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur.tagName === 'HTML') return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get childNodes() { return this.children; }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i > 0 ? this.parentElement.children[i - 1] : null;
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
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.push(n);
    }
  }
  after(...nodes) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    let idx = parent.children.indexOf(this);
    if (idx < 0) return;
    for (const n of nodes) {
      if (!n || typeof n === 'string') continue;
      if (n.parentElement) n.remove();
      n.parentElement = parent;
      idx = parent.children.indexOf(this);
      parent.children.splice(idx + 1, 0, n);
    }
  }
  replaceWith(...nodes) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    const idx = parent.children.indexOf(this);
    if (idx < 0) return;
    const inserted = [];
    for (const n of nodes) {
      if (!n || typeof n === 'string') continue;
      if (n.parentElement) n.remove();
      n.parentElement = parent;
      inserted.push(n);
    }
    const curIdx = parent.children.indexOf(this);
    parent.children.splice(curIdx, 1, ...inserted);
    this.parentElement = null;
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
  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  focus() {}
  select() {}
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
  const overlays = new MiniEl('div');
  overlays.id = 'overlays';
  body.append(overlays);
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
      let prevented = false;
      let stopped = false;
      const event = {
        type,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
        ...ev,
      };
      for (const fn of [...(docListeners.get(type) || [])]) fn(event);
      return { prevented, stopped };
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
    const res = fn({ doc, win, body, overlays });
    if (res && typeof res.then === 'function') return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('[R4-T9-01] language switch re-renders cached assistant turns in the new locale', () => {
  withFakeUi(({ doc }) => {
    setLang('ja');
    const app = {
      store: {
        get: () => null,
        subscribe: () => () => {},
      },
    };
    const assistant = installAssistant(app, {});
    assert.ok(assistant);
    assistant.open({ focus: false });

    assistant.session.turns.push(
      { id: 'u-1', role: 'user', text: 'hello' },
      {
        id: 'a-1',
        role: 'assistant',
        status: 'error',
        mode: 'chat',
        style: 'beginner',
        scope: 'auto',
        activity: [],
        response: null,
        error: 'network-timeout',
        text: '',
      },
    );
    assistant.panel.update({ stick: false });

    let turnNode = assistant.panel.body.querySelector('.ai-turn-assistant');
    assert.ok(turnNode);
    assert.ok(turnNode.textContent.includes('回答を生成できませんでした。'));
    assert.ok(turnNode.textContent.includes('もう一度'));

    setLang('en');
    doc.dispatch('hex:language-changed');

    turnNode = assistant.panel.body.querySelector('.ai-turn-assistant');
    assert.ok(turnNode);
    assert.ok(turnNode.textContent.includes('The answer could not be produced.'));
    assert.ok(turnNode.textContent.includes('Retry'));
    assert.equal(turnNode.textContent.includes('もう一度'), false);

    assistant.destroy();
  });
});

test('[R4-T9-02] Escape during IME composition does not close the assistant panel', () => {
  withFakeUi(({ doc }) => {
    setLang('ja');
    const app = {
      store: {
        get: () => null,
        subscribe: () => () => {},
      },
    };
    const assistant = installAssistant(app, {});
    assert.ok(assistant);
    assistant.open({ focus: false });
    assert.equal(assistant.isOpen(), true);

    const r1 = doc.dispatch('keydown', { key: 'Escape', isComposing: true });
    assert.equal(assistant.isOpen(), true, 'isComposing Escape must not close assistant panel');
    assert.equal(r1.prevented, false);

    const r2 = doc.dispatch('keydown', { key: 'Escape', keyCode: 229 });
    assert.equal(assistant.isOpen(), true, 'keyCode 229 Escape must not close assistant panel');
    assert.equal(r2.prevented, false);

    const r3 = doc.dispatch('keydown', { key: 'Escape', isComposing: false, keyCode: 27 });
    assert.equal(assistant.isOpen(), false, 'non-composing Escape must still close assistant panel');
    assert.equal(r3.prevented, true);

    assistant.destroy();
  });
});

test('[R4-T9-03] Escape during IME composition does not close the rename dialog', () => {
  withFakeUi(({ doc, overlays }) => {
    const session = {
      current: { id: 'c1', title: '元の名前' },
      renameConversation() {},
    };
    const dialog = openRename({ session, ja: true });
    assert.equal(overlays.contains(dialog.root), true);

    const r1 = doc.dispatch('keydown', { key: 'Escape', isComposing: true });
    assert.equal(overlays.contains(dialog.root), true, 'isComposing Escape must not close rename dialog');
    assert.equal(r1.prevented, false);

    const r2 = doc.dispatch('keydown', { key: 'Escape', keyCode: 229 });
    assert.equal(overlays.contains(dialog.root), true, 'keyCode 229 Escape must not close rename dialog');
    assert.equal(r2.prevented, false);

    const r3 = doc.dispatch('keydown', { key: 'Escape', isComposing: false, keyCode: 27 });
    assert.equal(overlays.contains(dialog.root), false, 'non-composing Escape must still close rename dialog');
    assert.equal(r3.prevented, true);
  });
});
