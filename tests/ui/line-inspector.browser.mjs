/*
 * REG-INSPECTOR-LAYOUT: what one tap on an instruction gives. The pane below the
 * code cut its texts off on an upright iPad, disappeared with 説明 off, and said
 * in a toast over itself that a second tap would open more.
 * REG-DETAIL-ORDER: the sheet with everything about a line was one long wall
 * with the actions between the paragraphs.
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

  const tap = async (address) => {
    await page.locator('#rows .row:visible').filter({ hasText: address }).locator('.c-mn').tap();
    await page.waitForFunction((a) => document.querySelector('.nt-ins-facts dd')?.textContent.endsWith(a), address);
  };
  const visible = (selector) => page.locator(selector).evaluateAll((nodes) => nodes.filter((node) => node.checkVisibility()).map((node) => { const box = node.getBoundingClientRect(); return { text: node.textContent.trim(), x: box.x, y: box.y, right: box.right, bottom: box.bottom, width: box.width, height: box.height, cut: node.scrollWidth > node.clientWidth + 1 }; }));

  await check(`${name}: choosing a line changes neither the height of the pane nor shows a toast`, async () => {
    await tap('100000450');
    const [first] = await visible('.nt-inspector');
    await tap('10000045C');
    const [second] = await visible('.nt-inspector');
    assert.equal(second.height, first.height);
    assert.equal(await page.locator('.toast:visible').count(), 0);
  });
  await check(`${name}: explanation, facts and six actions stand apart and inside the pane`, async () => {
    const [pane] = await visible('.nt-inspector');
    const actions = await visible('.nt-ins-action');
    assert.deepEqual(actions.map((a) => a.text), ['参照元', '書き換え', 'メモ', '疑似C', 'コピー', '詳細']);
    for (const action of actions) assert.ok(action.height >= 44 && action.width >= 44 && !action.cut, JSON.stringify(action));
    const facts = await visible('.nt-ins-facts');
    const parts = [...await visible('.nt-ins-code'), ...await visible('.nt-ins-note'), ...await visible('.nt-ins-value'), ...actions]
      // Facts that do not fit on their line are left out as a whole.
      .filter((part) => !facts.length || part.text === '' || actions.some((a) => a.y === part.y) || part.y < facts[0].bottom - 1);
    assert.ok(parts.some((part) => part.text.includes('0x10000046C')));
    for (const part of parts) {
      assert.ok(part.x >= pane.x && part.right <= pane.right + 1 && part.y >= pane.y && part.bottom <= pane.bottom + 1, JSON.stringify([part, pane]));
      for (const other of parts) if (other !== part) assert.ok(part.right <= other.x + 1 || other.right <= part.x + 1 || part.bottom <= other.y + 1 || other.bottom <= part.y + 1, JSON.stringify([part, other]));
    }
  });
  await check(`${name}: the destination opens, and names the line that jumps to it`, async () => {
    await page.locator('.nt-ins-value.is-jump').first().tap();
    await page.waitForFunction(() => window.__app.viewer.rowAddress(window.__app.viewer.selectedRow) === 0x10000046Cn);
    await page.locator('.nt-ins-fact').filter({ hasText: 'ここへ来る行' }).filter({ hasText: '0x10000045C' }).waitFor();
  });
  await check(`${name}: with 説明 off the pane still explains the line`, async () => {
    await page.evaluate(() => window.__app.setExplain(false));
    await tap('100000464');
    assert.match(await page.locator('.nt-ins-note').innerText(), /加算/);
    await page.evaluate(() => window.__app.setExplain(true));
  });
  await check(`${name}: 詳細 shows meaning and actions first, reference folded`, async () => {
    await tap('10000045C');
    await page.locator('.nt-ins-action[data-action="detail"]').tap();
    const sheet = page.locator('.sheet:not(.parked) .detail');
    await sheet.waitFor();
    const order = await sheet.evaluate((node) => [...node.children].map((part) => part.matches('details') ? (part.open ? 'open' : 'folded') : part.className.split(' ')[0]));
    assert.equal(order[0], 'det-head');
    assert.deepEqual(order.slice(-2), ['folded', 'folded']);
    assert.ok(!order.slice(0, -2).includes('folded'));
    for (const label of ['メモを書く', '命令を書き換える', '分岐条件を反対にする', '参照元', '関数に名前を付ける']) assert.equal(await sheet.getByText(label, { exact: true }).count(), 1, label);
    assert.ok(await sheet.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  });
  await context.close();
}
await browser.close();
server.close();
console.log(`${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
