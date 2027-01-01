// REG-ORDINARY-LOGIN-SHORT-VIEWPORT (R47). Ordinary local dialog layout only:
// no real provider, popup, credentials, completion or session/API access.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { ADMIN_HTML, ADMIN_CSS } from '../../js/auth/server/admin-site.js';
const source = await readFile(new URL('../../js/auth/userscript-login.js', import.meta.url), 'utf8');
const adminSource = await readFile(new URL('../../js/auth/admin-app.js', import.meta.url), 'utf8');
const browser = await chromium.launch();
try {
  for (const [width, height] of [[393, 852], [375, 320], [375, 250], [667, 220]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: true });
    try {
      const page = await context.newPage(); const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setContent('<!doctype html><html><body><button id="launch">Launch ordinary dialog</button></body></html>');
      await page.addScriptTag({ content: `${source.replace(/^export /gm, '')}
        const dummy = 'A'.repeat(43), auth = {
          startPairing: async () => ({ transactionId: dummy, pollSecret: dummy, authorizationUrl: 'https://discord.com/oauth2/authorize', expiresAt: Date.now() + 30000 }),
          pollPairing: async () => ({ status: 'pending' }), completePairing: () => { throw Error('No real completion'); }
        };
        window.open = () => { throw Error('No real popup'); };
        const ui = createUserscriptLogin({ auth, apiOrigin:'https://sample.invalid', intervalMs:10000 });
        document.getElementById('launch').onclick = ui.show;` });
      await page.locator('#launch').tap();
      const dialog = page.getByRole('dialog'), cancel = dialog.getByRole('button', { name: 'Cancel' });
      await page.waitForFunction(() => [...document.querySelectorAll('[role=dialog] button')].some(button => button.textContent === 'Open Discord login' && !button.disabled));
      const bounds = await dialog.evaluate(root => ({ top: root.getBoundingClientRect().top, bottom: root.getBoundingClientRect().bottom, height: innerHeight, scrollHeight: root.scrollHeight, clientHeight: root.clientHeight }));
      assert.ok(bounds.top >= 0 && bounds.bottom <= bounds.height, JSON.stringify({ width, height, bounds }));
      await cancel.scrollIntoViewIfNeeded();
      const reachable = await cancel.evaluate(button => { const r = button.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button; });
      assert.equal(reachable, true, JSON.stringify({ width, height, bounds }));
      await cancel.tap(); assert.equal(await dialog.count(), 0); assert.deepEqual(errors, []);
      console.log(JSON.stringify({ width, height, bounds, reachable, closed: true, browser: browser.version() }));
    } finally { await context.close(); }
  }
  // Actual ordinary admin HTML, CSS and event handlers; every request is a
  // private in-process fabricated response. No admin service or role change.
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
  try {
    const page = await context.newPage(); const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const rows = Array.from({ length: 26 }, (_, i) => ({ discordId: String(111111111111111111n + BigInt(i)), username: 'Sample ' + i, role: 'free', enabled: true }));
    const gate = () => { let release; const promise = new Promise(r => { release = r; }); return { promise, release }; };
    const requests = []; let identityReads = 0, failCsrf = false, failAudit = false, registrationSaved = false, pageHold = null, postHold = null;
    await page.exposeFunction('__ordinaryRequest', async (url, method) => {
      const u = new URL(url, 'https://sample.invalid'), path = u.pathname, offset = +(u.searchParams.get('offset') || 0), q = u.searchParams.get('q') || '';
      requests.push({ path, method, offset, q });
      const result = (status, body) => ({ status, body });
      if (path.endsWith('/me')) return ++identityReads === 1 ? result(503, {}) : result(200, { username: 'Sample User', role: 'free' });
      if (path.endsWith('/csrf')) { if (failCsrf) { failCsrf = false; return result(503, {}); } return result(200, { csrfToken: 'sample' }); }
      if (path.endsWith('/users') && method === 'POST') { if (postHold) { const hold = postHold; postHold = null; await hold.promise; } registrationSaved = true; return result(201, { ok: true }); }
      if (path.endsWith('/users') && method === 'GET') {
        if (offset === 25 && pageHold) { const hold = pageHold; pageHold = null; await hold.promise; }
        const selected = q ? rows.slice(0, 3) : rows;
        return result(200, { users: selected.slice(offset, offset + 25), hasMore: offset + 25 < selected.length });
      }
      if (path.endsWith('/audit')) { if (failAudit && registrationSaved) { failAudit = false; return result(503, {}); } return result(200, { entries: [], hasMore: false }); }
      return result(404, {});
    });
    await page.setContent(ADMIN_HTML.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<link\b[^>]*>/gi, ''));
    await page.addStyleTag({ content: ADMIN_CSS });
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
    assert.equal(await page.locator('#next').isDisabled(), true);
    await page.evaluate(() => { window.fetch = async (url, init) => { const { status, body } = await window.__ordinaryRequest(url, init?.method || 'GET'); return { status, ok: status >= 200 && status < 300, json: async () => body }; }; });
    await page.addScriptTag({ content: `(()=>{\n${adminSource}\n})();` });
    await page.waitForFunction(() => document.querySelector('#identity').textContent.includes('Could not load account'));
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('#users tr').length === 25 && document.querySelector('#identity').textContent === 'Sample User · free');
    assert.equal(identityReads, 2);
    await page.locator('#query').fill('draft');
    const heldPage = gate(); pageHold = heldPage;
    await page.locator('#next').click(); await page.waitForFunction(() => document.querySelector('#next').disabled);
    assert.equal(await page.locator('#next').isDisabled(), true); heldPage.release();
    await page.waitForFunction(() => document.querySelectorAll('#users tr').length === 1);
    assert.deepEqual(requests.filter(r => r.path.endsWith('/users')).at(-1), { path: '/api/admin/users', method: 'GET', offset: 25, q: '' });
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('#users tr').length === 3);
    await page.locator('#query').fill(''); await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('#users tr').length === 25);
    const heldPost = gate(); postHold = heldPost;
    await page.locator('#discord-id').fill('111111111111111111'); await page.getByRole('button', { name: 'Register as Free' }).click();
    await page.locator('#discord-id').fill('333333333333333333');
    const heldNext = gate(); pageHold = heldNext; await page.locator('#next').click();
    await page.waitForFunction(() => document.querySelector('#next').disabled);
    failAudit = true; heldPost.release();
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Registration saved'));
    heldNext.release(); await page.waitForFunction(() => document.querySelectorAll('#users tr').length === 1);
    assert.equal(await page.locator('#discord-id').inputValue(), '333333333333333333');
    assert.equal(requests.filter(r => r.path.endsWith('/users') && r.method === 'GET').at(-1).offset, 25);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent === '');
    failCsrf = true; await page.getByRole('button', { name: 'Logout', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#status').textContent.includes('503'));
    assert.doesNotMatch(await page.locator('#status').textContent(), /Session expired/);
    assert.equal(requests.filter(r => r.path.endsWith('/logout')).length, 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ordinaryAdminDom: 'pass', identityReads, registrationSaved, requestCount: requests.length, browser: browser.version() }));
  } finally { await context.close(); }
} finally { await browser.close(); }
