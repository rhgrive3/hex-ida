/*
 * REG-GUIDE-SCREENS: help, the course and the glossary had kept the look from
 * before the redesign. On a phone a term's text touched the edge of the screen.
 * REG-GLOSSARY-LINES: twenty terms explain registers, flags or instructions line
 * by line, and the lines ran together in one paragraph.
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

for (const [name, width, height] of [['phone', 393, 852], ['small phone', 320, 568], ['tablet', 820, 1180], ['tablet on its side', 1180, 820]]) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 30000 });
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'), null, { timeout: 30000 });
  await page.locator('.app.ui-screen-route').waitFor(); // opening a file ends on 調べる
  const go = async (route, ready) => { await page.evaluate((r) => window.__hexUi.router.navigate(r), route); await page.locator(ready).first().waitFor(); };
  /** Texts closer than `least` to the edges of the page, and pages wider than the window. */
  const crowded = (least) => page.evaluate((least) => {
    const host = document.querySelector('.ui-route-host').getBoundingClientRect();
    const walker = document.createTreeWalker(document.querySelector('.ui-screen-body'), NodeFilter.SHOW_TEXT);
    const out = [];
    for (let node; (node = walker.nextNode());) {
      if (!node.data.trim() || !node.parentElement.checkVisibility() || node.parentElement.closest('pre')) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      const r = range.getBoundingClientRect();
      if (r.width && (r.left < host.left + least || r.right > host.right - least + 1)) out.push(node.data.slice(0, 20));
    }
    return out;
  }, least);

  await check(`${name}: help is made of the rows of settings`, async () => {
    await go('/settings', '.ui-rows-list');
    const look = () => page.locator('.ui-screen .ui-rows-list').first().evaluate((node) => {
      const own = getComputedStyle(node), around = getComputedStyle(node.closest('.ui-screen')), r = node.getBoundingClientRect();
      return [own.backgroundColor, own.borderRadius, around.backgroundColor, Math.round(r.left), Math.round(r.width)].join(' ');
    });
    const settings = await look();
    await go('/help', '.ui-faq-item');
    assert.equal(await look(), settings);
    assert.deepEqual(await crowded(16), []);
    const small = await page.locator('.ui-screen :is(button.ui-row, summary)').evaluateAll((nodes) => nodes.filter((node) => node.getBoundingClientRect().height < 44).length);
    assert.equal(small, 0);
    const answer = page.locator('.ui-help-answer').first();
    assert.equal(await answer.isVisible(), false);
    const mark = await page.locator('.ui-faq-item > summary').first().evaluate((node) => getComputedStyle(node, '::after').content);
    assert.notEqual(mark, 'none', 'the row shows that it opens');
    await page.locator('.ui-faq-item > summary').first().tap();
    assert.equal(await answer.isVisible(), true);
  });

  await check(`${name}: nothing to read touches the edge`, async () => {
    for (const [route, ready] of [['/learn', '.ui-lesson-number'], ['/learn?chapter=ch2', '.nt-text-pane .ui-learning-doc'], ['/learn?mode=glossary', '.nt-list-head'], ['/learn?term=register', '.ui-glossary-short']]) {
      await go(route, ready);
      assert.deepEqual(await crowded(width < 744 ? 16 : 10), [], route);
    }
  });

  await check(`${name}: a chapter says its name above the text`, async () => {
    await go('/learn?chapter=ch2', '.nt-text-pane .ui-learning-doc');
    const title = page.locator('.nt-text-title strong');
    assert.equal(await title.isVisible(), true);
    assert.equal(await title.innerText(), 'ビット・バイト・16進数');
  });

  await check(`${name}: a term explained line by line keeps its lines`, async () => {
    await go('/learn?term=register', '.ui-term-lines');
    const rows = await page.locator('.ui-term-lines > div').evaluateAll((nodes) => nodes.map((node) => [...node.children].map((part) => part.textContent)));
    assert.deepEqual(rows[1], ['x19〜x28', '関数をまたいでも保持される値']);
    assert.equal(rows.length, 6);
    const lefts = await page.locator('.ui-term-lines dd').evaluateAll((nodes) => new Set(nodes.map((node) => Math.round(node.getBoundingClientRect().left))).size);
    assert.equal(lefts, 1, 'the meanings stand under each other');
    // A line that is a sentence stays whole.
    await go('/learn?term=twoscomplement', '.ui-term-lines');
    assert.deepEqual(await page.locator('.ui-term-lines > div').evaluateAll((nodes) => nodes.map((node) => node.children.length)), [1, 1]);
  });
  await context.close();
}

await browser.close();
server.close();
if (failures) process.exit(1);
