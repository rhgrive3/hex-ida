/*
 * The sidebar: hiding it, its width, editing it, and the drawer of a phone.
 *
 * REG-SOURCE-LIST-MOTION: hiding it animates the width of the content. Laid
 * out frame by frame, the listing measured and drew itself some thirteen times
 * per press. Expected: it gets its new width once.
 * REG-SOURCE-LIST-HUD: with the sidebar hidden the progress of background work
 * went with it. Expected: it stands in a line of its own below the content.
 * REG-SOURCE-LIST-ONE-SELECTION: the place was marked grey and the function
 * blue, both at once. Expected: one mark, on the innermost row.
 * REG-DRAWER-CLOSE: the phone drawer slid in and vanished. Expected: it slides
 * out again, taking no taps meanwhile.
 * REG-DRAWER-SWIPE: a push to the left did nothing. Expected: the drawer goes
 * with the finger, closes when pushed far enough and otherwise comes back.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json; charset=utf-8' };
const KEY = 'hexviewer.source-list.v1';

const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
const pw = await import('playwright');
const lib = pw.chromium ? pw : pw.default;
const engines = [];
for (const engine of ['webkit', 'chromium']) {
  try { engines.push([engine, await lib[engine].launch()]); } catch { console.log(`note  ${engine} is not installed here`); }
}
if (!engines.length) { console.error('no browser engine could be launched'); process.exit(1); }

let failures = 0;
const check = async (name, run) => {
  try { await run(); console.log('ok    ' + name); } catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 6).join(' ')}`); }
};
const sample = async (page) => {
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2000 }).catch(() => {});
  await page.evaluate(async () => {
    const app = window.__app;
    await app.openSample();
    await app.symbolsReady;
    await app.ensureFunctions(app.codeRegion());
    window.__hexUi.router.navigate('/code');
  });
  await page.waitForTimeout(600);
};
async function open(browser, width, height, options = {}) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, locale: 'ja-JP', ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await sample(page);
  return { page, errors, close: () => context.close() };
}
const go = async (page, route) => { await page.evaluate((to) => window.__hexUi.router.navigate(to), route); await page.waitForTimeout(400); };
const settled = (page) => page.waitForFunction(() => !document.documentElement.classList.contains('nt-side-moving'));
const width = (page) => page.evaluate(() => Math.round(document.querySelector('.nt-source').getBoundingClientRect().width));
const contentLeft = (page) => page.evaluate(() => Math.round(document.querySelector('.viewwrap').getBoundingClientRect().left));
const stored = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key))?.list, KEY);
const placesShown = (page) => page.locator('.nt-source .ui-nav-item:visible .ui-nav-label').allTextContents();

async function ordinaryUiBoundary(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  try {
    await page.route(origin + '/ordinary-ui-fixture', route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body><div id="overlays"></div><div id="shell"><div id="chrome"></div><nav id="places"></nav></div></body></html>',
    }));
    await page.goto(origin + '/ordinary-ui-fixture');
    const actual = await page.evaluate(async () => {
      const { installSourceList } = await import('/js/ui/source-list.js');
      const { createBookmarkFoldersBar } = await import('/js/ui/bookmark-folders.js');
      const file = {};
      let marks = [
        { addr: 11n, name: 'valid A' }, { addr: 'not-an-address', name: 'invalid' },
        { addr: '0x12', name: 'valid B' },
      ];
      const app = { store: { get: key => key === 'fileInfo' ? file : null }, bookmarks: { list: () => marks } };
      const root = document.documentElement, shell = document.querySelector('#shell'), chrome = document.querySelector('#chrome'), nav = document.querySelector('#places');
      const controller = new AbortController();
      const common = { app, ui: { router: { current: { route: { id: 'settings' } } }, actions: { register() {} } }, shell, chrome, nav, wide: matchMedia('(min-width: 700px)'), signal: controller.signal, root };
      const results = {};
      try {
        let source = installSourceList(common);
        results.list = [...source.side.querySelectorAll('.nt-source-bookmarks .nt-source-row')].map(row => row.textContent);
        source.destroy();
      } catch (err) { results.list = String(err); }
      // The preceding baseline may reject the malformed row. Test teardown with
      // valid data separately, cancelling a long press before its timer fires.
      marks = [{ addr: 11n, name: 'valid A' }];
      controller.abort();
      shell.innerHTML = '<div id="chrome2"></div><nav id="places2"></nav>';
      const fresh = new AbortController();
      const ownNav = shell.querySelector('#places2');
      const source = installSourceList({ ...common, chrome: shell.querySelector('#chrome2'), nav: ownNav, signal: fresh.signal });
      // REG-SOURCE-LIST-POINTER-LIFETIME (#10283): an expired pointer
      // must report the failing control without starting a resize or a drag.
      const { getFallbackCount } = await import('/js/core/wasm-telemetry.js');
      const failedCapture = (node, control) => {
        const reason = 'ui:' + control + ':set-pointer-capture-failed';
        const before = getFallbackCount(reason);
        node.setPointerCapture = () => { throw new DOMException('expired', 'NotFoundError'); };
        node.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 23 }));
        node.dispatchEvent(new PointerEvent('pointermove', { pointerId: 23, clientY: 55 }));
        return getFallbackCount(reason) - before;
      };
      results.resizeFailure = failedCapture(source.side.querySelector('.nt-source-edge'), 'source-list');
      results.resizing = root.classList.contains('nt-side-resizing');
      const { openSourceListEditor } = await import('/js/ui/source-list-editor.js');
      const { readSourceList } = await import('/js/ui/source-list-layout.js');
      const editor = openSourceListEditor({ read: () => readSourceList(localStorage), change() {}, reset() {} });
      results.dragFailure = failedCapture(editor.root.querySelector('.nt-edit-handle'), 'source-list-editor');
      results.dragging = !!editor.root.querySelector('.is-moving');
      editor.close();
      ownNav.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 18, isPrimary: true }));
      fresh.abort();
      source.destroy();
      await new Promise(resolve => setTimeout(resolve, 550));
      results.menuAfterDestroy = !!document.querySelector('.menu');
      const { closeMenu } = await import('/js/ui.js');
      closeMenu();
      // The invalid baseline also installed a one-click release guard.
      document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      marks = [{ addr: 11n, name: 'valid A' }, { addr: 'not-an-address', name: 'invalid' }, { addr: '0x12', name: 'valid B' }];
      const bar = createBookmarkFoldersBar(app, () => {});
      document.body.append(bar.root); bar.refresh(marks);
      bar.root.querySelector('.ui-folder-menu').click();
      document.querySelector('.menu [role="menuitem"]').click();
      results.members = [...document.querySelectorAll('.ui-folder-member-name')].map(row => row.textContent);
      return results;
    });
    assert.deepEqual(actual, {
      list: ['valid B', 'valid A'], menuAfterDestroy: false, members: ['valid A', 'valid B'],
      resizeFailure: 1, resizing: false, dragFailure: 1, dragging: false,
    });

    const refresh = await page.evaluate(async () => {
      const { installSourceList } = await import('/js/ui/source-list.js');
      const { readSourceList, saveSourceList } = await import('/js/ui/source-list-layout.js');
      const { places } = readSourceList(localStorage);
      places.find(place => place.id === 'settings').on = true;
      saveSourceList(localStorage, { places });
      const shell = document.querySelector('#shell');
      const chrome = document.createElement('div'), nav = document.createElement('nav');
      shell.replaceChildren(chrome, nav);
      const router = { current: { route: { id: 'settings' } } };
      const controller = new AbortController();
      const source = installSourceList({
        app: {}, ui: { router, actions: { register() {} } }, chrome, nav, shell,
        wide: matchMedia('(min-width: 700px)'), signal: controller.signal, root: document.documentElement,
      });
      // REG-SOURCE-LIST-REFRESH: a repeated route should leave the sidebar alone.
      const results = {};
      router.current = { route: { id: 'explorer' }, params: { scope: 'strings' } };
      source.sync();
      const scopes = source.side.querySelector('.nt-source-scopes');
      const selected = () => [...scopes.querySelectorAll('[aria-current="page"]')].map(row => row.dataset.scope);
      results.initial = selected();
      const observer = new MutationObserver(() => {});
      observer.observe(source.side, { subtree: true, childList: true, attributes: true });
      for (let i = 0; i < 100; i++) source.sync();
      results.refreshWrites = observer.takeRecords().length;
      router.current.params.scope = 'data';
      document.dispatchEvent(new CustomEvent('hex:route-shown'));
      results.changed = observer.takeRecords().map(({ target, attributeName }) => [target.dataset.scope, attributeName]);
      observer.disconnect();
      results.selected = selected();
      results.settings = nav.querySelector('[data-place="settings"]').getAttribute('aria-current');
      const { setLang } = await import('/js/i18n.js');
      setLang('en');
      document.dispatchEvent(new CustomEvent('hex:language-changed'));
      results.translated = scopes.querySelector('[aria-current="page"]')?.textContent;
      router.current.params.scope = 'unknown';
      source.sync();
      results.fallback = selected();
      controller.abort();
      source.destroy();
      return results;
    });
    assert.deepEqual(refresh, {
      initial: ['strings'], refreshWrites: 0, changed: [['strings', 'aria-current'], ['data', 'aria-current']],
      selected: ['data'], settings: 'false', translated: 'Data', fallback: ['functions'],
    });
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

for (const [engine, browser] of engines) {
  await check(`${engine}: REG-SOURCE-LIST-MALFORMED-ROWS, REFRESH and POINTER-LIFETIME`, () => ordinaryUiBoundary(browser, `http://127.0.0.1:${server.address().port}`));
  for (const [name, w, h] of /** @type {const} */ ([['landscape', 1180, 820], ['portrait', 820, 1180]])) {
    const { page, errors, close } = await open(browser, w, h);
    const toggle = page.locator('.nt-side-toggle');
    await check(`${engine} ${name}: REG-SOURCE-LIST-MOTION: hidden and shown, the listing is laid out once each way`, async () => {
      const at = await contentLeft(page);
      assert.ok(at > 150);
      const run = async () => {
        await page.evaluate(() => {
          const seen = window.__seen = { widths: [], lefts: [] };
          const rows = document.querySelector('.viewwrap');
          seen.observer = new ResizeObserver(([entry]) => seen.widths.push(Math.round(entry.contentRect.width)));
          seen.observer.observe(rows);
          const frame = () => { seen.lefts.push(Math.round(rows.getBoundingClientRect().left)); if (!seen.done) requestAnimationFrame(frame); };
          requestAnimationFrame(frame);
        });
        await page.waitForTimeout(60);
        await toggle.click();
        await settled(page);
        await page.waitForTimeout(80);
        return page.evaluate(() => { const seen = window.__seen; seen.done = true; seen.observer.disconnect(); return { widths: seen.widths, lefts: [...new Set(seen.lefts)] }; });
      };
      const hiding = await run();
      assert.ok(hiding.lefts.length > 4, `it moves: ${hiding.lefts}`);
      assert.equal(await contentLeft(page), 0);
      assert.ok(new Set(hiding.widths).size <= 2, `widths while hiding: ${hiding.widths}`); // the first is the width before
      const showing = await run();
      assert.ok(showing.lefts.length > 4, `it moves: ${showing.lefts}`);
      assert.equal(await contentLeft(page), at);
      assert.ok(new Set(showing.widths).size <= 2, `widths while showing: ${showing.widths}`);
    });
    await check(`${engine} ${name}: hidden, it takes no focus and stays hidden after a reload`, async () => {
      await page.locator('.nt-source .ui-nav-item').first().focus();
      await page.keyboard.press('Control+Meta+KeyS');
      await settled(page);
      assert.equal(await toggle.evaluate((node) => node === document.activeElement), true, 'the focus goes to the button that brings it back');
      assert.deepEqual(await page.locator('.nt-source').evaluate((node) => [node.hidden, node.inert]), [true, true]);
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await page.reload();
      // REG-CODE-EMPTY-RESTORE: a history entry for /code can be restored
      // before the sample is reopened. No modal should block the menu.
      await page.waitForFunction(() => window.__hexUi?.router?._pendingRestore === false);
      assert.equal(await page.locator('#overlays .dialog').count(), 0);
      await sample(page);
      assert.equal(await contentLeft(page), 0);
      assert.equal(await page.locator('.nt-source').isVisible(), false);
    });
    await check(`${engine} ${name}: hidden, the index brings its own tabs and the menu still has the settings`, async () => {
      await go(page, '/explorer/strings');
      assert.equal(await page.locator('.ui-screen[data-screen="explorer"] .ui-tab-rail').isVisible(), true);
      await page.locator('.ui-more-button').click();
      const items = await page.locator('.menu [role="menuitem"]').allTextContents();
      for (const item of ['設定', 'サイドバーを編集', 'ヘルプ']) assert.ok(items.includes(item), item);
      await page.keyboard.press('Escape');
    });
    await check(`${engine} ${name}: REG-SOURCE-LIST-HUD: background work stays in sight`, async () => {
      const hud = page.locator('.auto-hud');
      const was = await hud.evaluate((node) => { const before = node.hidden; node.hidden = false; return before; });
      const [box, content] = await page.evaluate(() => ['.auto-hud', '.ui-route-host'].map((selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, height: r.height }; }));
      assert.ok(box.height > 0 && box.bottom <= h && box.x >= 0 && box.right <= w, JSON.stringify(box));
      assert.ok(content.bottom <= box.y + 1, 'it covers nothing');
      await hud.evaluate((node, hidden) => { node.hidden = hidden; }, was);
    });
    await check(`${engine} ${name}: one place holds the categories while it is shown`, async () => {
      await page.keyboard.press('Control+Alt+KeyS');
      await settled(page);
      assert.equal(await page.locator('.ui-screen[data-screen="explorer"] .ui-tab-rail').isVisible(), false);
      assert.equal(await page.locator('[data-scope][aria-current="page"]').textContent(), '文字列');
    });
    await check(`${engine} ${name}: REG-SOURCE-LIST-ONE-SELECTION: one row is marked`, async () => {
      const marked = () => page.evaluate(() => [...document.querySelectorAll('.nt-source :is(.ui-nav-item, .nt-source-row, .ui-function-list-row)')]
        .filter((node) => node.getBoundingClientRect().height && !/^rgba\(0, 0, 0, 0\)$/.test(getComputedStyle(node).backgroundColor)).map((node) => node.textContent.trim()));
      await page.mouse.move(w - 5, h / 2);
      await page.waitForTimeout(250); // the colour of a row fades
      assert.deepEqual(await marked(), ['文字列']);
      const address = await page.evaluate(() => { const app = window.__app; return app.symbols.functionList(app.codeRegion(), 9)[1].addr.toString(); });
      await go(page, `/function/${address}/pseudocode`);
      await page.locator('.ui-function-list-row[aria-current="true"]').waitFor();
      assert.equal((await marked()).length, 1);
    });
    await check(`${engine} ${name}: its edge makes it wider, by pointer and by keys, and that is kept`, async () => {
      const from = await width(page);
      const edge = await page.locator('.nt-source-edge').boundingBox();
      await page.mouse.move(edge.x + edge.width / 2, h / 2);
      await page.mouse.down();
      await page.mouse.move(edge.x + edge.width / 2 + 60, h / 2, { steps: 5 });
      await page.mouse.up();
      assert.ok(Math.abs(await width(page) - from - 60) <= 1, String(await width(page)));
      await page.locator('.nt-source-edge').focus();
      await page.keyboard.press('ArrowLeft');
      const now = await width(page);
      assert.ok(Math.abs(now - from - 44) <= 1);
      assert.equal((await stored(page)).width, now);
      await page.locator('.nt-source-edge').dblclick();
      await page.waitForTimeout(100);
      assert.equal(await width(page), from);
    });
    await check(`${engine} ${name}: places and sections are moved, hidden, and brought back`, async () => {
      await go(page, '/code');
      assert.deepEqual((await placesShown(page)).slice(0, 4), ['調べる', 'コード', '索引', '結果']);
      await page.getByRole('button', { name: 'サイドバーを編集', exact: true }).click();
      const editor = page.locator('.nt-side-editor');
      await editor.waitFor();
      await page.waitForTimeout(400);
      // by hand
      const handle = (id) => editor.locator(`[data-id="${id}"] .nt-edit-handle`);
      assert.equal(await handle('results').evaluate(node => getComputedStyle(node).touchAction), 'none');
      const handleBox = async (id) => {
        const box = await handle(id).boundingBox();
        assert.ok(box, `the sidebar reorder handle for ${id} must be visible`);
        assert.ok(box.width >= 44 && box.height >= 44, `the ${id} handle must be at least 44px on both axes`);
        return box;
      };
      // REG-SOURCE-LIST-POINTER-LIFETIME: a synthetic pointer never acquired capture.
      await handle('results').dispatchEvent('pointerdown', { pointerId: 12345, pointerType: 'mouse', button: 0, clientY: 42 });
      assert.equal(await editor.locator('.is-moving').count(), 0);
      const start = await handleBox('results');
      const target = await handleBox('investigate');
      await page.mouse.move(start.x + 20, start.y + 24);
      await page.mouse.down();
      await page.mouse.move(target.x + 20, target.y + 20, { steps: 8 });
      await page.mouse.up();
      assert.deepEqual((await placesShown(page)).slice(0, 4), ['結果', '調べる', 'コード', '索引']);
      // by keys, and the focus stays with what was moved
      await handle('results').focus();
      await page.keyboard.press('ArrowDown');
      assert.deepEqual((await placesShown(page)).slice(0, 4), ['調べる', '結果', 'コード', '索引']);
      assert.equal(await handle('results').evaluate((node) => node === document.activeElement), true);
      assert.match(await editor.locator('[role="status"]').textContent(), /結果：\d+件中 2番目/);
      // by the menu of the handle
      await handle('settings').click();
      await page.locator('.menu').getByRole('menuitem', { name: 'いちばん上へ' }).click();
      await editor.locator('[data-id="settings"] input').check();
      await editor.locator('[data-id="explorer"] input').uncheck();
      await editor.locator('[data-id="functions"] input').uncheck();
      assert.deepEqual((await placesShown(page)).slice(0, 4), ['設定', '調べる', '結果', 'コード']);
      assert.equal(await page.locator('.ui-function-list').isVisible(), false);
      await editor.locator('.sheet-done').click();
      await page.reload();
      await sample(page);
      assert.deepEqual((await placesShown(page)).slice(0, 4), ['設定', '調べる', '結果', 'コード']);
      await page.locator('.nt-source .ui-nav-item').filter({ hasText: '設定' }).click();
      await page.waitForFunction(() => window.__hexUi.router.current.route.id === 'settings');
      assert.equal(await page.locator('.nt-source .ui-nav-item[aria-current="page"]').textContent(), '設定');
      // 設定 asks for the editor with an event.
      await page.evaluate(() => document.dispatchEvent(new CustomEvent('hex:edit-sidebar')));
      await page.waitForFunction(() => document.activeElement?.matches('.nt-side-editor'));
      const resetButton = editor.getByRole('button', { name: '既定に戻す' });
      await resetButton.press('Enter');
      assert.equal(await resetButton.evaluate(node => node === document.activeElement), true);
      assert.deepEqual((await placesShown(page)).slice(0, 4), ['調べる', 'コード', '索引', '結果']);
      assert.equal(await page.evaluate((key) => localStorage.getItem(key), KEY), null);
      await editor.locator('.sheet-done').click();
    });
    await check(`${engine} ${name}: bookmarks appear when there are some`, async () => {
      const marks = page.locator('.nt-source-bookmarks');
      assert.equal(await marks.isVisible(), false);
      await page.evaluate(() => { const app = window.__app; const [, second] = app.symbols.functionList(app.codeRegion(), 9); app.bookmarks.toggle(second.addr, { name: second.name }); });
      await marks.locator('.nt-source-row').waitFor();
      await marks.locator('.nt-source-row').click();
      await page.waitForFunction(() => window.__hexUi.router.current.route.id === 'code');
      await page.evaluate(() => { const app = window.__app; const [, second] = app.symbols.functionList(app.codeRegion(), 9); app.bookmarks.toggle(second.addr, { name: second.name }); });
      assert.equal(await marks.isVisible(), false);
    });
    await check(`${engine} ${name}: REG-BOOKMARKS-FILTER: the way to all bookmarks shows bookmarks, whatever the index opens with`, async () => {
      await page.evaluate(async () => {
        const app = window.__app, { saveIndexView } = await import(new URL('js/ui/index-view.js', document.baseURI).href);
        for (const { addr, name } of app.symbols.functionList(app.codeRegion(), 9).slice(0, 8)) app.bookmarks.toggle(addr, { name });
        saveIndexView({ openFilter: 'all' });
      });
      await page.locator('.nt-source-bookmarks .nt-source-row').last().click();
      await page.locator('.ui-screen[data-screen="explorer"] .ui-virtual-row').first().waitFor();
      const chosen = () => page.locator('.ui-screen[data-screen="explorer"] [aria-pressed="true"]', { hasText: '保存済み' });
      await chosen().first().waitFor({ state: 'attached' });
      await go(page, '/code');
      await go(page, '/explorer/functions');
      assert.equal(await chosen().count(), 0, 'the plain way in keeps to the setting');
    });
    await check(`${engine} ${name}: REG-UNFILE-FROM-ALL: a bookmark leaves its folder from the list of all folders`, async () => {
      const first = await page.evaluate(() => { const { bookmarks } = window.__app; const [one, two] = bookmarks.list(); bookmarks.moveAllToFolder([String(one.addr)], 'A'); bookmarks.moveAllToFolder([String(two.addr)], 'B'); return String(one.addr); });
      await page.evaluate(() => window.__hexUi.actions.run('command.run', 'bookmarks'));
      await page.locator('.ui-folder-menu').click();
      await page.getByText('フォルダへ移動…').click();
      const sheet = page.locator('.sheet:has(> .ui-folder-sheet)').last();
      await sheet.locator('select').selectOption({ label: '未分類' });
      await sheet.locator('.ui-folder-member', { hasText: '0x' + BigInt(first).toString(16).toUpperCase() }).click();
      await sheet.locator('.btn-primary').click();
      assert.deepEqual(await page.evaluate(() => window.__app.bookmarks.list().map((item) => item.folder).filter(Boolean)), ['B']);
    });
    await check(`${engine} ${name}: REG-RECENT-SAME-NAME: of two functions of one name, each row opens its own`, async () => {
      const [a, b] = await page.evaluate(async (key) => {
        const app = window.__app, { defaultSourceList } = await import(new URL('js/ui/source-list-layout.js', document.baseURI).href);
        const list = defaultSourceList();
        for (const item of list.sections) if (item.id === 'recent') item.on = true;
        localStorage.setItem(key, JSON.stringify({ version: 1, list }));
        return app.symbols.functionList(app.codeRegion(), 9).slice(0, 2).map(({ addr }) => String(addr));
      }, KEY);
      await page.reload();
      await sample(page);
      await page.evaluate((all) => { const { symbols } = window.__app; for (const addr of all) symbols.rename(BigInt(addr), 'same'); }, [a, b]);
      for (const at of [a, b, a]) await go(page, `/function/${at}/overview`);
      const rows = page.locator('.nt-source-recent .nt-source-row');
      assert.deepEqual((await rows.allTextContents()).slice(0, 2), ['same', 'same']);
      await rows.nth(1).click();
      await page.waitForFunction((at) => String(BigInt(window.__hexUi.router.current.params.address)) === at, b);
    });
    await check(`${engine} ${name}: no page errors`, async () => assert.deepEqual(errors, []));
    await close();
  }
  {
    const { page, close } = await open(browser, 1180, 820, { reducedMotion: 'reduce' });
    await check(`${engine}: with reduced motion it is gone at once`, async () => {
      await page.locator('.nt-side-toggle').click();
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains('nt-side-moving')), false);
      assert.equal(await contentLeft(page), 0);
      assert.equal(await page.locator('#app').evaluate(node => getComputedStyle(node).transitionProperty), 'none');
    });
    await check(`${engine}: a store that cannot be read is said so and kept`, async () => {
      await page.evaluate((key) => localStorage.setItem(key, '{"version":9}'), KEY);
      await page.reload();
      await sample(page);
      assert.ok(await contentLeft(page) > 150, 'the default is shown');
      await page.locator('.nt-side-toggle').click();
      await page.evaluate(() => window.__hexUi.actions.run('sidebar.edit'));
      await page.locator('.nt-edit-warning').waitFor();
      assert.equal(await page.evaluate((key) => localStorage.getItem(key), KEY), '{"version":9}');
    });
    await close();
  }
  {
    const { page, errors, close } = await open(browser, 393, 852, { isMobile: engine === 'chromium' });
    await check(`${engine} phone: REG-DRAWER-CLOSE: the drawer slides out again`, async () => {
      await page.locator('.nt-side-button').click();
      await page.waitForTimeout(350);
      const source = page.locator('.nt-source');
      assert.equal(await source.evaluate((node) => Math.round(node.getBoundingClientRect().left)), 0);
      const edge = source.locator('.nt-source-edge');
      const drawerWidth = async () => {
        const bounds = await source.boundingBox();
        assert.ok(bounds, 'the open sidebar must be visible');
        return bounds.width;
      };
      const before = await drawerWidth();
      const grip = await edge.boundingBox();
      assert.ok(grip, 'the sidebar must expose a resize handle');
      assert.ok(grip.width >= 24);
      await page.mouse.move(grip.x + grip.width / 2, grip.y + 100);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2 - 32, grip.y + 100, {steps:5});
      await page.mouse.up();
      assert.equal(await drawerWidth(), before - 32);
      await edge.press('ArrowRight');
      assert.equal(await drawerWidth(), before - 16);
      await edge.dispatchEvent('keydown', { key:'ArrowRight', repeat:true });
      assert.equal(await drawerWidth(), before - 16, 'REG-DRAWER-WIDTH: ignore auto-repeat');
      for (let i = 0; i < 5; i++) await edge.press('ArrowRight');
      assert.ok(await drawerWidth() <= Math.floor(page.viewportSize().width * .75));
      assert.equal(Number(await edge.getAttribute('aria-valuenow')), await drawerWidth());
      const lefts = await page.evaluate(async () => {
        const node = document.querySelector('.nt-source');
        const seen = [];
        /** @type {HTMLElement} */ (document.querySelector('.nt-side-scrim')).click();
        while (node.getBoundingClientRect().width && seen.length < 90) {
          seen.push(Math.round(node.getBoundingClientRect().left));
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        return seen;
      });
      assert.ok(new Set(lefts).size > 4 && lefts.at(-1) < -100, `it moves: ${lefts}`);
      assert.equal(await source.isVisible(), false);
      assert.equal(await page.locator('.nt-side-scrim').isVisible(), false);
      assert.equal(await page.locator('.nt-side-button').evaluate((node) => node === document.activeElement), true);
      assert.equal(await page.locator('.viewwrap').evaluate((node) => !!node.closest('[inert]')), false);
    });
    await check(`${engine} phone: opened again while it closes, it stays open`, async () => {
      await page.locator('.nt-side-button').click();
      await page.waitForTimeout(300);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(40);
      await page.evaluate(() => /** @type {HTMLElement} */ (document.querySelector('.nt-side-button')).click());
      await page.waitForTimeout(500);
      assert.equal(await page.locator('.nt-source').isVisible(), true);
      assert.ok(await page.locator('.nt-source .ui-function-list-row').count() > 0, 'its functions are there');
    });
    if (engine === 'chromium') await check(`${engine} phone: REG-DRAWER-SWIPE: pushed to the left it follows the finger and closes; up and down it scrolls`, async () => {
      const cdp = await page.context().newCDPSession(page);
      const source = page.locator('.nt-source');
      const left = () => source.evaluate((node) => Math.round(node.getBoundingClientRect().left));
      const swipe = async (from, to, steps, pause) => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1] }] });
        let seen = 0;
        for (let i = 1; i <= steps; i++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: from[0] + (to[0] - from[0]) * i / steps, y: from[1] + (to[1] - from[1]) * i / steps }] });
          await page.waitForTimeout(pause);
          seen = Math.min(seen, await left());
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(400);
        return seen;
      };
      const at = await page.evaluate(() => window.__hexUi.router.current?.path ?? location.hash);
      const row = await page.locator('.nt-source .ui-function-list-row').first().boundingBox();
      const y = row.y + row.height / 2;
      if (!await source.isVisible()) await page.locator('.nt-side-button').click();
      await page.waitForTimeout(300);
      const short = await swipe([200, y], [150, y], 8, 30);
      assert.ok(short < -30, `it follows: ${short}`);
      assert.equal(await left(), 0, 'a short push comes back');
      assert.equal(await swipe([200, y], [190, y - 90], 8, 20), 0, 'up and down is not a push');
      const long = await swipe([240, y], [60, y], 10, 20);
      assert.ok(long < -150, `it follows: ${long}`);
      assert.equal(await source.isVisible(), false, 'a long push closes it');
      assert.equal(await page.evaluate(() => window.__hexUi.router.current?.path ?? location.hash), at, 'and opens nothing on the way');
      await page.locator('.nt-side-button').click();
      await page.waitForTimeout(350);
      assert.equal(await left(), 0, 'opened again it stands in its place');
    });
    await check(`${engine} phone: no page errors`, async () => assert.deepEqual(errors, []));
    await close();
  }
}
for (const [, browser] of engines) await browser.close();
server.close();
console.log(failures ? `${failures} failure(s)` : 'source list: PASS');
process.exit(failures ? 1 : 0);
