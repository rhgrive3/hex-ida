import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createSessionClient } from '../../js/auth/client.js';
import { installAccountControl } from '../../js/auth/assistant-host.js';
import { createUserscriptLogin } from '../../js/auth/userscript-login.js';
import { setLang } from '../../js/i18n.js';
import { ADMIN_HTML } from '../../js/auth/server/admin-site.js';

const origin = 'https://sample.invalid';
const sample = { authenticated: true, discordId: '111111111111111111', username: 'Sample User', enabled: true, role: 'free' };
const anonymous = { authenticated: false };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
const json = (body, status = 200) => Response.json(body, { status });
class E {
  constructor() { this.children = []; this.style = {}; this.value = ''; this.textContent = ''; this.disabled = false; this.isConnected = true; }
  append(...children) { for (const child of children) child.parent = this; this.children.push(...children); }
  setAttribute() {}
  querySelector() { return null; }
  replaceChildren(...children) { for (const child of this.children) child.isConnected = false; this.children = []; this.append(...children); }
  remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
}

function withAccountDom(t) {
  const oldDocument = globalThis.document, listeners = new Map();
  globalThis.document = {
    createElement: () => new E(), documentElement: new E(),
    addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(listener); },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
    dispatchEvent(event) { for (const listener of listeners.get(event.type) || []) listener(event); },
  };
  setLang('en');
  t.after(() => { globalThis.document = oldDocument; setLang('ja'); });
  return { listeners };
}
function mount(client, t, canRetryLogoutAfterFailure = true, sharedContext = null) {
  const root = new E(); let logins = 0;
  const account = installAccountControl({ root }, sharedContext || { auth: client, login() { logins++; }, logout: () => client.logout(), canRetryLogoutAfterFailure });
  t.after(() => account.destroy());
  const [label, button, status] = root.children[0].children;
  return { account, label, button, status, get logins() { return logins; } };
}
function webClient(fetchRef, t) {
  const client = createSessionClient({ apiOrigin: origin, web: true, timeoutMs: 500, fetchRef: (url, options) => fetchRef(new URL(url).pathname, options) });
  t.after(() => client.close());
  return client;
}

for (const late of [false, true]) test('REG-ORDINARY-LOGOUT-RECEIPT: stale read ' + (late ? 'after' : 'before') + ' logout receipt (R10)', async t => {
  withAccountDom(t);
  const csrf = deferred(), csrfHit = deferred(), read = deferred(), readHit = deferred(); let active = true, reads = 0;
  const client = webClient(async name => {
    if (name.endsWith('/me')) { const snapshot = active; if (++reads === 2) { readHit.resolve(); await read.promise; } return json(snapshot ? sample : anonymous); }
    if (name.endsWith('/csrf')) { csrfHit.resolve(); await csrf.promise; return json({ csrfToken: 'sample' }); }
    if (name.endsWith('/logout')) { active = false; return json({ ok: true }); }
    throw Error('unexpected fixture request');
  }, t);
  await client.initialize(); const ui = mount(client, t);
  const logout = ui.button.onclick(); await csrfHit.promise;
  const refresh = client.refresh();
  await Promise.race([readHit.promise, refresh]); // a fixed client may suppress the overlapping read entirely
  if (!late) { read.resolve(); await refresh; }
  csrf.resolve(); await logout;
  if (late) { read.resolve(); await refresh; }
  assert.equal(active, false); assert.equal(client.getIdentity().authenticated, false);
  assert.equal(ui.label.textContent, ''); assert.match(ui.button.textContent, /Log in/);
  await client.refresh(); assert.equal(client.getIdentity().authenticated, false);
});

test('REG-ORDINARY-LOGOUT-RETRY: failed logout retries rather than starting login (R11)', async t => {
  withAccountDom(t); let active = true, csrf = 0, revokes = 0;
  const client = webClient(async name => {
    if (name.endsWith('/me')) return json(active ? sample : anonymous);
    if (name.endsWith('/csrf')) { if (++csrf === 1) return json({}, 503); return json({ csrfToken: 'sample' }); }
    if (name.endsWith('/logout')) { revokes++; active = false; return json({ ok: true }); }
    throw Error('unexpected fixture request');
  }, t);
  await client.initialize(); const ui = mount(client, t);
  await ui.button.onclick(); assert.equal(client.getIdentity().authenticated, false); assert.equal(revokes, 0); assert.match(ui.status.textContent, /Could not log out/);
  assert.match(ui.button.textContent, /Retry logout/);
  await ui.button.onclick(); assert.equal(ui.logins, 0); assert.equal(revokes, 1); assert.equal(active, false); assert.match(ui.button.textContent, /Log in/);
});

// Kilo review #10298: HTTP 401/403 on a logout attempt is not an
// authoritative logout receipt. Preserve retry and provide a session-check
// recovery action even when the transient error looks like expiry.
for (const status of [401, 403]) test('REG-ORDINARY-LOGOUT-UNCERTAIN: '+status+' retains retry and reload guidance', async t => {
  withAccountDom(t); let active = true, csrf = 0, revokes = 0;
  const client = webClient(async name => {
    if (name.endsWith('/me')) return json(active ? sample : anonymous);
    if (name.endsWith('/csrf')) { if (++csrf <= 2) return json({}, status); return json({ csrfToken: 'sample' }); }
    if (name.endsWith('/logout')) { revokes++; active = false; return json({ ok: true }); }
    throw Error('unexpected fixture request');
  }, t);
  await client.initialize(); const ui = mount(client, t);
  for (let attempt = 0; attempt < 2; attempt++) {
    await ui.button.onclick(); assert.equal(active, true); assert.equal(revokes, 0);
    assert.match(ui.button.textContent, /Retry logout/); assert.match(ui.status.textContent, /reload to check your session/i);
    assert.equal(ui.logins, 0);
  }
  await ui.button.onclick(); assert.equal(active, false); assert.equal(revokes, 1); assert.match(ui.button.textContent, /Log in/);
});

test('ordinary logout failure with discarded local bearer has no dead-end retry', async t => {
  withAccountDom(t); let active = true, attempts = 0;
  const listeners = new Set();
  const client = { getIdentity: () => active ? sample : anonymous, subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async logout() { attempts++; active = false; for (const fn of listeners) fn(anonymous); throw Error('offline'); } };
  const ui = mount(client, t, false);
  await ui.button.onclick(); assert.equal(attempts, 1); assert.match(ui.status.textContent, /Could not log out/);
  assert.match(ui.button.textContent, /Log in/); assert.equal(active, false);
  await ui.button.onclick(); assert.equal(attempts, 1); assert.equal(ui.logins, 1); assert.equal(ui.status.textContent, '');
});

for (const pending of [false, true]) test('REG-ORDINARY-LOGOUT-REMOUNT: ' + (pending ? 'in-flight' : 'failed') + ' owned-cookie logout survives account-control remount (R11)', async t => {
  withAccountDom(t); const gate = deferred(), started = deferred(); let active = true, attempts = 0, revokes = 0, logins = 0;
  const client = webClient(async path => {
    if (path.endsWith('/me')) return json(active ? sample : anonymous);
    if (path.endsWith('/csrf')) { if (++attempts === 1) { started.resolve(); await gate.promise; return json({}, 503); } return json({ csrfToken: 'sample' }); }
    if (path.endsWith('/logout')) { active = false; revokes++; return json({ ok: true }); }
    throw Error('unexpected fixture request');
  }, t);
  const context = { auth: client, login() { logins++; }, logout: () => client.logout(), canRetryLogoutAfterFailure: true };
  await client.initialize(); const original = mount(client, t, true, context);
  const first = original.button.onclick(); await started.promise;
  try {
    if (!pending) { gate.resolve(); await first; assert.match(original.button.textContent, /Retry logout/); }
    original.account.destroy(); const remounted = mount(client, t, true, context);
    const otherContext = mount(client, t, true, { ...context });
    assert.match(otherContext.button.textContent, /Log in/); assert.equal(otherContext.status.textContent, '');
    otherContext.account.destroy();
    if (pending) {
      assert.equal(remounted.button.disabled, true); assert.match(remounted.button.textContent, /Logging out/);
      await remounted.button.onclick(); assert.equal(logins, 0); assert.equal(attempts, 1);
      gate.resolve(); await first;
    }
    assert.match(remounted.status.textContent, /Could not log out/); assert.match(remounted.button.textContent, /Retry logout/);
    await remounted.button.onclick(); assert.equal(logins, 0); assert.equal(revokes, 1); assert.equal(active, false); assert.match(remounted.button.textContent, /Log in/);
  } finally { gate.resolve(); await first; }
});

test('REG-ORDINARY-ACCOUNT-LOCALE: language event redraws existing control and disposes listener (R38)', async t => {
  const { listeners } = withAccountDom(t); const subscriptions = new Set(); let identity = anonymous;
  const client = { getIdentity: () => identity, subscribe(fn) { subscriptions.add(fn); return () => subscriptions.delete(fn); } };
  const ui = mount(client, t);
  assert.match(ui.button.textContent, /Log in/);
  setLang('ja'); document.dispatchEvent({ type: 'hex:language-changed' }); assert.match(ui.button.textContent, /ログイン/);
  identity = sample; for (const fn of subscriptions) fn(identity); assert.equal(ui.button.textContent, 'ログアウト');
  setLang('en'); document.dispatchEvent({ type: 'hex:language-changed' }); assert.equal(ui.button.textContent, 'Log out');
  ui.account.destroy(); assert.equal(subscriptions.size, 0); assert.equal(listeners.get('hex:language-changed')?.size || 0, 0);
});

test('REG-ORDINARY-LOGIN-CANCEL-READ: cancel during final account refresh leaves no saved session (R26)', async t => {
  const readHit = deferred(), read = deferred(); let active = false, storage = null, revokes = 0;
  // All values are local fabricated fixtures; no actual provider, credentials or network.
  const dummy = 'A'.repeat(43);
  const manager = {
    getValue: async () => storage, setValue: async (_k, value) => { storage = value; },
    deleteValue: async () => { storage = null; },
    xmlHttpRequest(options) {
      let aborted = false;
      const answer = (status, value) => { if (!aborted) options.onload({ status, responseText: JSON.stringify(value), responseHeaders: 'content-type: application/json', finalUrl: options.url }); };
      void (async () => {
        const path = new URL(options.url).pathname;
        if (path.endsWith('/start')) answer(200, { transactionId: dummy, pollSecret: dummy, authorizationUrl: 'https://discord.com/oauth2/authorize', expiresAt: Date.now() + 30000 });
        else if (path.endsWith('/poll')) answer(200, { status: 'pending' });
        else if (path.endsWith('/complete')) { active = true; answer(200, { token: dummy }); }
        else if (path.endsWith('/me')) { readHit.resolve(); await read.promise; answer(active ? 200 : 401, active ? sample : anonymous); }
        else if (path.endsWith('/logout')) { revokes++; active = false; answer(200, { ok: true }); }
      })();
      return { abort() { aborted = true; options.onabort?.(); } };
    },
  };
  const client = createSessionClient({ apiOrigin: origin, manager, timeoutMs: 500 });
  t.after(() => client.close());
  const documentRef = { createElement: () => new E(), documentElement: new E() }, listeners = new Set();
  const windowRef = { location: { origin }, addEventListener(_n, fn) { listeners.add(fn); }, removeEventListener(_n, fn) { listeners.delete(fn); }, open() { throw Error('no real popup'); } };
  let completed = 0;
  const ui = createUserscriptLogin({ auth: client, apiOrigin: origin, windowRef, documentRef, onComplete() { completed++; }, intervalMs: 10000 });
  t.after(() => ui.close());
  ui.show(); await flush(); const [, , , label, complete, cancel] = documentRef.documentElement.children[0].children;
  label.children[0].value = dummy; complete.onclick(); await readHit.promise;
  assert.ok(storage); cancel.onclick(); read.resolve(); await flush();
  assert.equal(completed, 0); assert.equal(client.getIdentity().authenticated, false); assert.equal(storage, null); assert.equal(revokes, 1); assert.equal(active, false); assert.equal(listeners.size, 0);
  const reopened = createSessionClient({ apiOrigin: origin, manager, timeoutMs: 500 }); t.after(() => reopened.close());
  await reopened.initialize(); assert.equal(reopened.getIdentity().authenticated, false);
});

for (const failedRead of [false, true]) test('ordinary pairing final read ' + (failedRead ? 'failure keeps saved receipt' : 'success keeps saved receipt'), async t => {
  let stored = null, revokes = 0;
  const dummy = 'A'.repeat(43);
  const manager = { getValue: async () => stored, setValue: async (_k, value) => { stored = value; }, deleteValue: async () => { stored = null; },
    xmlHttpRequest(options) {
      const endpoint = new URL(options.url).pathname;
      if (endpoint.endsWith('/logout')) revokes++;
      queueMicrotask(() => options.onload({ status: failedRead && endpoint.endsWith('/me') ? 503 : 200,
        responseText: JSON.stringify(endpoint.endsWith('/complete') ? { token: dummy } : endpoint.endsWith('/me') ? sample : { ok: true }),
        responseHeaders: 'content-type: application/json', finalUrl: options.url }));
      return { abort() { options.onabort?.(); } };
    } };
  const client = createSessionClient({ apiOrigin: origin, manager, timeoutMs: 500 }); t.after(() => client.close());
  await client.completePairing(dummy, dummy, dummy);
  assert.equal(stored, dummy); assert.equal(revokes, 0); assert.equal(client.getIdentity().authenticated, !failedRead);
});

test('cancelled ordinary final read cannot delete a newer stored pairing', async t => {
  const first = 'A'.repeat(43), second = 'B'.repeat(43), hold = deferred(), readHit = deferred();
  let stored = null; const revoked = [];
  const manager = { getValue: async () => stored, setValue: async (_k, value) => { stored = value; }, deleteValue: async () => { stored = null; },
    xmlHttpRequest(options) {
      const endpoint = new URL(options.url).pathname, bearer = options.headers?.authorization?.slice(7);
      let aborted = false;
      void (async () => {
        if (endpoint.endsWith('/me') && bearer === first) { readHit.resolve(); await hold.promise; }
        if (endpoint.endsWith('/logout')) revoked.push(bearer);
        if (!aborted) options.onload({ status: 200, responseText: JSON.stringify(endpoint.endsWith('/complete')
          ? { token: JSON.parse(options.data).transactionId } : endpoint.endsWith('/me') ? sample : { ok: true }), responseHeaders: 'content-type: application/json', finalUrl: options.url });
      })();
      return { abort() { aborted = true; options.onabort?.(); } };
    } };
  const older = createSessionClient({ apiOrigin: origin, manager, timeoutMs: 500 });
  const newer = createSessionClient({ apiOrigin: origin, manager, timeoutMs: 500 });
  t.after(() => { older.close(); newer.close(); hold.resolve(); });
  const controller = new AbortController(), pending = older.completePairing(first, first, first, controller.signal);
  await readHit.promise; assert.equal(stored, first);
  await newer.completePairing(second, second, second); assert.equal(stored, second);
  controller.abort(); hold.resolve();
  await assert.rejects(pending, /Login was cancelled/);
  assert.equal(stored, second); assert.deepEqual(revoked, [first]); assert.equal(older.getIdentity().authenticated, false); assert.equal(newer.getIdentity().authenticated, true);
});

const adminSource = await readFile(new URL('../../js/auth/admin-app.js', import.meta.url), 'utf8');
const ordinaryRows = Array.from({ length: 26 }, (_, i) => ({ discordId: String(111111111111111111n + BigInt(i)), username: 'Sample ' + i, role: 'free', enabled: true }));
const auditRows = Array.from({ length: 26 }, (_, i) => ({ created_at: Date.UTC(2027, 0, 1, 0, 0, i), actor_discord_id: '222222222222222222', target_discord_id: ordinaryRows[i].discordId, action: 'user.register', old_value_json: null, new_value_json: '{}'}));
function page(list, offset, filtered = false) { const all = filtered ? list.slice(0, 3) : list; return { data: all.slice(offset, offset + 25), hasMore: offset + 25 < all.length }; }
async function adminFixture(override = async () => null) {
  const elements = new Map(), calls = []; let redirects = 0;
  const $ = id => { if (!elements.has(id)) elements.set(id, new E()); return elements.get(id); };
  const document = { createElement: () => new E(), getElementById: $ };
  const respond = async (route, options = {}) => {
    const url = new URL(route, origin), method = options.method || 'GET', path = url.pathname, offset = +(url.searchParams.get('offset') || 0), query = url.searchParams.get('q') || '';
    const context = { path, method, offset, query, options, url }; calls.push(context);
    const interception = await override(context); if (interception) return interception;
    if (path.endsWith('/me')) return json(sample);
    if (path.endsWith('/csrf')) return json({ csrfToken: 'sample' });
    if (path.endsWith('/users') && method === 'GET') { const p = page(ordinaryRows, offset, Boolean(query)); return json({ users: p.data, hasMore: p.hasMore }); }
    if (path.endsWith('/audit')) { const p = page(auditRows, offset); return json({ entries: p.data, hasMore: p.hasMore }); }
    if (path.endsWith('/users') && method === 'POST') return json({ ok: true }, 201);
    if (path.endsWith('/logout') && method === 'POST') return json({ ok: true });
    throw Error('unexpected request');
  };
  vm.runInNewContext(adminSource, { document, URLSearchParams, AbortController, setTimeout, clearTimeout, fetch: respond, location: { assign() { redirects++; } } });
  await flush();
  return { $, calls, get redirects() { return redirects; }, submit(id) { $(id).onsubmit({ preventDefault() {} }); }, status: () => $('status').textContent };
}
const listCalls = f => f.calls.filter(c => c.path.endsWith('/users') && c.method === 'GET');
const auditCalls = f => f.calls.filter(c => c.path.endsWith('/audit'));

test('REG-ORDINARY-ADMIN-DRAFT: successful registration preserves subsequent draft (R17)', async () => {
  const gate = deferred(); const f = await adminFixture(async ({ path, method }) => { if (path.endsWith('/users') && method === 'POST') { await gate.promise; return json({ ok: true }, 201); } return null; });
  f.$('discord-id').value = '111111111111111111'; f.submit('register'); await flush();
  f.$('discord-id').value = '333333333333333333'; f.$('discord-id').oninput?.({});
  gate.resolve(); await flush(); assert.equal(f.$('discord-id').value, '333333333333333333');
});
test('ordinary registration write rejection retains draft without claiming receipt', async () => {
  const f = await adminFixture(async ({ path, method }) => path.endsWith('/users') && method === 'POST' ? json({}, 503) : null);
  f.$('discord-id').value = '111111111111111111'; f.submit('register'); await flush();
  assert.equal(f.$('discord-id').value, '111111111111111111'); assert.match(f.status(), /503/); assert.doesNotMatch(f.status(), /Registration saved/);
});
for (const list of ['users', 'audit']) test('REG-ORDINARY-ADMIN-PAGE: unknown and pending page cannot advance twice ' + list + ' (R18)', async () => {
  const gate = deferred(), initial = deferred();
  const f = await adminFixture(async ({ path, offset }) => { if (path.endsWith('/me')) await initial.promise; if (path.endsWith('/' + list) && offset === 25) await gate.promise; return null; });
  const next = f.$(list === 'users' ? 'next' : 'audit-next'), requests = () => list === 'users' ? listCalls(f) : auditCalls(f);
  try {
    assert.equal(next.disabled, true); next.onclick(); await flush(); assert.equal(requests().length, 0);
    initial.resolve(); await flush();
    assert.equal(next.disabled, false); next.onclick(); await flush(); assert.equal(next.disabled, true); next.onclick(); await flush();
    gate.resolve(); await flush(); assert.deepEqual(requests().map(c => c.offset), [0, 25]); assert.equal(next.disabled, true);
  } finally { initial.resolve(); gate.resolve(); }
});
test('REG-ORDINARY-ADMIN-PAGE-INTENT: background registration reload preserves pending page (R29)', async () => {
  const post = deferred(), next = deferred(); let pendingPages = 0;
  const f = await adminFixture(async ({ path, method, offset }) => {
    if (path.endsWith('/users') && method === 'POST') { await post.promise; return json({ ok: true }, 201); }
    if (path.endsWith('/users') && offset === 25 && ++pendingPages === 1) await next.promise;
    return null;
  });
  f.$('discord-id').value = '111111111111111111'; f.submit('register'); await flush(); f.$('next').onclick(); await flush();
  post.resolve(); await flush(); next.resolve(); await flush();
  assert.equal(f.$('users').children.length, 1); assert.equal(listCalls(f).at(-1).offset, 25); assert.equal(f.$('previous').disabled, false);
});
test('REG-ORDINARY-ADMIN-APPLIED-FILTER: pagination does not silently submit draft query (R37)', async () => {
  const f = await adminFixture(); f.$('query').value = 'draft'; f.$('next').onclick(); await flush();
  assert.equal(listCalls(f).at(-1).query, ''); assert.equal(listCalls(f).at(-1).offset, 25); assert.equal(f.$('users').children.length, 1);
  f.submit('search'); await flush(); assert.equal(listCalls(f).at(-1).query, 'draft'); assert.equal(listCalls(f).at(-1).offset, 0); assert.equal(f.$('users').children.length, 3);
});
for (const failed of ['users', 'audit']) test('REG-ORDINARY-ADMIN-REGISTER-RECEIPT: successful write and failed refresh ' + failed + ' (R33)', async () => {
  let stored = false, failedOnce = false;
  const f = await adminFixture(async ({ path, method }) => {
    if (path.endsWith('/users') && method === 'POST') { stored = true; return json({ ok: true }, 201); }
    if (stored && path.endsWith('/' + failed) && method === 'GET' && !failedOnce) { failedOnce = true; return json({}, 503); } return null;
  });
  f.$('discord-id').value = '111111111111111111'; f.submit('register'); await flush();
  assert.equal(stored, true); assert.equal(f.$('discord-id').value, ''); assert.match(f.status(), /Registration saved/); assert.match(f.status(), /refresh/i);
  f.submit('search'); f.$('audit-refresh').onclick(); await flush(); assert.equal(f.calls.filter(c => c.method === 'POST' && c.path.endsWith('/users')).length, 1);
});
test('REG-ORDINARY-ADMIN-CSRF-STATUS: temporary request failure is not expiry (R34)', async () => {
  let count = 0;
  const f = await adminFixture(async ({ path }) => { if (path.endsWith('/csrf') && ++count === 1) return json({}, 503); return null; });
  f.$('logout').onclick(); await flush();
  assert.doesNotMatch(f.status(), /Session expired/); assert.match(f.status(), /503/); assert.equal(f.redirects, 0);
  f.$('logout').onclick(); await flush(); assert.equal(f.redirects, 1);
});
test('ordinary admin rejected session still gets expiry message', async () => {
  const f = await adminFixture(async ({ path }) => path.endsWith('/csrf') ? json({}, 401) : null);
  f.$('logout').onclick(); await flush(); assert.match(f.status(), /Session expired/); assert.equal(f.redirects, 0);
});
test('REG-ORDINARY-ADMIN-IDENTITY-RETRY: initial failure recovers with normal list refresh (R40)', async () => {
  let count = 0;
  const f = await adminFixture(async ({ path }) => { if (path.endsWith('/me') && ++count === 1) return json({}, 503); return null; });
  assert.notEqual(f.$('identity').textContent, 'Loading…');
  f.submit('search'); f.$('audit-refresh').onclick(); await flush(); assert.equal(f.$('identity').textContent, 'Sample User · free'); assert.equal(count, 2);
});
// Kilo review #10298: identity and the two already authorized, read-only
// table requests are independent displays, not a client-side permission gate.
for (const failed of ['/me', '/users', '/audit']) test('REG-ORDINARY-ADMIN-INITIAL-READS: '+failed+' failure does not suppress other displays', async () => {
  const f = await adminFixture(async ({ path }) => path.endsWith(failed) ? json({}, 503) : null);
  assert.equal(listCalls(f).length, 1); assert.equal(auditCalls(f).length, 1);
  assert.equal(f.$('users').children.length, failed === '/users' ? 0 : 25);
  assert.equal((f.$('audit').textContent.match(/user\.register/g) || []).length, failed === '/audit' ? 0 : 25);
  assert.match(f.status(), /503/);
  assert.equal(f.$('next').disabled, failed === '/users'); assert.equal(f.$('audit-next').disabled, failed === '/audit');
  assert.equal(f.$('identity').textContent, failed === '/me' ? 'Could not load account information. Search or Refresh to retry.' : 'Sample User · free');
});
test('REG-ORDINARY-ADMIN-LANGUAGE: English UI has English page language (R50)', () => {
  assert.match(ADMIN_HTML, /<html lang="en">/);
});
