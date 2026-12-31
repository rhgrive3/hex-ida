/*
 * REG-LISTING-DENSITY: on a touch screen the listing was 44px a line, so an iPad
 * showed 13 instructions on mostly empty paper, and the explanations were hidden
 * although 説明 was on. A selected line was painted over in solid blue, which
 * erased the colours one reads it by. The hex dump ended in a strip of coloured
 * blocks that said nothing.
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

for (const [name, width, height, colorScheme] of [['iPad', 1180, 820, 'light'], ['iPad upright', 820, 1180, 'dark'], ['phone', 393, 852, 'light']]) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: true, isMobile: true, colorScheme });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(async () => { const app = window.__app; await app.openSample(); await app.symbolsReady; await app.ensureFunctions(app.codeRegion()); });
  await page.evaluate(() => window.__hexUi.router.navigate('/code'));
  await page.locator('#rows .row .c-mn').filter({ hasText: 'cmp' }).first().waitFor();

  await check(`${name}: a line is 28–32px and the code stays readable`, async () => {
    const row = await page.locator('#rows .row:visible').first().evaluate((node) => ({ height: node.getBoundingClientRect().height, size: parseFloat(getComputedStyle(node).fontSize) }));
    assert.ok(row.height >= 28 && row.height <= 32, JSON.stringify(row));
    assert.ok(row.size >= 13, JSON.stringify(row));
  });
  await check(`${name}: columns share their left edge and nothing runs under the next one`, async () => {
    const rows = await page.evaluate(() => [...document.querySelectorAll('#rows .row')].filter((row) => row.checkVisibility() && row.querySelector('.c-mn').textContent).slice(0, 14)
      .map((row) => [...row.children].filter((cell) => cell.checkVisibility() && getComputedStyle(cell).display !== 'none').map((cell) => { const box = cell.getBoundingClientRect(); return [cell.className, Math.round(box.left), Math.round(box.right)]; })));
    const lefts = new Map();
    for (const cells of rows) {
      const ordered = cells.filter(([kind]) => kind !== 'c-ascii').sort((a, b) => a[1] - b[1]);
      ordered.forEach(([kind, left, right], i) => {
        assert.equal(lefts.get(kind) ?? left, left, kind);
        lefts.set(kind, left);
        if (ordered[i + 1]) assert.ok(right <= ordered[i + 1][1] + 1, JSON.stringify(ordered));
        assert.ok(right <= width + 1, JSON.stringify(ordered));
      });
    }
    // With 説明 on, a tablet has the words beside the code.
    assert.equal(lefts.has('c-note'), width >= 744);
  });
  await check(`${name}: a selected line keeps the colours of its operands and is marked at the edge`, async () => {
    const colours = () => page.evaluate(() => {
      const row = [...document.querySelectorAll('#rows .row')].find((node) => node.querySelector('.c-mn').textContent === 'cmp');
      const mark = getComputedStyle(row, '::after');
      const probe = document.createElement('i'); probe.style.color = 'var(--nt-tint)'; document.body.append(probe);
      const tint = getComputedStyle(probe).color; probe.remove();
      return { reg: getComputedStyle(row.querySelector('.tok-reg')).color, sel: row.classList.contains('sel'), mark: mark.backgroundColor, width: mark.width, tint };
    });
    const before = await colours();
    await page.locator('#rows .row:visible').filter({ hasText: 'cmp' }).first().locator('.c-mn').tap();
    await page.waitForFunction(() => document.querySelector('#rows .row.sel .c-mn')?.textContent === 'cmp');
    const after = await colours();
    assert.equal(after.reg, before.reg);
    assert.equal(after.width, '3px');
    assert.equal(after.mark, after.tint);
  });
  await check(`${name}: the hex dump is address, bytes and text in line with their ruler`, async () => {
    await page.evaluate(() => window.__app.viewer.setMode('hex'));
    await page.locator('.mode-hex #rows .c-ascii span').first().waitFor();
    const result = await page.evaluate(() => {
      const row = document.querySelector('.mode-hex #rows .row');
      const box = (node) => node.getBoundingClientRect();
      const last = [...document.querySelectorAll('.mode-hex #rows .row')].slice(0, 4).filter((node) => box(node).top === box(row).top).pop();
      return {
        extra: [...document.querySelectorAll('.mode-hex #rows .c-ascii span')].filter((node) => !['none', 'normal'].includes(getComputedStyle(node, '::after').content)).length,
        left: box(row.querySelector('.c-addr')).left - box(document.querySelector('.viewwrap')).left,
        right: box(document.querySelector('.viewwrap')).right - box(last.querySelector('.c-ascii')).right,
      };
    });
    assert.equal(result.extra, 0, 'no picture beside the bytes');
    assert.ok(result.left >= 0 && result.right >= 0, JSON.stringify(result));
    if (width >= 744) assert.ok(Math.abs(result.left - result.right) <= 24, 'the dump stands in the middle: ' + JSON.stringify(result));
  });
  await context.close();
}
await browser.close();
server.close();
console.log(`${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
