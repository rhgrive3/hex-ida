/*
 * What a screen says about its own state, in a real browser on the sample file:
 * REG-INDEX-RESULT-COUNT, REG-MISSION-NOT-PROGRESS and REG-OMNIBOX-DISMISS.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json', '.wasm':'application/wasm' };
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 4).join(' ')}`); }
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type':MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ args:['--no-sandbox'] });

async function open(width, height, locale) {
  const context = await browser.newContext({ viewport:{ width, height }, locale, hasTouch:width < 900 });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  const done = page.locator('#overlays .sheet:not(.parked) .sheet-done');
  await done.last().click({ timeout:2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  await page.evaluate(async () => { const a = window.__app; await a.symbolsReady; await a.ensureFunctions(a.codeRegion()); });
  await page.waitForFunction(() => window.__app.getAutoAnalysisState?.()?.staged?.status === 'done');
  return { page, close:() => context.close() };
}
const go = (page, route) => page.evaluate(r => window.__hexUi.router.navigate(r), route);
const box = locator => locator.evaluate(node => { const r = node.getBoundingClientRect(); return { left:r.left, top:r.top, right:r.right, bottom:r.bottom }; });

for (const [width, height, locale] of [[390, 844, 'ja-JP'], [390, 844, 'en-US'], [1280, 800, 'ja-JP'], [1280, 800, 'en-US']]) {
  const ja = locale === 'ja-JP';
  const at = `${width} ${ja ? 'ja' : 'en'}`;
  const { page, close } = await open(width, height, locale);
  await check(`${at}: REG-INDEX-RESULT-COUNT: every index states its count, and a search its hits`, async () => {
    for (const scope of ['sections', 'external', 'data', 'strings']) {
      await go(page, `/explorer/${scope}`);
      const content = page.locator(`.ui-screen[data-scope="${scope}"] .ui-explorer-content, .ui-screen[data-screen="explorer"] .ui-explorer-content`).first();
      await page.waitForFunction(() => document.querySelector('.ui-explorer-content')?.querySelector('.ui-virtual-row, .ui-empty-state'));
      if (await content.locator('.ui-empty-state').count()) { assert.notEqual(scope, 'sections'); continue; }
      const note = content.locator('.ui-complete-note');
      assert.equal(await note.isVisible(), true, scope);
      assert.match(await note.innerText(), ja ? /^[\d,]+ 件/ : /^[\d,]+ items?/, scope);
    }
    await go(page, '/explorer/sections?q=text');
    const note = page.locator('.ui-explorer-content .ui-complete-note').getByText(ja ? /「text」に一致/ : /for “text”/);
    await note.waitFor();
    assert.match(await note.innerText(), ja ? /^「text」に一致 \d+ 件$/ : /^\d+ match(es)? for “text”$/);
  });
  await check(`${at}: REG-MISSION-NOT-PROGRESS: the checklist and the analysis state stand apart`, async () => {
    await go(page, '/investigate');
    const state = page.locator('.ui-mission-analysis');
    const steps = page.locator('.ui-mission > .ui-quickstart-heading');
    await state.waitFor();
    assert.equal(await state.innerText(), ja ? '解析: 完了' : 'Analysis: finished');
    assert.match(await steps.innerText(), ja ? /^調べ方の手順 \d \/ 6$/ : /^Guide: step \d \/ 6$/);
    const [a, b] = [await box(state), await box(steps)];
    // REG-INVESTIGATE-START: the guide leads its line now and the state ends it.
    assert.ok(a.right <= b.left || b.right <= a.left || a.bottom <= b.top + 1 || b.bottom <= a.top + 1, 'no overlap');
    assert.ok(a.right <= width);
    assert.ok(a.left >= 0 && b.right <= width);
  });
  await check(`${at}: REG-OMNIBOX-DISMISS: the list covers neither field nor header and ends with Escape and navigation`, async () => {
    await go(page, '/code');
    const list = page.locator('.ui-command-results');
    const input = page.locator('.ui-global-command');
    const show = async () => { await page.evaluate(() => window.__hexUi.actions.run('command.focus')); await input.fill('main'); await list.waitFor(); };
    await show();
    const [l, f, c] = [await box(list), await box(input), await box(page.locator('.ui-product-chrome'))];
    assert.ok(l.top >= f.bottom && l.top >= c.bottom - 1, JSON.stringify({ l, f, c }));
    assert.ok(l.left >= 0 && l.right <= width);
    await page.keyboard.press('Escape');
    assert.equal(await list.isVisible(), false);
    await page.waitForTimeout(400);
    assert.equal(await list.isVisible(), false, 'a late answer does not open it again');
    await show();
    await go(page, '/settings');
    assert.equal(await list.isVisible(), false, 'another screen');
    await show();
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('.ui-command-results').hidden, null, { timeout:3000 });
  });
  await close();
}
await browser.close();
server.close();
if (failures) { console.log(`${failures} failed`); process.exit(1); }
