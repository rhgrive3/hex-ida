/*
 * REG-INFERRED-NAMES, in a real browser on the sample file. The names arrive
 * after the screens are drawn, as they do from the automatic analysis.
 *
 * REG-INFERRED-HEAD: the function screens had three forms of the name, a
 * paragraph over the pseudo-C (.ui-inferred-note), a row and a disclosure in
 * the overview (.ui-inferred-fact, .ui-inferred-grounds), and nothing in the
 * other views. It is one label in the head on every view, whose ⓘ holds the
 * grounds. What each check protects is unchanged: named as inferred, with its
 * reason, never the title, once, and not under the code.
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
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 14).join(' ')}`); }
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type':MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ args:['--no-sandbox'] });

async function open(width, height) {
  const context = await browser.newContext({ viewport:{ width, height }, locale:'ja-JP', hasTouch:width < 900 });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  const done = page.locator('#overlays .sheet:not(.parked) .sheet-done');
  await done.last().click({ timeout:2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  await page.evaluate(async () => { const a = window.__app; await a.symbolsReady; await a.ensureFunctions(a.codeRegion()); });
  return { page, close:() => context.close() };
}
const go = (page, route) => page.evaluate(r => window.__hexUi.router.navigate(r), route);
const NAME = 'getCoinField_Abstruct_Inventory_v11';
/** Give the first function without a symbol an inferred name, as the engine would. */
const infer = (page, { unnamed = false } = {}) => page.evaluate(({ name, unnamed }) => {
  const app = window.__app, list = app.symbols.functionList(app.codeRegion(), 500);
  const isUnnamed = fn => !fn.name || /^sub_/i.test(fn.name);
  const target = unnamed
    ? (list.find(isUnnamed) ?? list[0])
    : list.find(fn => !isUnnamed(fn));
  if (!target) throw new Error(unnamed ? 'no function available' : 'no declared symbol available');
  const addrBig = BigInt(target.addr);
  if (unnamed && !isUnnamed(target) && app.symbols?.names && app.symbols?.addrs && typeof app.symbols.addrs.indexOf === 'function') {
    const idx = app.symbols.addrs.indexOf(addrBig);
    if (idx >= 0) app.symbols.names[idx] = `sub_${addrBig.toString(16)}`;
    // Also clear any cached name lookup if present.
    if (app.store?.get && app.store?.set) {
      app.store.set({ symbolsGen: (Number(app.store.get('symbolsGen')) || 0) + 1 });
    }
  }
  const card = { naming:{ nameEn:name, labelJa:'コインの処理', confidence:'medium', reasons:['所属クラス: Coin::Abstruct'] } };
  app.v6Workbench.ingestWasmAnalysis({ semanticNames:{ byFunction:new Map([[addrBig, card]]) } });
  document.dispatchEvent(new CustomEvent('hex:wasm-analysis-updated'));
  return { addr:addrBig.toString(), hex:'0x' + addrBig.toString(16).toUpperCase(), symbol:app.symbols.nameAt(addrBig) };
}, { name:NAME, unnamed });
const inside = locator => locator.evaluate(node => node.scrollWidth <= node.clientWidth + 1);

for (const [width, height] of [[1440, 900], [320, 720]]) {
  const { page, close } = await open(width, height);
  // Negative control (PR #10259): a declared file symbol must not be
  // shadowed by an inferred label in Overview or Pseudo-C.
  const namedTarget = await infer(page, { unnamed: false });
  await check(`${width}: overview and pseudo-C defer to a declared file symbol`, async () => {
    assert.ok(namedTarget.symbol && !/^sub_/i.test(namedTarget.symbol), `expected declared symbol, got ${namedTarget.symbol}`);
    await go(page, `/function/${namedTarget.addr}/overview`);
    await page.locator('.ui-workspace-content').waitFor();
    await page.waitForTimeout(200);
    assert.equal(await page.locator('.ui-inferred-label').count(), 0);
    await go(page, `/function/${namedTarget.addr}/pseudocode`);
    await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
    assert.equal(await page.locator('.ui-inferred-label').count(), 0);
  });
  // Positive control: unnamed function (sub_<hex>) displays inferred name in all views.
  const target = await infer(page, { unnamed: true });
  assert.match(target.symbol, /^sub_/i, `expected unnamed symbol, got ${target.symbol}`);
  await check(`${width}: the function list finds the name and keeps symbol and address`, async () => {
    await go(page, '/explorer/functions?q=getCoinField');
    const row = page.locator('.ui-index-function.has-inferred');
    await row.waitFor();
    assert.equal(await row.count(), 1);
    // The fallback font is wider than the code font, which may still be loading.
    await page.evaluate(() => document.fonts.ready);
    const text = await row.innerText();
    assert.match(text, new RegExp('推定 ' + NAME));
    assert.match(text, new RegExp(target.hex, 'i'));
    assert.ok((await row.locator('.ui-fn-symbol').innerText()).length > 0);
    assert.ok(await inside(row.locator('.ui-inferred-name')), 'the inferred name is not cut off');
    const symBox = await row.locator('.ui-fn-symbol').boundingBox();
    const subBox = await row.locator('.ui-list-row-subtitle').boundingBox();
    assert.ok(symBox && subBox && symBox.x + symBox.width <= subBox.x + 1, 'symbol and subtitle do not overlap');
    // Also verify a long bookmark/comment preview in the subtitle never pushes onto the symbol.
    const longBox = await row.evaluate(node => {
      const sub = node.querySelector('.ui-list-row-subtitle');
      const sym = node.querySelector('.ui-fn-symbol');
      const inf = node.querySelector('.ui-inferred-name');
      const prev = sub.textContent;
      sub.textContent = prev + ' · very long bookmark note that exceeds mobile width';
      const sr = sym.getBoundingClientRect();
      const ur = sub.getBoundingClientRect();
      const infFits = inf.scrollWidth <= inf.clientWidth + 1;
      const subClipped = sub.scrollWidth > sub.clientWidth;
      sub.textContent = prev;
      return { symRight: sr.right, subLeft: ur.left, infFits, subClipped };
    });
    assert.ok(longBox.symRight <= longBox.subLeft + 1, `long subtitle overlaps symbol (${longBox.symRight} > ${longBox.subLeft})`);
    assert.ok(longBox.infFits, 'inferred name still fits with long subtitle');
    if (width <= 320) assert.ok(longBox.subClipped, 'long subtitle ellipsizes within its column at 320px');
    // The two lines of a phone row must not run into the address or each other.
    const apart = await row.evaluate(node => { const box = s => node.querySelector(s).getBoundingClientRect();
      const name = box('.ui-inferred-name'), symbol = box('.ui-fn-symbol'), at = box('.ui-list-row-subtitle'), all = node.getBoundingClientRect();
      return { below:name.top >= symbol.bottom - 2 || name.left >= symbol.right, clear:at.left >= symbol.right - 1, fits:name.bottom <= all.bottom + 1 }; });
    assert.deepEqual(apart, { below:true, clear:true, fits:true });
  });
  const label = page.locator('.ui-inferred-label');
  await check(`${width}: the overview shows the name as inferred, with the reason`, async () => {
    await go(page, `/function/${target.addr}/overview`);
    await label.getByText(NAME).first().waitFor();
    assert.match(await label.locator('.ui-note-button').innerText(), new RegExp(`^推定\\s+${NAME}$`));
    await label.locator('.ui-note-button').click();
    assert.match(await label.locator('.ui-inferred-grounds').innerText(), /確からしさ 中\n+所属クラス: Coin::Abstruct/);
    assert.equal(await label.locator('.ui-inferred-whole').innerText(), NAME);
    assert.doesNotMatch(await page.locator('.ui-screen-title').first().textContent(), /getCoinField/, 'the title stays the symbol');
    // A second analysis neither adds a label nor closes the note being read.
    await infer(page, { unnamed: true });
    assert.equal(await label.count(), 1);
    assert.ok(await label.locator('.ui-inferred-grounds').isVisible());
    await page.keyboard.press('Escape');
  });
  for (const tab of ['pseudocode', 'flow', 'calls', 'evidence', 'runtime']) await check(`${width}: ${tab} has the same label in the head, above the content`, async () => {
    await go(page, `/function/${target.addr}/${tab}`);
    if (tab === 'pseudocode') await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
    await label.waitFor();
    assert.equal(await label.count(), 1);
    const at = await page.evaluate(() => {
      const box = s => document.querySelector(s).getBoundingClientRect();
      const name = box('.ui-inferred-label'), content = box('.ui-workspace-content'), tabs = box('.ui-workspace-head .ui-tab-rail');
      return { above:name.bottom <= content.top + 1, apart:name.top >= tabs.bottom - 1 || name.left >= tabs.right - 1, inside:name.left >= 0 && name.right <= innerWidth,
        page:document.documentElement.scrollWidth <= innerWidth };
    });
    assert.deepEqual(at, { above:true, apart:true, inside:true, page:true });
    if (width < 744) {
      // REG-PHONE-INFERRED-LINE: a compact header still opens the full name on every tab.
      await page.waitForFunction(name => document.querySelector('.nt-title-sub')?.textContent.includes('推定 ' + name), NAME);
      const info = label.locator('.ui-note-button');
      const size = await info.boundingBox();
      assert.ok(size.width >= 44 && size.height >= 44);
      assert.ok((await page.locator('.ui-workspace-head').boundingBox()).height <= 52);
      await info.click();
      assert.equal(await label.locator('.ui-inferred-whole').innerText(), NAME);
      assert.match(await label.locator('.ui-inferred-grounds').innerText(), /Coin::Abstruct/);
      await page.keyboard.press('Escape');
    }
  });
  await check(`${width}: 「この名前を使う」 opens the editor with the name, and saves it only when asked`, async () => {
    await label.locator('.ui-note-button').click();
    await label.locator('.ui-inferred-use').click();
    const field = page.locator('#overlays .sheet:not(.parked) input').first();
    await field.waitFor();
    assert.equal(await field.inputValue(), NAME);
    assert.equal(await page.evaluate(a => window.__app.notes.nameOf(BigInt(a)) || '', target.addr), '', 'nothing is saved yet');
    await page.locator('#overlays .sheet:not(.parked)').getByRole('button', { name:'決定' }).click();
    await label.waitFor({ state:'detached' });
    assert.equal(await page.locator('.ui-screen-title').first().textContent(), NAME);
    await page.evaluate(a => { const app = window.__app, at = BigInt(a); app.notes.setName(at, ''); app.symbols.rename(at, ''); document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail:{ addr:at } })); }, target.addr);
  });
  if (width > 900) await check(`${width}: the list beside the code finds it on two lines`, async () => {
    await page.locator('.ui-function-filter').fill('getCoinField');
    const row = page.locator('.show-inferred-names .ui-function-list-row.has-inferred');
    await row.waitFor();
    assert.ok(await row.locator('.ui-inferred-name').evaluate(node => node.getBoundingClientRect().top >= node.previousElementSibling.getBoundingClientRect().bottom - 1));
    assert.match(await row.getAttribute('title'), new RegExp(NAME));
  });
  if (width > 900) await check('REG-SIDEBAR-PREFIX: PC retains the actual sub_ symbol beside the suggestion', async () => {
    // Clear the preceding search to measure the normal, single-line list.
    await page.locator('.ui-function-filter').fill('');
    const row = page.locator('.ui-function-list-body:not(.show-inferred-names) .ui-function-list-row.has-inferred').first();
    await row.waitFor();
    assert.ok((await row.innerText()).startsWith('sub_'));
    assert.match(await row.getAttribute('title'), new RegExp(NAME));
    const bounds = await row.evaluate(el => {
      const symbol = el.querySelector('.ui-fn-symbol'), guess = el.querySelector('.ui-inferred-name');
      return [symbol.scrollWidth <= symbol.clientWidth + 1, guess.clientWidth];
    });
    assert.equal(bounds[0], true);
    assert.ok(bounds[1] >= 100, JSON.stringify(bounds));
  });
  await close();
}
await browser.close();
server.close();
if (failures) { console.error(`${failures} inferred name check(s) failed`); process.exit(1); }
