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
      this.scrollHeight = 40;
      this.scrollTop = 0;
      this.clientHeight = 40;
    }
    get className() { return this._className; }
    set className(val) { this.classList._setFromString(val); }
    get textContent() { return this._textContent; }
    set textContent(val) { this._textContent = String(val ?? ''); }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get previousElementSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }
    getBoundingClientRect() { return { left: 10, top: 10, width: 80, height: 24, bottom: 34, right: 90 }; }
    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'id') this.id = str;
    }
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
    removeAttribute(name) { this.attributes.delete(name); }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n.parentNode) n.remove();
        n.parentNode = this;
        this.childNodes.push(n);
      }
    }
    prepend(...nodes) {
      for (const node of nodes.reverse()) {
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.childNodes.unshift(node);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    after(...nodes) {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.parentNode) n.remove();
        n.parentNode = this.parentNode;
        this.parentNode.childNodes.splice(idx + 1 + i, 0, n);
      }
    }
    replaceWith(node) {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (node.parentNode) node.remove();
      node.parentNode = this.parentNode;
      this.parentNode.childNodes[idx] = node;
      this.parentNode = null;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    focus() { this.ownerDocument.activeElement = this; }
    select() { this._selected = true; }
    click() { this.dispatchEvent({ type: 'click' }); }
    requestSubmit() { this.dispatchEvent({ type: 'submit' }); }
    matches(selector) {
      return selector.split(',').some((part) => matchesSimple(this, part.trim()));
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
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
    if (sel.includes(':not([tabindex="-1"])')) {
      const base = sel.replace(':not([tabindex="-1"])', '');
      return matchesSimple(el, base) && el.getAttribute('tabindex') !== '-1';
    }
    if (sel.includes(':not([disabled])')) {
      const base = sel.replace(':not([disabled])', '');
      return matchesSimple(el, base) && !el.disabled;
    }
    const tokens = sel.match(/(?:#[^.#\[]+|\.[^.#\[]+|\[[^\]]+\]|^[a-zA-Z0-9_-]+)/g) || [];
    if (!tokens.length) return false;
    for (const tok of tokens) {
      if (tok.startsWith('#')) { if (el.id !== tok.slice(1)) return false; }
      else if (tok.startsWith('.')) { if (!el.classList.contains(tok.slice(1))) return false; }
      else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1);
        const eq = inner.indexOf('=');
        if (eq === -1) { if (el.getAttribute(inner) == null && !(inner in el)) return false; }
        else {
          const k = inner.slice(0, eq);
          const v = inner.slice(eq + 1).replace(/^"|"$/g, '');
          if (el.getAttribute(k) !== v) return false;
        }
      } else {
        if (el.tagName !== tok.toUpperCase()) return false;
      }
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
  doc.documentElement.lang = 'ja';
  doc.body = new FakeElement('body', doc);
  doc.documentElement.append(doc.body);
  doc.activeElement = doc.body;
  const overlays = new FakeElement('div', doc);
  overlays.id = 'overlays';
  doc.body.append(overlays);
  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.createElementNS = (_ns, tag) => new FakeElement(tag, doc);
  doc.getElementById = (id) => doc.documentElement.querySelector('#' + id);
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel);
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel);

  const win = new FakeEventTarget();
  win.innerWidth = 1280;
  win.innerHeight = 800;
  win.matchMedia = () => ({ matches: false });
  win.document = doc;

  return { doc, win, overlays };
}

function withFakeGlobals(fn) {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    localStorage: globalThis.localStorage,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  const { doc, win, overlays } = createFakeDom();
  const storageMap = new Map();
  const fakeStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(String(k), String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };
  const rafQueue = new Map();
  let rafSeq = 0;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = fakeStorage;
  globalThis.requestAnimationFrame = (cb) => {
    const id = ++rafSeq;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  const flushRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };
  const restore = () => {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
    globalThis.localStorage = prev.localStorage;
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
  };
  return Promise.resolve()
    .then(() => fn({ doc, win, overlays, fakeStorage, rafQueue, flushRaf }))
    .finally(restore);
}

test('T9-01: IME composition Enter does not submit composer or rename dialog', async () => {
  await withFakeGlobals(async ({ doc, overlays, flushRaf }) => {
    const { AiSession } = await import('../js/ai/ui/session.js');
    const { createPanel } = await import('../js/ai/ui/panel.js');
    const { openRename } = await import('../js/ai/ui/session-menu.js');

    const session = new AiSession({ engine: null, storage: null });
    const asked = [];
    const panel = createPanel({
      session,
      handlers: {
        onMode() {}, onStyle() {}, onScope() {}, onClose() {}, onCancel() {},
        onAsk(q) { asked.push(q); return true; },
        onRetry() {}, onFollowup() {}, onTerm() {}, onAction() {}, onVerify() {},
        onContextTap() {}, contextLabel: () => ({ label: '', actionable: false }), proposalsFor: () => [],
      },
    });
    doc.body.append(panel.root);
    panel.input.value = 'にほんご';

    panel.input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true });
    panel.input.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 229 });
    assert.deepEqual(asked, [], 'IME Enter must not submit composer');

    panel.input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false });
    assert.deepEqual(asked, ['にほんご'], 'non-composing Enter submits composer');

    session.current.title = '旧タイトル';
    const dialog = openRename({ session, ja: true });
    flushRaf();
    const renameInput = dialog.root.querySelector('.ai-dialog-input');
    renameInput.value = '新タイトル';
    renameInput.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true });
    renameInput.dispatchEvent({ type: 'keydown', key: 'Enter', keyCode: 229 });
    assert.equal(session.current.title, '旧タイトル', 'IME Enter must not commit rename');
    assert.equal(dialog.root.isConnected, true);

    renameInput.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false });
    assert.equal(session.current.title, '新タイトル');
    assert.equal(dialog.root.isConnected, false);
    panel.destroy();
  });
});

test('T9-02: ask() while session.busy does not mutate mode/style/scope', async () => {
  await withFakeGlobals(async () => {
    const { installAssistant } = await import('../js/ai/ui/assistant.js');
    let resolveTurn;
    const app = {
      store: { get: () => null, subscribe: () => () => {} },
    };
    const assistant = installAssistant(app, {});
    assistant.session.engine = {
      run: () => new Promise((res) => { resolveTurn = res; }),
    };

    const first = assistant.ask('first question');
    await Promise.resolve();
    assert.equal(assistant.session.busy, true);
    assert.equal(assistant.session.mode, 'chat');
    assert.equal(assistant.session.style, 'beginner');
    assert.equal(assistant.session.scope, 'auto');

    const second = assistant.ask('verify hypothesis', { mode: 'agent', style: 'analyst', scope: 'binary' });
    assert.equal(second, null);
    assert.equal(assistant.session.mode, 'chat', 'mode must not mutate while busy');
    assert.equal(assistant.session.style, 'beginner', 'style must not mutate while busy');
    assert.equal(assistant.session.scope, 'auto', 'scope must not mutate while busy');

    resolveTurn({ answer: 'done' });
    await first;
    assistant.destroy();
  });
});

test('T9-03: cancel immediately clears launcher running state and never sets unread on late settlement', async () => {
  const { launcherStateForSessionEvent } = await import('../js/ai/ui/launcher-state.js');
  assert.equal(launcherStateForSessionEvent('cancel', false), 'idle');
  assert.equal(launcherStateForSessionEvent('cancel', true), 'running');

  await withFakeGlobals(async () => {
    const { installAssistant } = await import('../js/ai/ui/assistant.js');
    let resolveTurn;
    const app = {
      store: { get: () => null, subscribe: () => () => {} },
    };
    const assistant = installAssistant(app, {});
    assistant.session.engine = {
      run: () => new Promise((res) => { resolveTurn = res; }),
    };

    const turnPromise = assistant.ask('slow question');
    await Promise.resolve();
    assert.equal(assistant.launcher.root.dataset.state, 'running');
    assert.equal(assistant.launcher.root.getAttribute('aria-busy'), 'true');

    assistant.session.cancel();
    assert.equal(assistant.launcher.root.dataset.state, 'idle', 'cancel must clear running state immediately');
    assert.equal(assistant.launcher.root.getAttribute('aria-busy'), null);

    assistant.close();
    resolveTurn({ answer: 'late cancelled answer' });
    await turnPromise;
    assert.equal(assistant.launcher.root.dataset.unread, '', 'cancelled turn must not increment unread');
    assert.equal(assistant.launcher.root.dataset.state, 'idle', 'cancelled turn must not trigger attention');
    assistant.destroy();
  });
});

test('T9-04: openModelMenu marks active provider even when stored as alias (chatgpt/worker)', async () => {
  await withFakeGlobals(async ({ doc }) => {
    const { AiSession } = await import('../js/ai/ui/session.js');
    const { normalizeCapabilities } = await import('../js/ai/ui/model-picker.js');
    const { openModelMenu } = await import('../js/ai/ui/session-menu.js');

    const session = new AiSession({ engine: null, storage: null });
    session.setSelection({ provider: 'chatgpt', model: 'gpt-5' });
    const capabilities = normalizeCapabilities({
      providers: [
        { id: 'chatgpt-web', label: 'ChatGPT Web', models: [{ id: 'gpt-5', label: 'GPT-5' }] },
        { id: 'gemini', label: 'Gemini', models: [{ id: 'gemini-2.5', label: 'Gemini 2.5' }] },
      ],
    });
    const btn = doc.createElement('button');
    doc.body.append(btn);
    openModelMenu({ button: btn, session, capabilities, ja: false });

    const items = doc.querySelectorAll('#overlays .menu [role="menuitem"]');
    assert.ok(items.length >= 3);
    assert.match(items[0].textContent, /^✓ ChatGPT Web/);
    assert.equal(items[0].getAttribute('aria-current'), 'true');
  });
});

test('#10172: session names retain literal suffixes on touch and desktop', async () => {
  await withFakeGlobals(async ({ doc, win }) => {
    const { openSessionMenu } = await import('../js/ai/ui/session-menu.js');
    const { closeMenu } = await import('../js/ui.js');
    const button = doc.createElement('button');
    doc.body.append(button);
    const conversations = [{ id: 'a', title: '調査 (1)' }, { id: 'b', title: '調査 (2)' }];
    const session = { current: conversations[1], list: () => conversations };
    for (const touch of [true, false]) {
      win.matchMedia = query => ({ matches: touch && query === '(hover: none)' });
      try {
        openSessionMenu({ button, session });
        const items = doc.querySelectorAll('#overlays .menu [role="menuitem"]');
        assert.equal(items[1].textContent, '調査 (1)');
        assert.equal(items[2].textContent, '✓ 調査 (2)');
        assert.equal(items[2].getAttribute('aria-current'), 'true');
        assert.equal(doc.querySelector('#overlays .menu .menu-key'), null);
      } finally {
        closeMenu();
      }
    }
  });
});

test('T9-05: switching from session menu to scope menu resets previous aria-expanded', async () => {
  await withFakeGlobals(async ({ doc }) => {
    const { AiSession } = await import('../js/ai/ui/session.js');
    const { createPanel } = await import('../js/ai/ui/panel.js');

    const session = new AiSession({ engine: null, storage: null });
    const panel = createPanel({
      session,
      handlers: {
        onMode() {}, onStyle() {}, onScope() {}, onClose() {}, onCancel() {},
        onAsk() { return true; }, onRetry() {}, onFollowup() {}, onTerm() {}, onAction() {}, onVerify() {},
        onContextTap() {}, contextLabel: () => ({ label: '', actionable: false }), proposalsFor: () => [],
      },
    });
    doc.body.append(panel.root);
    const sessionBtn = panel.root.querySelector('.ai-session-button');
    const scopeChip = panel.root.querySelector('.ai-scope-chip');

    sessionBtn.click();
    assert.equal(sessionBtn.getAttribute('aria-expanded'), 'true');

    scopeChip.click();
    assert.equal(sessionBtn.getAttribute('aria-expanded'), 'false', 'opening scope menu must collapse sessionButton aria-expanded');
    assert.equal(scopeChip.getAttribute('aria-expanded'), 'true');

    const menuEl = doc.querySelector('#overlays .menu');
    const check = menuEl.querySelector('.menu-check');
    assert.equal(check.getAttribute('aria-hidden'), 'true');
    assert.equal(check.parentNode.childNodes[0], check);
    menuEl.remove();
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(scopeChip.getAttribute('aria-expanded'), 'false');
    panel.destroy();
  });
});

test('T9-06: openDelete moves focus into dialog, traps Tab, and stops Escape propagation', async () => {
  await withFakeGlobals(async ({ doc, flushRaf }) => {
    const { AiSession } = await import('../js/ai/ui/session.js');
    const { openDelete } = await import('../js/ai/ui/session-menu.js');

    const session = new AiSession({ engine: null, storage: null });
    const trigger = doc.createElement('button');
    doc.body.append(trigger);
    trigger.focus();

    const dialog = openDelete({ session, ja: false });
    flushRaf();
    const cancelBtn = dialog.root.querySelector('.ai-dialog-cancel');
    const confirmBtn = dialog.root.querySelector('.ai-dialog-confirm');
    assert.equal(doc.activeElement, cancelBtn, 'delete dialog must focus cancel button on open');

    confirmBtn.focus();
    const tabForward = { type: 'keydown', key: 'Tab', shiftKey: false };
    doc.dispatchEvent(tabForward);
    assert.equal(doc.activeElement, cancelBtn, 'Tab from last button wraps to first');

    const tabBack = { type: 'keydown', key: 'Tab', shiftKey: true };
    doc.dispatchEvent(tabBack);
    assert.equal(doc.activeElement, confirmBtn, 'Shift+Tab from first button wraps to last');

    const esc = { type: 'keydown', key: 'Escape' };
    doc.dispatchEvent(esc);
    assert.equal(esc.propagationStopped, true, 'Escape must stopPropagation');
    assert.equal(dialog.root.isConnected, false);
    assert.equal(doc.activeElement, trigger, 'closing dialog restores focus to trigger');
  });
});

test('T9-07: destroy() cancels running turn, pending rAF, saveTimer, and in-flight capability load', async () => {
  await withFakeGlobals(async ({ rafQueue }) => {
    const { installAssistant } = await import('../js/ai/ui/assistant.js');
    let resolveCap;
    const app = {
      store: { get: () => null, subscribe: () => () => {} },
    };
    const assistant = installAssistant(app, {});
    let selectionAppliedAfterDestroy = false;
    const origSetSelection = assistant.session.setSelection.bind(assistant.session);
    assistant.session.setSelection = (...args) => {
      selectionAppliedAfterDestroy = true;
      return origSetSelection(...args);
    };
    assistant.session.engine = {
      run: () => new Promise(() => {}),
      aiCapabilities: () => new Promise((res) => { resolveCap = res; }),
      aiStatus: () => ({ ready: true }),
      getAISelection: () => ({ provider: 'gemini', model: 'gemini-2.5' }),
    };

    assistant.open();
    assert.ok(rafQueue.size > 0, 'openPanel schedules focus rAF');
    assistant.ask('long turn');
    await Promise.resolve();
    assert.equal(assistant.session.busy, true);

    assistant.destroy();
    assert.equal(assistant.session.busy, false, 'destroy must cancel active turn');
    assert.equal(assistant.session.saveTimer, null, 'destroy must flush/clear saveTimer');
    assert.equal(rafQueue.size, 0, 'destroy must cancel pending focus rAF');

    if (resolveCap) resolveCap({ providers: [{ id: 'gemini', label: 'Gemini' }] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(selectionAppliedAfterDestroy, false, 'late capability load must not mutate destroyed panel/session');
  });
});

test('T9-08: corrupted storage entries do not crash or wipe history/bindings', async () => {
  const { createConversationStore, reviveConversation, STORAGE_KEY } = await import('../js/ai/ui/conversations.js');
  const { createAiEngine } = await import('../js/ai/ui/bridge.js');

  const revived = reviveConversation({ id: 'c-bad', turns: [null, 42, { role: 'user', text: 'hello' }] }, 'bin1');
  assert.equal(revived.turns.length, 1);
  assert.equal(revived.turns[0].text, 'hello');

  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
  map.set(`${STORAGE_KEY}.index`, JSON.stringify(['corrupt-array']));
  map.set(`${STORAGE_KEY}.bin1`, JSON.stringify([null, { id: 'c1', turns: [null, { role: 'user', text: 'ok' }] }]));
  const store = createConversationStore({ namespace: 'bin1', storage });
  const loaded = store.load();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].turns.length, 1);
  assert.equal(loaded[0].turns[0].text, 'ok');

  await withFakeGlobals(async ({ fakeStorage }) => {
    fakeStorage.setItem('hex.ai.conversation-sessions.v1', JSON.stringify('corrupted-string'));
    const engine = createAiEngine({ store: { get: () => null } });
    assert.equal(engine.forgetAIConversation('0'), false, 'corrupted string JSON must not populate index keys');
  });
});

test('T9-09: deleteSession falls back to persisted project session when localStorage map lacks binding', async () => {
  await withFakeGlobals(async () => {
    const { createAiEngine } = await import('../js/ai/ui/bridge.js');
    const persisted = {
      id: 'sess-persisted-1',
      conversationId: 'c-persisted-1',
      binaryId: 'content:deadbeef',
      binaryIdentity: { id: 'content:deadbeef', kind: 'content-derived', confidence: 'strong', state: 'ready', hash: 'deadbeef' },
      projectId: 'proj-1',
      runtimeSessionId: null,
      runtimeSessionState: 'unknown',
    };
    const project = {
      id: 'proj-1',
      binary: { hash: 'deadbeef' },
      findings: { investigationSessions: [persisted] },
    };
    let autosaved = 0;
    const app = {
      store: { get: () => null },
      backend: { contentHash: 'deadbeef' },
      workspace: {
        project,
        autosave: () => { autosaved++; return true; },
      },
    };
    const engine = createAiEngine(app);
    const deleted = await engine.deleteSession('c-persisted-1', { reason: 'user-delete' });
    assert.equal(deleted, true);
    assert.equal(project.findings.investigationSessions.length, 0);
    assert.ok(autosaved >= 1);
  });
});
