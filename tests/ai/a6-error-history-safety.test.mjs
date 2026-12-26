import test from 'node:test';
import assert from 'node:assert/strict';
import { AIRuntime } from '../../js/ai/runtime.js';
import { AIError } from '../../js/ai/schema.js';
import { requestJSON } from '../../js/ai/transport.js';
import { humanError, classifyErrorKind } from '../../js/ai/control/runtime-support.js';
import { createAiEngine } from '../../js/ai/ui/bridge.js';
import { AiSession } from '../../js/ai/ui/session.js';
import { normalizeCapabilities, selectionLabel } from '../../js/ai/ui/model-picker.js';
import { openModelMenu, clearExpandedTracker } from '../../js/ai/ui/session-menu.js';
import { renderAnswer } from '../../js/ai/render/answer.js';
import { renderAssistantTurn } from '../../js/ai/render/message.js';

function makeMinimalDom() {
  const makeNode = (tagName) => {
    const node = {
      tagName: String(tagName || 'div').toUpperCase(),
      nodeType: 1,
      className: '',
      children: [],
      childNodes: [],
      dataset: {},
      attributes: {},
      listeners: {},
      textContentValue: '',
      href: '',
      tabIndex: -1,
      disabled: false,
      hidden: false,
      style: {},
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() { return false; },
      },
      append(...items) {
        for (const item of items) {
          if (item == null) continue;
          const child = typeof item === 'string'
            ? { nodeType: 3, nodeValue: item, textContent: item }
            : item;
          this.childNodes.push(child);
          if (child.nodeType === 1) this.children.push(child);
        }
      },
      replaceChildren(...items) {
        this.childNodes = [];
        this.children = [];
        this.append(...items);
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] ?? null; },
      addEventListener(type, fn) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(fn);
      },
      click() {
        for (const fn of this.listeners.click || []) fn({ preventDefault() {}, currentTarget: this });
      },
      getBoundingClientRect() { return { left: 0, top: 0, width: 80, height: 24, bottom: 24 }; },
      querySelectorAll() { return []; },
      querySelector() { return null; },
      remove() {},
      get textContent() {
        if (this.childNodes.length) return this.childNodes.map((c) => c.nodeType === 3 ? c.nodeValue : c.textContent).join('');
        return this.textContentValue;
      },
      set textContent(v) {
        this.textContentValue = String(v ?? '');
        this.childNodes = [];
        this.children = [];
      },
    };
    return node;
  };
  const overlays = makeNode('div');
  overlays.id = 'overlays';
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  const body = makeNode('body');
  globalThis.document = {
    body,
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ nodeType: 3, nodeValue: String(text ?? ''), textContent: String(text ?? '') }),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  return {
    overlays,
    restore() {
      clearExpandedTracker();
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
    },
  };
}

test('requestJSON and humanError distinguish 401, 501, 429, network, invalid JSON, and cancelled', async () => {
  const cases = [
    {
      name: '401',
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'invalid_session', message: 'Unauthorized' } }), { status: 401 }),
      expectedKind: 'auth_error',
      expectedText: /401|認証/,
    },
    {
      name: '501',
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'not_implemented', message: 'Not implemented' } }), { status: 501 }),
      expectedKind: 'not_implemented',
      expectedText: /501|機能未対応/,
    },
    {
      name: '429',
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'rate_limited', message: 'Rate limited' } }), { status: 429 }),
      expectedKind: 'rate_limited',
      expectedText: /429|レート制限/,
    },
    {
      name: 'network',
      fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
      expectedKind: 'network_error',
      expectedText: /ネットワーク/,
    },
    {
      name: 'invalid_json',
      fetchImpl: async () => new Response('<<<not json>>>', { status: 200 }),
      expectedKind: 'invalid_json',
      expectedText: /JSON/,
    },
  ];

  const messages = new Set();
  for (const c of cases) {
    let caught = null;
    try {
      await requestJSON('/api/ai/turn', { goal: 'test' }, { fetchImpl: c.fetchImpl });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof AIError, `${c.name} should throw AIError`);
    assert.equal(classifyErrorKind(caught), c.expectedKind, `${c.name} kind`);
    const label = humanError(caught);
    assert.match(label, c.expectedText, `${c.name} humanError`);
    messages.add(label);
  }
  assert.equal(messages.size, cases.length, 'each error kind produces a distinct user message');

  const cancelled = new AIError('cancelled', 'Cancelled');
  assert.equal(classifyErrorKind(cancelled), 'cancelled');
  assert.match(humanError(cancelled), /停止/);
});

// REG-AI-ERROR-LOCALE: with the UI in English the provider error labels are
// English (they were Japanese-only, so an English UI showed
// "The answer could not be produced. バックエンド未実装（501）…").
test('REG-AI-ERROR-LOCALE: humanError follows the UI language', async () => {
  const { setLang, lang: getLang } = await import('../../js/i18n.js');
  const prior = getLang();
  try {
    setLang('en');
    let caught = null;
    try {
      await requestJSON('/api/ai/turn', { goal: 'test' }, { fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'not_implemented', message: 'Not implemented' } }), { status: 501 }) });
    } catch (err) { caught = err; }
    const label = humanError(caught);
    assert.match(label, /^Backend not implemented \(501\)/, label);
    assert.doesNotMatch(label, /[\u3040-\u30ff\u4e00-\u9fff]/, 'no Japanese text in the English UI');
    const providerGeneric = humanError(new AIError('provider_error', 'Detail', { status: 500, errorKind: '__unmapped_kind__' }));
    for (const kind of ['auth_error', 'not_implemented', 'not_configured', 'rate_limited', 'invalid_json', 'network_error']) {
      const msg = humanError(new AIError('provider_error', 'Detail', { status: 500, errorKind: kind }));
      assert.doesNotMatch(msg, /[\u3040-\u30ff\u4e00-\u9fff]/, `provider errorKind ${kind} leaked Japanese: ${msg}`);
      assert.notEqual(msg, providerGeneric, `provider errorKind ${kind} fell back to generic provider_error`);
    }
    const typeGeneric = humanError({});
    for (const errType of ['cancelled', 'budget_exhausted', 'context_too_large', 'model_timeout', 'provider_error', 'invalid_model_output', 'invalid_tool_call', 'scope_violation', 'tool_failed']) {
      const msg = humanError(new AIError(errType, ''));
      assert.doesNotMatch(msg, /[\u3040-\u30ff\u4e00-\u9fff]/, `AIError type ${errType} leaked Japanese: ${msg}`);
      assert.notEqual(msg, typeGeneric, `AIError type ${errType} fell back to generic message`);
    }
    assert.doesNotMatch(humanError({}), /[\u3040-\u30ff\u4e00-\u9fff]/, 'empty fallback leaked Japanese');
    setLang('ja');
    assert.match(humanError(caught), /機能未対応（501）/, 'the Japanese UI keeps the Japanese label');
  } finally {
    setLang(prior);
  }
});

test('failed turns are not appended as role: "assistant" in session.messages', async () => {
  const runtime = new AIRuntime({
    planner: false,
    provider: {
      turnTimeoutMs() { return 30000; },
      async prepareCapabilities() {},
      async nextTurn() {
        throw new AIError('provider_error', 'Unauthorized', { status: 401, code: 'invalid_session', errorKind: 'auth_error' });
      },
    },
    context: { binaryId: 'bin:test-history' },
  });

  const failedResult = await runtime.turn({ mode: 'chat', style: 'beginner', goal: 'First question' });
  assert.ok(failedResult.error, 'failed turn sets result.error');
  assert.match(failedResult.error, /401|認証/);

  const session = await runtime.sessionStore.get(failedResult.sessionId);
  assert.ok(session);
  const assistantMessages = session.messages.filter((m) => m.role === 'assistant');
  assert.equal(assistantMessages.length, 0, 'failed turn must never persist role: "assistant" in session.messages');

  // AiSession.historyFor also excludes error turns
  const uiSession = new AiSession({
    engine: {
      async run() { return failedResult; },
    },
    storage: null,
  });
  const turn = await uiSession.ask('First question', { context: {} });
  assert.equal(turn.status, 'error');
  assert.equal(uiSession.historyFor(8).some((m) => m.role === 'assistant'), false);
});

test('bridge.js does not fall back to local.run on typed turn errors (no double execution)', async () => {
  let localCalled = 0;
  let coreCalls = 0;
  const app = {
    store: { get: () => null },
    ensureStrings: async () => { localCalled++; return []; },
  };
  const bridge = createAiEngine(app, {
    loadCore: async () => ({
      async turn() {
        coreCalls++;
        throw new AIError('provider_error', 'Rate limited', { status: 429, errorKind: 'rate_limited' });
      },
    }),
  });

  await assert.rejects(
    () => bridge.run({ question: 'test', mode: 'chat', style: 'beginner', scope: 'auto', context: {} }),
    (err) => err instanceof AIError && err.type === 'provider_error',
  );
  assert.equal(coreCalls, 1);
  assert.equal(localCalled, 0, 'local fallback must not run after core turn threw AIError');
});

test('agent mode error turn does not duplicate error message in activity and error box', () => {
  const dom = makeMinimalDom();
  try {
    const errMsg = '認証エラー（401）: ログイン状態または API キーを確認してください。API キーは他者と共有せず、設定画面で正しく入力されているか確認してください。';
    const node = renderAssistantTurn({
      id: 'a-1',
      role: 'assistant',
      status: 'error',
      mode: 'agent',
      style: 'beginner',
      activity: [
        { id: 'v1', label: '調査を開始', detail: '', state: 'done' },
        { id: 'v2', label: errMsg, detail: '', state: 'done', error: 'provider_error' },
      ],
      error: errMsg,
      text: '',
      response: null,
    }, { onRetry() {} });

    const text = node.textContent;
    const occurrences = text.split(errMsg).length - 1;
    assert.equal(occurrences, 1, 'error message must appear only once in agent mode');
    assert.match(text, /調査を開始/, 'non-error activity steps remain visible');
  } finally {
    dom.restore();
  }
});

test('model-picker and session-menu show clear disconnected/login guidance instead of bare worker', () => {
  const dom = makeMinimalDom();
  try {
    const caps = normalizeCapabilities({
      providers: [{ id: 'worker', available: false, configured: false, reason: 'not-configured' }],
    });
    assert.equal(caps.providers[0].id, 'gemini');
    assert.equal(caps.providers[0].label, 'Gemini');
    assert.notEqual(caps.providers[0].label.toLowerCase(), 'worker');

    const chip = selectionLabel(caps, {}, true);
    assert.equal(chip.unavailable, true);
    assert.match(chip.text, /未接続/);

    // Verify openModelMenu adds guidance row
    const btn = globalThis.document.createElement('button');
    openModelMenu({
      button: btn,
      session: { busy: false, selectionOf: () => ({ provider: null, model: null, reasoning: null }), setSelection() {} },
      capabilities: caps,
      ja: true,
    });
    assert.ok(dom.overlays.textContent.includes('バックエンド未接続'), 'menu displays backend disconnected guidance');
  } finally {
    dom.restore();
  }
});

test('answer.js linkifies 0x... addresses safely via text node splitting without XSS', () => {
  const dom = makeMinimalDom();
  try {
    const clicked = [];
    const root = renderAnswer([
      {
        type: 'p',
        segments: [
          { t: 'text', v: 'Check <img src=x onerror=alert(1)> at 0x100000440 and ' },
          { t: 'code', v: '0x100000444' },
          { t: 'text', v: '.' },
        ],
      },
    ], { onAddressClick: (addr) => clicked.push(addr) });

    const p = root.children[0];
    const links = [];
    const collectLinks = (el) => {
      for (const child of el.childNodes || []) {
        if (child.nodeType === 1 && child.className?.includes('ai-address-link')) links.push(child);
        else if (child.nodeType === 1) collectLinks(child);
      }
    };
    collectLinks(p);

    assert.equal(links.length, 2);
    assert.equal(links[0].dataset.address, '0x100000440');
    assert.equal(links[1].dataset.address, '0x100000444');
    links[0].click();
    assert.deepEqual(clicked, ['0x100000440']);
    assert.ok(p.textContent.includes('<img src=x onerror=alert(1)>'), 'HTML markup remains literal text');
  } finally {
    dom.restore();
  }
});
