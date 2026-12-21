import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

import { createSessionClient } from '../js/auth/client.js';
import { identityForUser } from '../js/auth/capabilities.js';
import { createUserscriptLogin } from '../js/auth/userscript-login.js';
import { createActionRunner } from '../js/ai/interaction/actions.js';
import { renderProposal } from '../js/ai/render/proposal.js';
import { statusPill, confidencePill } from '../js/ai/render/status.js';
import { normalizeResponse, actionLabel, statusText } from '../js/ai/render/normalize.js';
import { setLang, isJa } from '../js/i18n.js';

const TOKEN_A = 'A'.repeat(43);
const TOKEN_B = 'B'.repeat(43);
const TX_ID = 'T'.repeat(43);
const POLL_SECRET = 'P'.repeat(43);
const PROOF = 'C'.repeat(43);

const ADMIN_IDENTITY = identityForUser({ discord_id: '333333333333333333', username: 'admin', role: 'admin', enabled: 1 }, '111111111111111111');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFakeElement(tag) {
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    textContent: '',
    value: '',
    type: '',
    disabled: false,
    checked: false,
    isConnected: true,
    dataset: {},
    style: { cssText: '' },
    children,
    childNodes: children,
    onclick: null,
    onchange: null,
    onsubmit: null,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatch(type) {
      for (const fn of (listeners.get(type) || []).slice()) fn();
    },
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') {
          n.parentNode = el;
          children.push(n);
        }
      }
    },
    replaceChildren(...nodes) {
      for (const old of children) {
        if (old && typeof old === 'object') old.isConnected = false;
      }
      children.length = 0;
      el.append(...nodes);
    },
    remove() {
      el.isConnected = false;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
  };
  return el;
}

function withFakeDocument(fn) {
  const prevDoc = globalThis.document;
  const rootEl = makeFakeElement('html');
  globalThis.document = {
    documentElement: rootEl,
    body: makeFakeElement('body'),
    createElement: (tag) => makeFakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, nodeValue: String(text) }),
    createDocumentFragment: () => makeFakeElement('fragment'),
  };
  try {
    return fn(globalThis.document);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
}

// ---------------------------------------------------------------------------
// T10-01: js/auth/client.js - logout() clears bearer before /auth/logout awaits
// ---------------------------------------------------------------------------
test('T10-01: logout() clears bearer immediately so concurrent refresh() cannot resurrect identity', async () => {
  const logoutGate = deferred();
  const meCalls = [];
  let storedToken = TOKEN_A;

  const manager = {
    async getValue() { return storedToken; },
    async setValue(_k, v) { storedToken = v; },
    async deleteValue() { storedToken = null; },
    xmlHttpRequest({ url, headers, onload }) {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/auth/me') {
        meCalls.push(headers.authorization || null);
        onload({ status: 200, responseText: JSON.stringify(ADMIN_IDENTITY), responseHeaders: 'content-type: application/json' });
        return;
      }
      if (pathname === '/auth/logout') {
        logoutGate.promise.then(() => {
          onload({ status: 200, responseText: JSON.stringify({ ok: true }), responseHeaders: 'content-type: application/json' });
        });
        return;
      }
      onload({ status: 404, responseText: '{}', responseHeaders: '' });
    },
  };

  const client = createSessionClient({ apiOrigin: 'https://hex.example', manager, web: false });
  await client.initialize();
  assert.equal(client.getIdentity().authenticated, true);
  assert.equal(meCalls.length, 1);

  const logoutPromise = client.logout();
  // While /auth/logout is still in flight, trigger refresh()
  const refreshed = await client.refresh();
  assert.equal(refreshed.authenticated, false);
  assert.equal(client.getIdentity().authenticated, false);
  assert.equal(meCalls.length, 1, 'refresh() during in-flight logout must not call /api/auth/me with revoking bearer');

  logoutGate.resolve();
  await logoutPromise;
  assert.equal(client.getIdentity().authenticated, false);
  client.close();
});

// ---------------------------------------------------------------------------
// T10-02: js/auth/client.js - initialize() catch must not wipe newer completePairing() bearer
// ---------------------------------------------------------------------------
test('T10-02: initialize() storage failure does not clobber concurrent completePairing() bearer', async () => {
  const getValueGate = deferred();
  const authHeaders = [];
  let storedToken = null;

  const manager = {
    getValue() { return getValueGate.promise; },
    async setValue(_k, v) { storedToken = v; },
    async deleteValue() { storedToken = null; },
    xmlHttpRequest({ url, headers, onload }) {
      const pathname = new URL(url).pathname;
      if (pathname === '/api/auth/userscript/complete') {
        onload({ status: 200, responseText: JSON.stringify({ token: TOKEN_B }), responseHeaders: 'content-type: application/json' });
        return;
      }
      if (pathname === '/api/auth/me') {
        authHeaders.push(headers.authorization || null);
        onload({ status: 200, responseText: JSON.stringify(ADMIN_IDENTITY), responseHeaders: 'content-type: application/json' });
        return;
      }
      onload({ status: 404, responseText: '{}', responseHeaders: '' });
    },
  };

  const client = createSessionClient({ apiOrigin: 'https://hex.example', manager, web: false });
  const initPromise = client.initialize();
  await client.completePairing(TX_ID, POLL_SECRET, PROOF);
  assert.equal(storedToken, TOKEN_B);
  assert.equal(client.getIdentity().authenticated, true);

  // Now the older initialize() getValue() rejects
  getValueGate.reject(new Error('storage error'));
  await initPromise;

  const refreshed = await client.refresh();
  assert.equal(refreshed.authenticated, true);
  assert.equal(authHeaders.at(-1), `Bearer ${TOKEN_B}`);
  client.close();
});

// ---------------------------------------------------------------------------
// T10-03: js/ai/interaction/actions.js - show-xrefs normalizes and validates address
// ---------------------------------------------------------------------------
test('T10-03: show-xrefs rejects invalid addresses and normalizes hex strings to BigInt', async () => {
  let collapsed = 0;
  let queriedTarget = null;
  const app = {
    analysisQueries: {
      xrefs: (target) => { queriedTarget = target; return { items: [] }; },
    },
  };
  const assistant = { collapse() { collapsed++; } };
  const prevWin = globalThis.window;
  globalThis.window = { innerWidth: 600 };

  try {
    const run = createActionRunner(app, { assistant });
    // Invalid string must be ignored as a no-op (no crash, no collapse)
    await run({ kind: 'show-xrefs', target: 'not-an-address' });
    assert.equal(collapsed, 0);
    assert.equal(queriedTarget, null);

    // Negative number must also be ignored
    await run({ kind: 'show-xrefs', address: -1 });
    assert.equal(collapsed, 0);

    // Source verification: show-xrefs uses toAddressBigInt(addr)
    const src = await fs.readFile(new URL('../js/ai/interaction/actions.js', import.meta.url), 'utf8');
    assert.match(src, /case 'show-xrefs':\s*\{\s*const targetAddr = toAddressBigInt\(addr\);\s*if \(targetAddr == null\) return;\s*(?:await )?showXrefs\(app, targetAddr\);/);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

// ---------------------------------------------------------------------------
// T10-04: js/ai/render/proposal.js - failed & applying proposals render settled/disabled
// ---------------------------------------------------------------------------
test('T10-04: renderProposal disables permanent failures and pending application, but allows retry', () => {
  withFakeDocument(() => {
    // #10108: a transient failure is retryable (audit-fix-lane08).
    // Only a permanent failure settles the proposal without a retry.
    for (const [state, permanentFailure, disabled] of [
      ['failed', true, true], ['failed', undefined, false], ['applying', undefined, true],
    ]) {
      const node = renderProposal({
        id: `p_${state}`, permanentFailure,
        kind: 'rename',
        before: 'sub_1000',
        after: 'foo',
        reason: 'test',
        evidenceIds: ['ev1'],
        status: state,
      });
      const buttons = node.querySelectorAll('button');
      assert.equal(buttons.length, 2);
      assert.equal(buttons[0].disabled, disabled, `${state}: apply availability`);
      assert.equal(buttons[1].disabled, disabled, `${state}: reject availability`);
      const statusEl = node.children.find((c) => c.className === 'ai-proposal-status');
      assert.ok(statusEl && statusEl.textContent.length > 0, `${state}: status text must be populated`);
      assert.equal(node.dataset.status, state);
    }
  });
});

// ---------------------------------------------------------------------------
// Helper for admin-app.js VM tests (T10-05, T10-06, T10-10)
// ---------------------------------------------------------------------------
async function bootAdminApp(fetchImpl) {
  const adminSrc = await fs.readFile(new URL('../js/auth/admin-app.js', import.meta.url), 'utf8');
  const ids = [
    'status', 'users', 'query', 'filter', 'previous', 'next',
    'audit', 'audit-previous', 'audit-next', 'audit-refresh',
    'search', 'register', 'discord-id', 'logout', 'identity',
  ];
  const elements = new Map();
  for (const id of ids) {
    const el = makeFakeElement('div');
    el.id = id;
    elements.set(id, el);
  }
  const context = {
    console,
    Date,
    Math,
    JSON,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    location: { assign() {} },
    fetch: fetchImpl,
    document: {
      getElementById: (id) => elements.get(id),
      createElement: (tag) => makeFakeElement(tag),
    },
  };
  vm.runInNewContext(adminSrc, context);
  await new Promise((r) => setTimeout(r, 25));
  return elements;
}

// ---------------------------------------------------------------------------
// T10-05: js/auth/admin-app.js - row controls re-enabled if loadUsers() fails
// ---------------------------------------------------------------------------
test('T10-05: admin-app restores row controls when loadUsers() fails after PATCH', async () => {
  let usersCalls = 0;
  const elements = await bootAdminApp(async (path, init) => {
    if (path === '/api/auth/me') return new Response(JSON.stringify(ADMIN_IDENTITY), { status: 200 });
    if (path === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'tok' }), { status: 200 });
    if (path.startsWith('/api/admin/users/')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (path.startsWith('/api/admin/users')) {
      usersCalls++;
      if (usersCalls === 1) {
        return new Response(JSON.stringify({
          users: [{ discordId: '42', username: 'alice', role: 'free', enabled: true, owner: false }],
          hasMore: false,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'db down' }), { status: 500 });
    }
    if (path.startsWith('/api/admin/audit')) return new Response(JSON.stringify({ entries: [], hasMore: false }), { status: 200 });
    return new Response('{}', { status: 404 });
  });

  const row = elements.get('users').children[0];
  const roleSelect = row.children[1].children[0];
  const enabledCheckbox = row.children[2].children[0];
  assert.equal(roleSelect.disabled, false);

  roleSelect.value = 'vip';
  await roleSelect.onchange();
  assert.equal(roleSelect.disabled, false, 'role select must not remain stuck disabled');
  assert.equal(enabledCheckbox.disabled, false, 'enabled checkbox must not remain stuck disabled');
});

// ---------------------------------------------------------------------------
// T10-06: js/auth/admin-app.js - failed pagination rolls back offset
// ---------------------------------------------------------------------------
test('T10-06: admin-app rolls back pagination offset when page load fails', async () => {
  const userOffsets = [];
  let failPage25 = true;
  const elements = await bootAdminApp(async (path) => {
    if (path === '/api/auth/me') return new Response(JSON.stringify(ADMIN_IDENTITY), { status: 200 });
    if (path.startsWith('/api/admin/users')) {
      const off = new URLSearchParams(path.split('?')[1]).get('offset');
      userOffsets.push(off);
      if (off === '25' && failPage25) {
        return new Response(JSON.stringify({ error: 'transient' }), { status: 503 });
      }
      return new Response(JSON.stringify({ users: [], hasMore: true }), { status: 200 });
    }
    if (path.startsWith('/api/admin/audit')) return new Response(JSON.stringify({ entries: [], hasMore: true }), { status: 200 });
    return new Response('{}', { status: 404 });
  });

  // Click Next -> requests offset=25 and fails
  elements.get('next').onclick();
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(userOffsets, ['0', '25']);

  // Retry Next -> must request offset=25 again, NOT offset=50
  failPage25 = false;
  elements.get('next').onclick();
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(userOffsets, ['0', '25', '25']);
  assert.equal(elements.get('previous').disabled, false);
});

// ---------------------------------------------------------------------------
// T10-10: js/auth/admin-app.js - concurrent success does not clear prior error status
// ---------------------------------------------------------------------------
test('T10-10: admin-app concurrent successful action does not clobber error status', async () => {
  const auditGate = deferred();
  let initialAuditDone = false;
  const elements = await bootAdminApp(async (path, init) => {
    if (path === '/api/auth/me') return new Response(JSON.stringify(ADMIN_IDENTITY), { status: 200 });
    if (path === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'tok' }), { status: 200 });
    if (path === '/api/admin/users' && init?.method === 'POST') {
      return new Response(JSON.stringify({ error: 'Invalid Discord ID' }), { status: 400 });
    }
    if (path.startsWith('/api/admin/users')) return new Response(JSON.stringify({ users: [], hasMore: false }), { status: 200 });
    if (path.startsWith('/api/admin/audit')) {
      if (!initialAuditDone) {
        initialAuditDone = true;
        return new Response(JSON.stringify({ entries: [], hasMore: false }), { status: 200 });
      }
      await auditGate.promise;
      return new Response(JSON.stringify({ entries: [], hasMore: false }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });

  // Start slow audit refresh (will succeed later)
  elements.get('audit-refresh').onclick();
  // Start failing register
  elements.get('discord-id').value = 'bad';
  elements.get('register').onsubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(elements.get('status').textContent, 'Invalid Discord ID');

  // Now the earlier slow audit refresh resolves
  auditGate.resolve();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(elements.get('status').textContent, 'Invalid Discord ID', 'concurrent success must not wipe error status');
});

// ---------------------------------------------------------------------------
// T10-07: js/userscript/entry.js - legacy cleanup & document.head fallback
// ---------------------------------------------------------------------------
test('T10-07: entry.js cleans up DOM/authContext on legacy failure and guards document.head', async () => {
  const src = await fs.readFile(new URL('../js/userscript/entry.js', import.meta.url), 'utf8');
  assert.match(src, /\(document\.head \|\| document\.documentElement\)\.append\(style\)/);
  // #10108: cleanup failures are recorded by the no-silent-catch policy.
  assert.match(src, /catch \(error\)\s*\{\s*try \{ authContext\.close\(\); \} catch \{ recordFallback\('entry:catch_L\d+'\); \}\s*showLegacyFailure\(launcher, error\);\s*throw error;/);
  const cleanup = src.match(/authContext = await startChildAuth\([\s\S]*?\}\s*catch \(error\)\s*\{([\s\S]*?)throw error;/);
  assert.ok(cleanup, 'child start failure must propagate after cleanup');
  assert.match(cleanup[1], /try \{ host\.remove\(\); \} catch \{ recordFallback\('entry:catch_L\d+'\); \}\s*try \{ launcher\.remove\(\); \} catch \{ recordFallback\('entry:catch_L\d+'\); \}/);
  assert.match(cleanup[1], /document\.getElementById\('hex-userscript-style'\)\?\.remove\(\);/);
});

// ---------------------------------------------------------------------------
// T10-08: js/auth/userscript-login.js - manual invalid code & expired feedback
// ---------------------------------------------------------------------------
test('T10-08: userscript-login shows feedback on invalid completion code and expiry', async () => {
  const listeners = new Map();
  const windowRef = {
    location: { origin: 'https://chatgpt.com', reload() {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    open() { return {}; },
  };

  let expiresAt = Date.now() + 60_000;
  const auth = {
    async startPairing() {
      return {
        transactionId: TX_ID,
        pollSecret: POLL_SECRET,
        authorizationUrl: 'https://discord.com/oauth2/authorize?client_id=1',
        expiresAt,
      };
    },
    async pollPairing() { return { status: 'pending' }; },
    async completePairing() {},
  };

  await withFakeDocument(async (documentRef) => {
    const login = createUserscriptLogin({ auth, apiOrigin: 'https://hex.example', windowRef, documentRef, intervalMs: 60_000 });
    login.show();
    await new Promise((r) => setTimeout(r, 20));

    const dialog = documentRef.documentElement.children[0];
    const status = dialog.children[1];
    const label = dialog.children[3];
    const proofInput = label.children[0];
    const completeBtn = dialog.children[4];

    // Invalid short code -> must update status text
    proofInput.value = 'too-short';
    completeBtn.onclick();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(status.textContent, /Invalid completion code/);
    assert.equal(completeBtn.disabled, false);
    login.close();

    // Expired transaction -> clicking Complete login must call failure()
    expiresAt = Date.now() + 30;
    login.show();
    await new Promise((r) => setTimeout(r, 50));
    const dialog2 = documentRef.documentElement.children[1];
    const status2 = dialog2.children[1];
    const label2 = dialog2.children[3];
    const proofInput2 = label2.children[0];
    const completeBtn2 = dialog2.children[4];
    proofInput2.value = PROOF;
    completeBtn2.onclick();
    await new Promise((r) => setTimeout(r, 10));
    assert.match(status2.textContent, /Login expired/);
    assert.equal(completeBtn2.disabled, true);
    login.close();
  });
});

// ---------------------------------------------------------------------------
// T10-09: js/ai/render/status.js & normalize.js - respect active i18n language
// ---------------------------------------------------------------------------
test('T10-09: statusPill, confidencePill, statusText, and actionLabel follow active language', () => {
  const prevJa = isJa();
  try {
    setLang('en');
    assert.equal(statusText('verified'), 'Verified');
    assert.equal(actionLabel('show-callers'), 'Callers');
    const modelEn = normalizeResponse({ actions: [{ kind: 'show-callers', target: '0x1000' }] });
    assert.equal(modelEn.actions[0].label, 'Callers');

    withFakeDocument(() => {
      const sPill = statusPill('verified', { detail: 'test' });
      assert.equal(sPill.getAttribute('aria-label'), 'Verified: test');
      const cPill = confidencePill({ stars: 4, percent: null });
      assert.equal(cPill.getAttribute('aria-label'), 'Confidence: confidence 4/5');
    });

    setLang('ja');
    assert.equal(statusText('verified'), '確認済み');
    assert.equal(actionLabel('show-callers'), '呼び出し元');
  } finally {
    setLang(prevJa ? 'ja' : 'en');
  }
});
