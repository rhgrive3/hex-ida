/*
 * REG-SCROLL-ROWS: bringing in one row rewrote all thirty on the screen, wrote
 * the same attributes of the window once more for every row, and rules ending
 * in `:has(…) > *` then styled the whole page again: 21 ms for one frame of a
 * quick scroll. A row that stays must keep its element and its text.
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

const context = await browser.newContext({ viewport: { width: 1180, height: 820 }, locale: 'ja-JP', hasTouch: true, isMobile: true });
const page = await context.newPage();
page.setDefaultTimeout(8000);
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 30000 });
await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });
await page.evaluate(() => window.__app.openSample());
await page.waitForFunction(() => !!window.__app.store.get('fileInfo'), null, { timeout: 30000 });
await page.locator('.app.ui-screen-route').waitFor(); // opening a file ends on 調べる
await page.evaluate(() => window.__hexUi.router.navigate('/code'));
await page.locator('.app.ui-code-route #rows .row').first().waitFor();
await page.waitForFunction(() => window.__app.viewer.pool.every((el) => el.style.display === 'none' || (el._mn && el._mn !== '…')));

/** Scrolls to a row of the window and says what the listing did for it. */
const turn = (row) => page.evaluate(async (row) => {
  const { viewer } = window.__app, frame = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  const shown = () => viewer.pool.filter((el) => el.style.display !== 'none');
  const before = new Map(shown().map((el) => [el._row, el]));
  const written = new Set(), again = [];
  const watch = new MutationObserver((records) => {
    for (const { target, type, attributeName, oldValue } of records) {
      const el = target.nodeType === 1 ? target : target.parentElement;
      if (type === 'attributes') { if (target.getAttribute(attributeName) === oldValue) again.push(`${el.id || el.className} ${attributeName}`); }
      else if (el.closest('.row')) written.add(el.closest('.row'));
    }
  });
  watch.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: ['hidden', 'aria-hidden', 'data-at', 'data-current'] });
  viewer.vp.scrollTop = row * viewer.rowH;
  await frame(); await frame();
  watch.disconnect();
  const now = shown(), stay = now.filter((el) => before.has(el._row));
  const top = viewer.vp.getBoundingClientRect().top;
  return {
    rows: now.length, stay: stay.length, again,
    moved: stay.filter((el) => before.get(el._row) !== el).length,
    rewritten: stay.filter((el) => written.has(el)).length,
    // What is read and copied: the order in the document, on the screen and of the addresses.
    ordered: [...viewer.rowsEl.querySelectorAll('.row')].filter((el) => el.style.display !== 'none')
      .every((el, i) => el === now[i] && (!i || (el._row === now[i - 1]._row + 1 && el.getBoundingClientRect().top > now[i - 1].getBoundingClientRect().top))),
    right: now.every((el) => BigInt('0x' + el._a.textContent) === viewer.rowAddress(el._row) && Math.abs(el.getBoundingClientRect().top - top + viewer.vp.scrollTop - (el._row - viewer.baseRow) * viewer.rowH) < 1),
  };
}, row);

const start = await page.evaluate(() => Math.round(window.__app.viewer.vp.scrollTop / window.__app.viewer.rowH) + 12);
await turn(start);
await page.waitForTimeout(300); // what the first look at these lines still brings
for (const [name, by] of [['one row down', 1], ['three rows down', 4], ['two rows up', 2], ['back to the start', 0]]) {
  await check(`${name}: only the rows that come in are written`, async () => {
    const did = await turn(start + by);
    assert.ok(did.rows > 20 && did.stay > 15, `the case must keep most rows: ${JSON.stringify(did)}`);
    assert.deepEqual([did.moved, did.rewritten], [0, 0], `rows given another element, rows written again: ${JSON.stringify(did)}`);
    assert.ok(did.ordered && did.right, `order and content: ${JSON.stringify(did)}`);
    assert.deepEqual(did.again, [], 'attributes written with the value they had');
  });
}
await check('a jump past everything on the screen shows the right rows in order', async () => {
  const last = await page.evaluate(() => window.__app.viewer.windowRows);
  for (const row of [last, 0, Math.floor(last / 2)]) {
    const did = await turn(row);
    assert.ok(did.rows > 0 && did.ordered && did.right, `row ${row}: ${JSON.stringify(did)}`);
  }
});
await check('no rule makes the browser style the whole page for one changed row', async () => {
  const wide = await page.evaluate(() => {
    const out = [];
    const walk = (rules) => {
      for (const rule of rules) {
        if (rule.styleSheet) walk(rule.styleSheet.cssRules);
        if (rule.cssRules) walk(rule.cssRules);
        if (!rule.selectorText?.includes(':has(')) continue;
        // Leave out what stands in brackets, then read the last element of each selector.
        let depth = 0, flat = '';
        for (const c of rule.selectorText) { if (c === '(' || c === '[') depth++; if (!depth) flat += c; if (c === ')' || c === ']') { depth--; if (!depth && c === ']') flat += '[]'; } }
        for (const one of flat.split(',')) {
          const parts = one.trim().split(/\s*[\s>+~]\s*/), end = parts.at(-1);
          if (parts.slice(0, -1).some((part) => part.includes(':has')) && !/^[a-z]|[.#[]|:(?:is|where|has|:)/i.test(end)) out.push(rule.selectorText);
        }
      }
    };
    for (const sheet of document.styleSheets) walk(sheet.cssRules);
    return out;
  });
  assert.deepEqual(wide, []);
});

await check('REG-HEX-CELL-TEXT: recycled words update digits and ASCII in the original text nodes', async () => {
  await page.evaluate(() => {
    const { viewer } = window.__app;
    viewer.vp.style.maxHeight = '120px'; // The sample has only 16 visual lines of hex.
    viewer.setMode('hex');
    viewer.goToRow(0, 'top');
  });
  await page.waitForFunction(() => window.__app.viewer.pool.every((el) =>
    el.style.display === 'none' || el._s.childElementCount === 4));
  const result = await page.evaluate(async () => {
    const { viewer } = window.__app;
    const shown = () => viewer.pool.filter((el) => el.style.display !== 'none');
    const cells = (el) => [...el._h.children, ...el._s.children];
    const before = new Map(shown().map((el) => [el, cells(el).map((cell) => [cell.firstChild, cell.textContent])]));
    viewer.vp.scrollTop = 24 * viewer.rowH;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    let digits = 0, letters = 0, replaced = 0;
    for (const el of shown()) {
      const hex = viewer.rowData(el._row).bytes;
      const ascii = hex.split(' ').map((pair) => {
        const byte = parseInt(pair, 16);
        return byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.';
      }).join('');
      if (el._h.textContent !== hex || el._s.textContent !== ascii) throw new Error('stale word at ' + el._addr);
      if (!before.has(el)) continue;
      cells(el).forEach((cell, i) => {
        const [text, value] = before.get(el)[i];
        if (cell.textContent !== value) { if (i < 4) digits++; else letters++; }
        if (cell.firstChild !== text) replaced++;
      });
    }
    // A split " XX" must become "XX" when joined, with no trailing text.
    const word = shown()[0];
    word._h.children[1].firstChild.splitText(1);
    viewer.setHexJoined(true);
    await new Promise((done) => requestAnimationFrame(done));
    const joined = word._h.textContent === viewer.rowData(word._row).bytes.replaceAll(' ', '');
    return { digits, letters, replaced, joined };
  });
  assert.ok(result.digits > 0 && result.letters > 0, JSON.stringify(result));
  assert.equal(result.replaced, 0, JSON.stringify(result));
  assert.ok(result.joined, 'stale digits after joining a split byte');
});

await browser.close();
server.close();
if (failures) { console.error(`${failures} failed`); process.exit(1); }
