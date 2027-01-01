/*
 * The overview of a function, in a real browser on the sample file.
 *
 * REG-OVERVIEW-PAGE: the overview of _apply_damage was a spinner until the
 * classification of the whole file ended, then five counts in a column beside
 * an empty page: neither what the function does, nor its stack, arguments or
 * text. It is one page now, which stands before the classification is ready.
 * REG-OVERVIEW-CALLER-SITE: _main+0x48 calls _apply_damage, and the overview
 * named no caller.
 * REG-FLOW-STALE: opening the flow while the index moves ended on "Snapshot
 * became stale during query".
 * REG-FUNCTION-FRAME: the drawing of the flow and of the calls was
 * `100dvh - 230px` high and put its legend and lists under the function map.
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
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 6).join(' ')}`); }
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type':MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ args:['--no-sandbox'] });

for (const [name, width, height, colorScheme] of [['iPad', 1180, 820, 'light'], ['iPad upright', 820, 1180, 'dark'], ['phone', 393, 852, 'light']]) {
  const context = await browser.newContext({ viewport:{ width, height }, locale:'ja-JP', hasTouch:true, isMobile:true, colorScheme });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout:2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => window.__app.store.get('programReady') === true);
  await page.evaluate(async () => { const a = window.__app; await a.symbolsReady; await a.ensureFunctions(a.codeRegion()); });
  const address = symbol => page.evaluate(symbol => { const a = window.__app; return a.symbols.functionList(a.codeRegion(), 100).find(f => f.name === symbol).addr.toString(); }, symbol);
  const damage = await address('_apply_damage');
  const facts = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.ui-overview-facts > div')].map(n => [n.querySelector('dt').textContent, n.querySelector('dd').textContent])));

  await check(`${name}: REG-OVERVIEW-PAGE: the page stands while the file is still being classified, and does not move when that ends`, async () => {
    await page.evaluate(() => {
      const app = window.__app;
      app.recognition = null;
      const real = app.ensureRecognition;
      app.ensureRecognition = async function held(...args) { await new Promise(resolve => { window.__release = resolve; }); app.ensureRecognition = real; return real.apply(this, args); };
    });
    await page.evaluate(a => window.__hexUi.router.navigate(`/function/${a}/overview`), damage);
    await page.waitForFunction(() => !!window.__release);
    await page.locator('.ui-overview-headline').waitFor();
    assert.equal(await page.locator('.ui-workspace-content .ui-spinner').count(), 0);
    assert.match(await page.locator('.ui-overview-origin').innerText(), /確認しています/);
    const before = await page.locator('.ui-overview-facts').boundingBox();
    const read = await facts();
    assert.deepEqual(read, { 'アドレス':'0x100000490', 'サイズ':'80 B', '命令':'20', 'ブロック':'3', '分岐':'1', 'ループ':'0', 'スタック':'32 B', '引数':'x0 x1' });
    await page.evaluate(() => window.__release());
    await page.locator('.ui-role-reasons').waitFor();
    assert.deepEqual(await page.locator('.ui-overview-facts').boundingBox(), before);
    assert.deepEqual(await facts(), read);
  });
  await check(`${name}: the page says what the function does as an inference, with its text and its caller`, async () => {
    assert.match(await page.locator('.ui-overview-headline-row').innerText(), /^推定\s+記録とエラー処理に関わる処理/);
    assert.match(await page.locator('.ui-related-strings').innerText(), /damage dealt to enemy/);
    const callers = page.locator('.ui-related').filter({ has:page.locator('h3', { hasText:'呼び出し元' }) });
    assert.match(await callers.innerText(), /_main\+0x48/);
    assert.match(await page.locator('.ui-related').filter({ has:page.locator('h3', { hasText:'呼び出し先' }) }).innerText(), /_puts/);
  });
  await check(`${name}: the page keeps to one left edge, fills its width, and its rows can be pressed`, async () => {
    const seen = await page.evaluate(() => {
      const root = document.querySelector('.ui-overview'), box = root.getBoundingClientRect(), pad = parseFloat(getComputedStyle(root).paddingLeft);
      const text = n => { const r = document.createRange(); r.selectNodeContents(n); return r.getBoundingClientRect().left; };
      return { left:box.left + pad, edges:[...root.querySelectorAll('.ui-inferred-state, .ui-overview-about > p, .ui-overview-facts > div:first-child > dt, .ui-overview-line > h3, .ui-related-strings .ui-list-row-title')].map(text),
        fills:root.querySelector('.ui-overview-relations').getBoundingClientRect().width / box.width,
        rows:[...root.querySelectorAll('button.ui-list-row')].map(n => n.getBoundingClientRect().height),
        cut:[...root.querySelectorAll('dd, dt')].filter(n => n.scrollWidth > n.clientWidth + 1).map(n => n.textContent), page:document.documentElement.scrollWidth - innerWidth };
    });
    for (const edge of seen.edges) assert.ok(Math.abs(edge - seen.left) <= 1.5, JSON.stringify(seen));
    assert.ok(seen.fills > .85 && seen.page <= 0, JSON.stringify(seen));
    assert.ok(seen.rows.length >= 3 && Math.min(...seen.rows) >= 44, JSON.stringify(seen.rows));
    assert.deepEqual(seen.cut, []);
  });
  await check(`${name}: REG-OVERVIEW-RELATIONS: use two columns only in a wide workspace`, async () => {
    const parts = await page.locator('.ui-overview-relations > .ui-related').evaluateAll(rows => rows.map(el => {
      const r = el.getBoundingClientRect(); return { left:r.left, right:r.right, top:r.top, bottom:r.bottom };
    }));
    assert.equal(parts.length, 3);
    if (width >= 1000) {
      assert.ok(parts[0].right <= parts[1].left && Math.abs(parts[0].top - parts[1].top) < 1);
      assert.equal(parts[1].left, parts[2].left);
    } else assert.ok(parts[0].bottom <= parts[1].top);
  });
  await check(`${name}: a caller known by its call opens there`, async () => {
    await page.locator('.ui-related button.ui-list-row').filter({ hasText:'_main+0x48' }).click();
    await page.waitForFunction(() => /\/code\/4294968616/.test(location.hash));
  });
  await check(`${name}: REG-FLOW-STALE: the flow is read again when the index overtook it`, async () => {
    await page.evaluate(() => {
      const queries = window.__app.analysisQueries, real = queries.cfg;
      window.__cfgReads = 0;
      queries.cfg = function moved(...args) {
        if (window.__cfgReads++ < 2) throw Object.assign(new Error('Snapshot became stale during query'), { name:'AnalysisSnapshotStaleError' });
        delete queries.cfg;
        return real.apply(queries, args);
      };
    });
    await page.evaluate(a => window.__hexUi.router.navigate(`/function/${a}/flow`), damage);
    await page.locator('.ui-graph-shell .g-node').first().waitFor();
    assert.equal(await page.evaluate(() => window.__cfgReads), 3);
  });
  if (width > 743) for (const tab of ['flow', 'calls']) await check(`${name}: REG-FUNCTION-FRAME: ${tab} fills the window above the function map`, async () => {
    await page.evaluate(([a, tab]) => window.__hexUi.router.navigate(`/function/${a}/${tab}`), [damage, tab]);
    await page.locator('.ui-graph-shell .g-node').first().waitFor();
    const seen = await page.evaluate(() => {
      const box = q => document.querySelector(q).getBoundingClientRect();
      const host = box('.ui-route-host');
      return { host:host.bottom, shell:box('.ui-graph-shell').bottom, map:document.querySelector('.ui-file-map')?.getClientRects().length ? box('.ui-file-map').top : innerHeight, legend:box('.graph-legend').bottom, tools:box('.graph-tools').bottom, graph:box('.graphwrap'), overflow:document.documentElement.scrollHeight - innerHeight };
    });
    if (tab === 'calls') {
      // REG-CALLS-ADDRESS (#10302): on touch the title tooltip cannot
      // substitute for a readable address next to a long symbol.
      const addressFits = await page.locator('.ui-call-summary .ui-list .ui-list-row-main').first().evaluate(main => {
        const label = main.querySelector('.ui-list-row-title');
        const sub = main.querySelector('.ui-list-row-subtitle');
        const saved = label.textContent;
        try {
          label.textContent = 'LongSymbolName'.repeat(10);
          return /^0x[0-9a-f]+$/i.test(sub.textContent) && label.clientWidth > 0 &&
            sub.clientWidth > 0 && sub.clientWidth >= sub.scrollWidth - 1 && main.scrollWidth <= main.clientWidth + 1;
        } finally { label.textContent = saved; }
      });
      assert.ok(addressFits);
      // REG-CALLS-NAMES: an inferred remark must not crowd out the address.
      const fits = await page.locator('.ui-call-summary .ui-list-row-main').first().evaluate(main => {
        const label = main.querySelector('.ui-list-row-title');
        const sub = main.querySelector('.ui-list-row-subtitle') || main.appendChild(document.createElement('span'));
        sub.className = 'ui-list-row-subtitle';
        main.closest('.ui-list-row').classList.remove('has-call-address');
        label.textContent = 'sub_1000BA330';
        sub.textContent = '推定 relatedToLongFunctionNameThatNeedsEllipsis';
        return label.clientWidth >= label.scrollWidth - 1 && main.scrollWidth <= main.clientWidth + 1;
      });
      assert.ok(fits);
    }
    assert.ok(seen.shell <= seen.map + 1 && seen.shell >= seen.map - 2, JSON.stringify(seen));
    assert.ok(seen.legend <= seen.shell + 1 && seen.tools <= seen.legend && seen.graph.height > 300 && seen.overflow <= 0, JSON.stringify(seen));
  });
  await check(`${name}: a function that uses and calls nothing says so in words`, async () => {
    const add = await address('_square');
    await page.evaluate(a => window.__hexUi.router.navigate(`/function/${a}/overview`), add);
    await page.locator('.ui-overview').getByText(/ほかの関数は呼び出していません|見つかっていません/).first().waitFor();
    assert.equal(await page.locator('.ui-related-strings').count(), 0);
    assert.deepEqual(errors, []);
  });
  await context.close();
}
await browser.close();
server.close();
if (failures) { console.error(`${failures} overview check(s) failed`); process.exit(1); }
