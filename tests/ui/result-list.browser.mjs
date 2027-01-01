/*
 * The result list of a question, on a phone and on a wide window.
 *
 * REG-RESULT-BACK: a tap on a row opened its pseudo-C and threw the list away.
 * Back showed the empty question screen. Expected: the same list, at the same
 * scroll position, however the reader leaves it (row, Assembly, Patch).
 * REG-FORM-ONLY: rows that only have the form of a change stand under one
 * closed heading, and the count says how many are there.
 */
import assert from 'node:assert/strict';
import { checkPreviewMount } from './support/check-preview-mount.mjs';
import { chromium } from 'playwright';
import { startStaticServer } from '../perf/bainary-ux-probe.mjs';

const browser = await chromium.launch();
const server = await startStaticServer();
const errors = [];

for (const [width, height] of [[390, 844], [1440, 900]]) {
  const phone = width < 700;
  const page = await browser.newPage({ viewport:{ width, height }, hasTouch:phone, isMobile:phone, locale:'ja-JP' });
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await page.waitForFunction(() => !!window.__hexUi);
  await checkPreviewMount(page);
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  await page.evaluate(async () => {
    const app = window.__app;
    await app.symbolsReady;
    await app.ensureFunctions(app.codeRegion());
    for (const x of document.querySelectorAll('#overlays .sheet .sheet-done')) x.click();
    const { investigationServiceFor } = await import('/js/analysis/investigation-service.js');
    const base = app.symbols.functionList(app.codeRegion(), 50)[0].addr;
    const at = i => base + BigInt(i * 4);
    const text = i => [{ code:'string-ref', points:20, detail:{ text:'coin ' + i } }, { code:'callee-name', points:5, detail:{ name:'addCoin' } }];
    const form = [{ code:'value-form', points:30, detail:{ adds:true } }, { code:'popular', points:2, detail:{ n:9 } }];
    investigationServiceFor(app).investigate = async () => ({
      completeness:{ complete:true, reasons:[] }, context:{},
      ranked:{ total:40, notes:[], matchedStrings:[], candidates:Array.from({ length:40 }, (_, i) => ({ addr:at(i), reasons:i % 2 ? form : text(i) })) },
      pin:{ kind:'function', verdict:'ambiguous', top:{ addr:at(0), reasons:text(0) } },
    });
    window.__hexUi.router.navigate('/investigate');
  });

  // Every purpose has its icon (the one of レベル・経験値 was missing).
  const bare = await page.locator('.ui-purpose-chip:not(:has(svg))').allInnerTexts();
  assert.deepEqual(bare, []);

  const box = page.locator('[data-screen="investigate"] .ui-command-input');
  await box.fill('所持金');
  await box.press('Enter');
  const sheet = page.locator('#overlays .sheet:not(.parked)');
  const body = sheet.locator('.sheet-body');
  await sheet.locator('.inv-candidate-count').waitFor();
  assert.match(await sheet.locator('.inv-candidate-count').innerText(), /20 件表示 \/ 一覧 40 件 · 残り 20 件は一覧の下に折りたたみ/);
  const folded = sheet.locator('details', { hasText:'手がかりが形だけの候補' });
  assert.equal(await folded.evaluate(d => d.open), false);
  assert.equal(await folded.locator('li.tappable').count(), 20);
  assert.equal(await folded.locator('li.grp').count(), 1, 'the shared sentence is written once');
  assert.equal(await sheet.locator('li.cand').filter({ hasText:'受け取った量だけ' }).visible().count(), 0);
  const row = sheet.locator('li.cand').nth(12);
  assert.match(await row.innerText(), /^#13 [\s\S]*手がかりあり "coin 24" を参照/);
  assert.ok((await row.boundingBox()).height >= (phone ? 44 : 40));
  const fits = await body.evaluate(b => b.scrollWidth <= b.clientWidth + 1);
  assert.ok(fits, 'no sideways scroll');

  const scrolled = async () => body.evaluate(b => b.scrollTop);
  const left = async go => {
    await row.scrollIntoViewIfNeeded();
    // The position at the tap: the driver may scroll the row again before it.
    await body.evaluate(b => document.addEventListener('click', () => { window.__left = b.scrollTop; }, { capture:true, once:true }));
    await go();
    const top = await page.evaluate(() => window.__left);
    await page.waitForFunction(() => !location.hash.includes('investigate'));
    assert.equal(await page.evaluate(() => document.querySelectorAll('#overlays .sheet .inv-candidate-count').length), 0);
    return top;
  };
  const returned = async top => {
    await page.goBack();
    await sheet.locator('.inv-candidate-count').waitFor();
    assert.match(await page.evaluate(() => location.hash), /investigate/);
    assert.equal(await sheet.count(), 1);
    assert.ok(Math.abs(await scrolled() - top) <= 1, `${await scrolled()} instead of ${top}`);
  };
  let top = await left(() => row.click());
  assert.ok(top > 100);
  await returned(top);
  // Forward and Back again: the list is not left over the function.
  await page.goForward();
  await page.waitForFunction(() => location.hash.includes('/function/'));
  assert.equal(await sheet.count(), 0);
  await returned(top);
  top = await left(() => sheet.locator('.inv-actions-row button', { hasText:'アセンブリ' }).evaluate(b => b.click()));
  await returned(top);
  top = await left(() => sheet.locator('.inv-actions-row button', { hasText:'呼び出し' }).evaluate(b => b.click()));
  assert.match(await page.evaluate(() => location.hash), /\/calls$/);
  await returned(top);
  // The patch editor belongs to the code behind it, and closes with it.
  top = await left(() => sheet.locator('.inv-actions-row button', { hasText:'書き換える' }).evaluate(b => b.click()));
  await page.locator('#overlays .sheet:not(.parked) .sheet-title', { hasText:'命令を書き換える' }).waitFor();
  await returned(top);
  // Closed on purpose, it stays closed.
  await sheet.locator('.sheet-done').click();
  await page.evaluate(() => window.__hexUi.router.navigate('/explorer'));
  await page.goBack();
  await page.waitForFunction(() => location.hash.includes('investigate'));
  assert.equal(await sheet.count(), 0);
  await page.close();
}

assert.deepEqual(errors, []);
await browser.close();
server.close();
console.log('result list: ok');
