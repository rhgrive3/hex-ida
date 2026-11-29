import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

import { identityForUser } from '../js/auth/capabilities.js';
import { createUserscriptLogin } from '../js/auth/userscript-login.js';
import { startEmbedChildRuntime } from '../js/userscript/embed-child.js';

const ADMIN_IDENTITY = identityForUser(
  { discord_id: '333333333333333333', username: 'admin', role: 'admin', enabled: 1 },
  '111111111111111111',
);
const TX_ID = 'T'.repeat(43);
const POLL_SECRET = 'P'.repeat(43);

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFakeElement(tag) {
  const attrs = new Map();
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
  };
  return el;
}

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
// R2-T10-01: Superseded loadUsers() / loadAudit() failure must not clobber #status
// ---------------------------------------------------------------------------
test('R2-T10-01: superseded loadUsers and loadAudit errors do not overwrite status or block newer success', async () => {
  const staleUsersGate = deferred();
  const staleAuditGate = deferred();
  let usersReqCount = 0;
  let auditReqCount = 0;

  const elements = await bootAdminApp(async (path) => {
    if (path === '/api/auth/me') return new Response(JSON.stringify(ADMIN_IDENTITY), { status: 200 });
    if (path.startsWith('/api/admin/users')) {
      usersReqCount++;
      if (usersReqCount === 2) {
        await staleUsersGate.promise;
        return new Response(JSON.stringify({ error: 'stale users timeout' }), { status: 504 });
      }
      return new Response(JSON.stringify({ users: [], hasMore: true }), { status: 200 });
    }
    if (path.startsWith('/api/admin/audit')) {
      auditReqCount++;
      if (auditReqCount === 2) {
        await staleAuditGate.promise;
        return new Response(JSON.stringify({ error: 'stale audit timeout' }), { status: 504 });
      }
      return new Response(JSON.stringify({ entries: [], hasMore: true }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });

  // Trigger stale loadUsers (req #2) then immediately supersede with Search (req #3)
  elements.get('next').onclick();
  elements.get('search').onsubmit({ preventDefault() {} });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.get('status').textContent, '');

  // Now the superseded loadUsers fails; status must remain clean
  staleUsersGate.resolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.get('status').textContent, '', 'stale loadUsers failure must not overwrite status');

  // Same for loadAudit: trigger stale audit-next (req #2) then supersede with audit-refresh (req #3)
  elements.get('audit-next').onclick();
  elements.get('audit-refresh').onclick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.get('status').textContent, '');

  staleAuditGate.resolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(elements.get('status').textContent, '', 'stale loadAudit failure must not overwrite status');
});

// ---------------------------------------------------------------------------
// R2-T10-02: Failed PATCH + failed loadUsers() restores unpersisted role/enabled DOM values
// ---------------------------------------------------------------------------
test('R2-T10-02: failed PATCH and failed reload revert role select and enabled checkbox to server values', async () => {
  let usersCalls = 0;
  const elements = await bootAdminApp(async (path, init) => {
    if (path === '/api/auth/me') return new Response(JSON.stringify(ADMIN_IDENTITY), { status: 200 });
    if (path === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'tok' }), { status: 200 });
    if (path.startsWith('/api/admin/users/') && init?.method === 'PATCH') {
      return new Response(JSON.stringify({ error: 'patch failed' }), { status: 500 });
    }
    if (path.startsWith('/api/admin/users')) {
      usersCalls++;
      if (usersCalls === 1) {
        return new Response(JSON.stringify({
          users: [{ discordId: '42', username: 'alice', role: 'free', enabled: true, owner: false }],
          hasMore: false,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'reload failed' }), { status: 503 });
    }
    if (path.startsWith('/api/admin/audit')) return new Response(JSON.stringify({ entries: [], hasMore: false }), { status: 200 });
    return new Response('{}', { status: 404 });
  });

  const row = elements.get('users').children[0];
  const roleSelect = row.children[1].children[0];
  const enabledCheckbox = row.children[2].children[0];

  roleSelect.value = 'vip';
  await roleSelect.onchange();
  assert.equal(roleSelect.disabled, false);
  assert.equal(roleSelect.value, 'free', 'role select must revert to original value after failed PATCH + reload');

  enabledCheckbox.checked = false;
  await enabledCheckbox.onchange();
  assert.equal(enabledCheckbox.disabled, false);
  assert.equal(enabledCheckbox.checked, true, 'enabled checkbox must revert to original value after failed PATCH + reload');
});

// ---------------------------------------------------------------------------
// R2-T10-03: userscript-login poll completed does not repeatedly overwrite manual error status
// ---------------------------------------------------------------------------
test('R2-T10-03: repeated completed poll status does not overwrite manual validation error', async () => {
  const listeners = new Map();
  const windowRef = {
    location: { origin: 'https://chatgpt.com', reload() {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    open() { return {}; },
  };
  let pollCount = 0;
  const auth = {
    async startPairing() {
      return {
        transactionId: TX_ID,
        pollSecret: POLL_SECRET,
        authorizationUrl: 'https://discord.com/oauth2/authorize?client_id=1',
        expiresAt: Date.now() + 60_000,
      };
    },
    async pollPairing() {
      pollCount++;
      return { status: 'completed' };
    },
    async completePairing() {},
  };

  const rootEl = makeFakeElement('html');
  const documentRef = {
    documentElement: rootEl,
    createElement: (tag) => makeFakeElement(tag),
  };

  const login = createUserscriptLogin({
    auth,
    apiOrigin: 'https://hex.example',
    windowRef,
    documentRef,
    intervalMs: 500,
  });
  try {
    login.show();
    await new Promise((r) => setTimeout(r, 30));
    const dialog = rootEl.children[0];
    const status = dialog.children[1];
    const label = dialog.children[3];
    const proofInput = label.children[0];
    const completeBtn = dialog.children[4];

    // First poll sets the Discord confirmed message
    assert.ok(pollCount >= 1);
    assert.match(status.textContent, /Discord confirmed/);

    // User enters invalid code -> validation error appears
    proofInput.value = 'short';
    completeBtn.onclick();
    await new Promise((r) => setTimeout(r, 20));
    assert.match(status.textContent, /Invalid completion code/);

    // Wait for at least one more poll cycle (> 500ms) -> error message must NOT be overwritten
    const prevPolls = pollCount;
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(pollCount > prevPolls, 'subsequent poll should have executed');
    assert.match(status.textContent, /Invalid completion code/, 'repeated completed poll must not overwrite error status');
  } finally {
    login.close();
  }
});

// ---------------------------------------------------------------------------
// R2-T10-04: startEmbedChildRuntime().close() closes attach.port
// ---------------------------------------------------------------------------
test('R2-T10-04: startEmbedChildRuntime handle.close() closes attach.port along with other resources', async () => {
  const closed = [];
  const fakePort = {
    postMessage() {},
    close() { closed.push('port'); },
  };
  const head = makeFakeElement('head');
  const docEl = makeFakeElement('html');
  const fakeDoc = {
    head,
    documentElement: docEl,
    getElementById() { return null; },
    createElement: (tag) => makeFakeElement(tag),
    querySelector() { return {}; },
  };
  const fakeGlobal = { __app: {} };
  const fakeWin = { parent: {} };
  const fakeLoc = {
    origin: 'https://hex.example',
    pathname: '/embed/chatgpt',
    search: '?__hex_embed_generation=1',
  };

  const runtime = await startEmbedChildRuntime({
    window: fakeWin,
    document: fakeDoc,
    location: fakeLoc,
    globalObject: fakeGlobal,
    cssText: 'body{}',
    setUiRoot() {},
    installProtectedWorkers: async () => {},
    waitForEmbedParentAttach: async () => ({ port: fakePort, nonce: 'n1', generation: '1', sandboxToken: null }),
    createEmbedBridgeProxy: () => ({ refresh: async () => {}, close() { closed.push('bridge'); } }),
    startChildAuth: async () => ({ close() { closed.push('auth'); } }),
    importApp: async () => {},
    importUx: async () => {},
    waitForAppReady: async () => true,
    sendEmbedReady() {},
  });

  runtime.close();
  assert.deepEqual(closed, ['auth', 'bridge', 'port']);
});
