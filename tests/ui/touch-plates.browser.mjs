/*
 * REG-TOUCH-PLATE: on an iPad every control was painted as high as the 44px a
 * finger needs. The Assembly / Hex segments hung out of their 34px track and
 * the filters of the index touched the toolbar. The box a finger hits stays
 * 44px, the plate the eye sees is smaller and stands inside its row.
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
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 2).join(' ')}`); }
}

/* The painted plate: the box without its transparent border. */
const plates = (page, selector) => page.locator(selector).evaluateAll((nodes) => nodes.filter((node) => node.checkVisibility()).map((node) => {
  const box = node.getBoundingClientRect();
  const style = getComputedStyle(node);
  const top = parseFloat(style.borderTopWidth);
  const bottom = parseFloat(style.borderBottomWidth);
  return { text: node.textContent.trim().slice(0, 12), hit: box.height, clip: style.backgroundClip, top: box.top + top, bottom: box.bottom - bottom, plate: box.height - top - bottom };
}));

for (const [name, width, height] of [['iPad', 1180, 820], ['iPad upright', 820, 1180], ['phone', 393, 852]]) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  const go = async (route, ready) => { await page.evaluate((r) => window.__hexUi.router.navigate(r), route); await page.locator(ready).first().waitFor(); };

  await check(`${name}: a segment is 44px to touch and stays inside its track`, async () => {
    await go('/settings', '.ui-segment');
    const [track] = await plates(page, '.ui-screen .ui-segment');
    const options = await plates(page, '.ui-screen .ui-segment:first-of-type > button');
    assert.ok(options.length >= 3);
    for (const option of options.slice(0, 3)) {
      assert.ok(option.hit >= 44, JSON.stringify(option));
      assert.equal(option.clip, 'padding-box');
      assert.ok(option.plate >= 26 && option.plate <= 34, JSON.stringify(option));
    }
    assert.ok(options[0].top >= track.top && options[0].bottom <= track.bottom, JSON.stringify([track, options[0]]));
  });

  if (width >= 744) {
    await check(`${name}: Assembly / Hex stand inside the toolbar and their own track`, async () => {
      await go('/code', '#mode-switch .seg');
      const [track] = await plates(page, '#mode-switch');
      const segments = await plates(page, '#mode-switch .seg');
      // Upright the switch stands in the address bar, on its side in the toolbar.
      const bars = await Promise.all(['.ui-product-chrome', '.addrbar'].map((bar) => page.locator(bar).boundingBox()));
      const bar = bars.find((box) => track.top >= box.y && track.top < box.y + box.height);
      assert.equal(segments.length, 2);
      for (const segment of segments) {
        assert.ok(segment.hit >= 44 && segment.top >= track.top && segment.bottom <= track.bottom, JSON.stringify([track, segment]));
      }
      assert.ok(track.top >= bar.y + 4 && track.bottom <= bar.y + bar.height - 4, JSON.stringify([bar, track]));
    });
    // The filters are one segmented control now (REG-INDEX-FOOT), so its track, its
    // segments and the two controls beside it are measured.
    await check(`${name}: the index filters keep clear of the lines above and below`, async () => {
      await go('/explorer/functions', '.ui-explorer-filter-chip');
      const row = await page.locator('.ui-explorer-controls').boundingBox();
      for (const plate of await plates(page, '.ui-explorer-controls :is(.ui-index-filter, .ui-index-filter > button, .ui-search-field, .ui-index-view-button)')) {
        assert.ok(plate.top >= row.y + 3 && plate.bottom <= row.y + row.height - 3, JSON.stringify([row, plate]));
      }
    });
  }
  await context.close();
}

await browser.close();
server.close();
if (failures) process.exit(1);
