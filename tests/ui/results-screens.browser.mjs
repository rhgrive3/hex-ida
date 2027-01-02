/*
 * Investigate, Results and one result, as they stand on an iPad and a phone.
 *
 * REG-INVESTIGATE-START   one question leads, every scan says what it gives
 * REG-RESULTS-SAME-REASON the rows to read first do not repeat one sentence
 * REG-RESULTS-OVERFLOW    a failed run is one short line inside the window
 * REG-RESULT-ORDER        conclusion, code, actions, reasons
 * REG-GOAL-STATE          the answer to a question comes before scan bookkeeping
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json', '.wasm':'application/wasm' };
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${error.message}`); }
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type':MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ args:['--no-sandbox'] });
const go = (page, route) => page.evaluate(r => window.__hexUi.router.navigate(r), route);
const box = locator => locator.evaluate(node => { const r = node.getBoundingClientRect(); return { left:r.left, top:r.top, right:r.right, bottom:r.bottom }; });
const sideways = page => page.evaluate(() => document.documentElement.scrollWidth - innerWidth);

for (const [at, width, height] of [['ipad', 1180, 820], ['phone', 393, 852]]) {
  const context = await browser.newContext({ viewport:{ width, height }, locale:'ja-JP', hasTouch:true, isMobile:true });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout:2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  await page.evaluate(async () => { const app = window.__app; await app.symbolsReady; await app.ensureFunctions(app.codeRegion()); });

  await check(`${at}: REG-INVESTIGATE-START: the question leads and every scan says what it gives`, async () => {
    await go(page, '/investigate');
    const input = page.locator('.ui-goal-form input');
    await input.waitFor();
    assert.equal(await page.locator('.rs-ask').innerText(), '何を調べますか？');
    const question = await box(input);
    for (const later of ['.ui-investigate-all', '.ui-purpose-section', '.ui-mission']) {
      assert.ok((await box(page.locator(later).first())).top >= question.bottom, later);
    }
    // A phone shows the button once there is something to ask.
    await input.fill('HP');
    assert.equal(await page.locator('.ui-screen[data-screen="investigate"] .ui-primary-action:visible').count(), 1, 'one primary action');
    await input.fill('');
    const gives = await page.locator('.rs-scan-gives').allInnerTexts();
    assert.equal(gives.length, await page.locator('.ui-investigate-all').count());
    assert.ok(gives.every(text => text.length > 5));
    assert.equal(await page.locator('.ui-purpose-section').count(), 3);
    assert.equal(await page.locator('.ui-purpose-section .ui-purpose-chip').count(), 13);
    assert.ok(await sideways(page) <= 0);
  });

  await check(`${at}: REG-RESULTS-SAME-REASON: rows with the same reason still say what differs`, async () => {
    await page.evaluate(() => {
      const app = window.__app;
      const rows = app.symbols.functionList(app.codeRegion(), 50).slice(0, 4)
        .map(fn => ({ va:fn.addr, name:fn.name, goal:'app_logic', reason:'本体の関数' }));
      const state = app.getAutoAnalysisState();
      app.getAutoAnalysisState = () => ({ ...state, staged:{ ...state.staged, status:'done', goalCandidatesSummary:rows } });
    });
    await go(page, '/results');
    const lines = page.locator('.rs-starters .ui-list-row-subtitle');
    await lines.first().waitFor();
    const texts = await lines.allInnerTexts();
    assert.equal(texts.length, 4);
    assert.equal(new Set(texts).size, 4, texts.join(' | '));
  });

  await check(`${at}: REG-RESULTS-OVERFLOW: a run that failed is one line in the window, its cause one tap away`, async () => {
    await page.evaluate(() => {
      const app = window.__app, state = app.getAutoAnalysisState();
      app.getAutoAnalysisState = () => ({ ...state, staged:{ ...state.staged, overviewRunning:false, overviewFailed:true, overviewFailure:'ANALYSIS_SNAPSHOT_STALE' } });
    });
    await go(page, '/results?again');
    const line = page.locator('.rs-run-state');
    await line.waitFor();
    assert.match(await line.innerText(), /^前回の全体解析は完了していません\s*$/);
    const at = await box(line);
    assert.ok(at.left >= 0 && at.right <= width, JSON.stringify(at));
    assert.ok(await sideways(page) <= 0);
    await line.getByRole('button', { name:'理由' }).click();
    await line.getByText('途中で解析データが更新されました。').waitFor();
    await page.keyboard.press('Escape');
  });

  await check(`${at}: REG-RESULT-ORDER: conclusion, code, actions, then reasons`, async () => {
    await page.evaluate(() => { delete window.__app.getAutoAnalysisState; });
    await page.locator('[data-screen="results"] .ui-primary-action').first().click();
    await page.waitForFunction(() => window.__app.autoReport?.report);
    await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout:1500 }).catch(() => { /* a full run closes its sheet */ });
    await go(page, '/results?done');
    await page.locator('.ui-findings button.ui-list-row').first().click();
    const detail = page.locator('.rs-detail');
    await detail.locator('.ui-finding-insn.is-target').waitFor();
    const tops = [];
    for (const part of ['.rs-conclusion', '.rs-code', '.rs-actions', '.rs-why']) tops.push((await box(detail.locator(part).first())).top);
    assert.deepEqual(tops, [...tops].sort((a, b) => a - b));
    assert.equal(await detail.locator('.ui-finding-insn.is-target').count(), 1);
    const singleLine = await detail.locator('.ui-finding-insn.is-target').evaluate(row => {
      const cell = row.lastElementChild, before = row.offsetHeight;
      const fixture = document.createTextNode(' long_operand'.repeat(30));
      cell.append(fixture);
      const scroller = row.closest('.ui-finding-excerpt');
      const copy = row.cloneNode(true);
      const [address, mnemonic, ops] = copy.children;
      address.textContent = '0xfffffffffffffff0';
      mnemonic.textContent = 'ldaddal';
      row.after(copy);
      const bounds = node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect();
      };
      const ok = row.offsetHeight === before && scroller.scrollWidth > scroller.clientWidth &&
        getComputedStyle(scroller).overflowX === 'auto' && bounds(address).right < bounds(mnemonic).left &&
        bounds(mnemonic).right < ops.getBoundingClientRect().left &&
        ops.getBoundingClientRect().left === cell.getBoundingClientRect().left;
      copy.remove();
      fixture.remove();
      return ok;
    });
    assert.ok(singleLine, 'REG-ONE-INSN: a long operand scrolls inside the code excerpt');
    // The conclusion and the button that opens the code need no scrolling.
    assert.ok((await box(detail.locator('.rs-actions .ui-primary-action'))).bottom <= height);
    // The wall is gone: at most six reasons at once, the specialist part folded.
    assert.ok(await detail.locator('.rs-reason:visible').count() <= 6);
    assert.equal(await detail.locator('.rs-tech').evaluate(node => node.open), false);
    const marked = await detail.locator('.ui-finding-insn.is-target .asm-addr').innerText();
    await detail.locator('.rs-code').click();
    await page.waitForFunction(site => location.hash.includes(`/code/${BigInt(site)}`), marked);
    assert.ok(await sideways(page) <= 0);
  });

  await check(`${at}: REG-LEAD-TITLE: structural leads keep their uncertainty when selected`, async () => {
    await page.evaluate(() => {
      const app = window.__app;
      const structuralLeads = app.symbols.functionList(app.codeRegion(), 50).slice(0, 4)
        .map(fn => ({ addr:fn.addr, structuralOnly:true, reasons:[{ code:'threshold-coefficient' }] }));
      app.autoReport = { ...app.autoReport, report:{ ...app.autoReport.report, goals:[], pinned:[], confirmed:[], strings:[], structuralLeads } };
    });
    await go(page, '/results?structure');
    const leads = page.locator('.ui-finding-row .ui-list-row').filter({ hasText:'構造候補' });
    await leads.first().waitFor();
    assert.equal(new Set(await leads.locator('.ui-list-row-title').allInnerTexts()).size, 4);
    assert.deepEqual(await leads.locator('.ui-list-row-subtitle').allInnerTexts(), Array(4).fill('構造候補'));
    if (width >= 1000) {
      await leads.nth(1).click();
      const badge = page.locator('.ui-finding-row .is-chosen .evidence-badge');
      assert.equal(await badge.innerText(), '不明');
      const ring = await badge.evaluate(el => {
        const style = getComputedStyle(el, '::before');
        return [style.backgroundColor, style.boxShadow];
      });
      assert.equal(ring[0], 'rgba(0, 0, 0, 0)');
      assert.notEqual(ring[1], 'none');
    }
  });

  await check(`${at}: REG-GOAL-STATE: the answer to a question comes before what the scan could not read`, async () => {
    await go(page, '/investigate?again');
    await page.locator('.ui-purpose-chip[data-goal-preset="hp"]').click();
    const sheet = page.locator('#overlays .sheet:not(.parked)');
    const answer = sheet.locator('.answer-summary');
    await answer.locator('.ui-finding-insn.is-target').waitFor();
    assert.match(await answer.locator('.hint').first().innerText(), /^確認済み：「HP・体力」は BattleManager\.hp に入っています。/);
    const state = sheet.locator('.rs-scan-state');
    if (await state.count()) {
      assert.ok((await box(state.first())).top >= (await box(answer)).bottom);
      assert.ok(!/バイト/.test(await state.first().innerText()), 'bookkeeping is folded');
      await state.first().locator('summary').click();
      assert.match(await state.first().innerText(), /バイト|C\+\+/);
    }
    // The site was recorded with the field; the button opens that instruction.
    await answer.getByRole('button', { name:'コードを開く' }).click();
    await page.waitForFunction(() => location.hash.includes('/function/') || location.hash.includes('/code/'));
    assert.equal(await sheet.count(), 0);
  });
  await context.close();
}
await browser.close();
server.close();
if (failures) { console.error(`${failures} result screen check(s) failed`); process.exit(1); }
