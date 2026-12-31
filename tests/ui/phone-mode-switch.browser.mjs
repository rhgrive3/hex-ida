/*
 * REG-PHONE-HEX-SWITCH: on a phone the Assembly / Hex switch was a clipped 1px
 * box at the top edge of the screen, so nothing on the screen led to the bytes.
 * REG-PHONE-COUNT-CUT: "called from 1 place" and "1 method, 2 fields" ended in
 * an ellipsis before the number was read.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { chromium } = await import('playwright');
const browser = await chromium.launch({ args: ['--no-sandbox'] });
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 9).join(' ')}`); }
}

for (const [name, width, height] of [['phone', 393, 852], ['small phone', 320, 568], ['phone on its side', 852, 393], ['small phone on its side', 568, 320]]) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 30000 });
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });

  await check(`${name}: without a file there is no switch`, async () => {
    assert.equal(await page.locator('#mode-switch').isVisible(), false);
  });

  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'), null, { timeout: 30000 });
  await page.locator('.app.ui-screen-route').waitFor(); // opening a file ends on 調べる
  const go = async (route, ready) => { await page.evaluate((r) => window.__hexUi.router.navigate(r), route); await page.locator(ready).first().waitFor(); };
  await go('/code', '.viewport.mode-asm .row');

  await check(`${name}: a finger reaches the bytes and comes back`, async () => {
    for (const mode of ['hex', 'asm']) {
      const seg = page.locator(`#mode-switch [data-mode="${mode}"]`);
      const box = await seg.boundingBox();
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, JSON.stringify(box));
      assert.ok(box.height >= 40 && box.width >= 44, JSON.stringify(box));
      // The point in its middle belongs to it: nothing lies on top and nothing clips it.
      assert.ok(await seg.evaluate((node) => {
        const r = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }), mode);
      await seg.tap();
      await page.locator(`.viewport.mode-${mode} .row`).first().waitFor();
      assert.equal(await seg.getAttribute('aria-selected'), 'true');
      const plate = await page.locator('#mode-switch .seg').evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor));
      assert.notEqual(plate[0], plate[1], 'the chosen one is marked');
    }
  });

  await check(`${name}: the switch covers neither the title nor the listing`, async () => {
    const [bar, title, listing] = await page.evaluate(() => ['#mode-switch', '.nt-title-name', '.viewwrap'].map((s) => {
      const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }));
    assert.ok(bar.bottom <= listing.top + 1, JSON.stringify([bar, listing]));
    assert.ok(bar.top >= title.bottom || bar.left >= title.right, JSON.stringify([bar, title]));
  });

  if (width < 744 && height > 500) await check(`${name}: counts are read to their end`, async () => {
    const cut = (selector) => page.locator(selector).evaluateAll((nodes) => nodes.filter((node) => node.checkVisibility() && (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)).map((node) => node.textContent));
    await page.waitForFunction(() => window.__app.store.get('programReady') === true, null, { timeout: 30000 });
    await go('/results', '.rs-starters .ui-list-row-subtitle');
    assert.ok((await page.locator('.rs-starters .ui-list-row-subtitle').allTextContents()).some((text) => /「.+か所/.test(text)), 'a row with a text and a count');
    assert.deepEqual(await cut('.rs-starters .ui-list-row-subtitle'), []);
    await go('/explorer/classes', '.ui-index-row [data-cell="kind"]');
    assert.match(await page.locator('.ui-index-row [data-cell="kind"]').first().textContent(), /2 フィールド/);
    assert.deepEqual(await cut('.ui-index-row [data-cell="kind"]'), []);
    await go('/investigate', '.ui-mission-analysis');
    assert.deepEqual(await cut('.ui-mission-analysis, .ui-mission > .ui-quickstart-heading'), []);
  });
  await context.close();
}

await browser.close();
server.close();
process.exitCode = failures ? 1 : 0;
