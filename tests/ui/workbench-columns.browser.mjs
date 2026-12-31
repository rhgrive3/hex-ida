/*
 * REG-FINDING-TO-CODE and REG-WORKBENCH-COLUMNS, in a real browser.
 *
 * - A finding opens the instruction it is about, from the list and from its page.
 * - Where the window is wide enough, the functions, the pseudo-C and its
 *   instructions stand side by side and select each other's lines.
 * - A phone, a tablet and a window narrowed by the assistant keep the old
 *   single column, and do not even build the side columns they cannot show.
 * - One row of frame above the workbench, and nothing floating over it.
 */
import assert from 'node:assert/strict';
import { openSourceList, openTitleMenu, openFunctionMenu, titleItem } from './phone-shell.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm' };
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 2).join(' ')}`); }
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const { chromium } = await import('playwright');
const browser = await chromium.launch({ args: ['--no-sandbox'] });

async function open(width, height, options = {}) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: width < 900, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await load(page);
  return { context, page, errors, close: () => context.close() };
}
async function load(page) {
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  const done = page.locator('#overlays .sheet:not(.parked) .sheet-done');
  await done.last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });
  await done.first().waitFor({ state: 'detached', timeout: 4000 }).catch(() => { /* already gone */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  await page.evaluate(async () => { const a = window.__app; await a.symbolsReady; await a.ensureFunctions(a.codeRegion()); });
}
const go = (page, route) => page.evaluate((r) => window.__hexUi.router.navigate(r), route);
const address = (page, name) => page.evaluate((n) => { const a = window.__app; return a.symbols.functionList(a.codeRegion(), 50).find((f) => f.name === n).addr.toString(); }, name);
const line = (page, pattern) => page.locator('.ui-pseudocode-line:not(.prelude)').filter({ hasText: pattern }).first();
// The store at 0x1000004AC. The engine names the new HP once and stores that
// name (`int v2 = a1[8] - a2 * a1[9]; a1[8] = v2;`), as the machine code does.
// `a1[8] = 0`, the other store to the field, must not match.
const store = /\ba1\[8\]\s*=\s*v2;/
const selectedInstructions = (page) => page.locator('.ui-asm-row.selected').evaluateAll((rows) => rows.map((row) => BigInt(row.dataset.address).toString(16)));
async function pseudocode(page, name) {
  await go(page, `/function/${await address(page, name)}/pseudocode`);
  // A phone names the function in the toolbar; the heading of the screen is for screen readers.
  await page.locator('.ui-screen-title').filter({ hasText: name }).waitFor({ state: 'attached' });
  await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
}

// The sample now prints a temporary and a separate store. Verify the
// calculation and the store, then the exact selected instruction, in both views.
const calculation = /v2\s*=\s*a1\[8\]\s*-\s*a2\s*\*\s*a1\[9\];/;
async function findings() {
  for (const [name, width, height] of [['phone', 393, 852], ['desktop', 1440, 900]]) {
    const { page, errors, close } = await open(width, height);
    const run = async () => {
      await go(page, '/results');
      await page.locator('[data-screen="results"] .ui-primary-action').click();
      const sheet = page.locator('#overlays .sheet:not(.parked)');
      // REG-AUTO-TIMEOUT: a timed-out scan keeps its sheet open even
      // with findings. Only a completed scan satisfies the assertions.
      const first = page.locator('[data-screen="results"] .ui-findings button.ui-list-row').first();
      const partial = sheet.filter({ hasText: '解析結果は一部のみです' });
      await first.or(partial).first().waitFor();
      if (await partial.isVisible()) {
        assert.equal(await page.evaluate(() => window.__app.autoReport.report.truncated), true);
        await sheet.locator('.sheet-done').click();
        await page.locator('[data-screen="results"]').getByRole('button', { name:'再解析', exact:true }).waitFor();
      } else {
        // REG-FINDING-TO-CODE: the result route owns the completed scan.
        assert.equal(await sheet.count(), 0, 'no second report on top of the findings');
        assert.equal(await page.locator('.ui-findings .ui-list-row-title').count(), 3);
      }
      // The class field can be named before its methods have been read.
      for (let again = 0; again < 4 && !await verified(); again++) {
        await page.evaluate(() => window.__app.openOverview());
        await sheet.filter({ hasText: /このアプリを解析しました|解析結果は一部のみです/ }).waitFor();
        await sheet.locator('.sheet-done').click();
      }
      assert.ok(await verified(), 'the analysis read the code of the HP field');
      await go(page, '/results?again');
      await first.waitFor();
      assert.equal(await sheet.count(), 0);
      assert.equal(await page.locator('.ui-findings .ui-list-row-title').count(), 3);
    };
    const verified = () => page.evaluate(() => !window.__app.autoReport.report.truncated &&
      window.__app.autoReport.report.pinned.some((p) => p.goal?.id === 'hp' && p.top?.sites?.length > 0));
    const atUpdate = async () => {
      await page.waitForURL(/\/function\/\d+\/pseudocode\?addr=4294968492/);
      await line(page, calculation).waitFor();
      await page.locator('.ui-pseudocode-line.selected').filter({ hasText: store }).waitFor();
      if (width < 900) {
        // On a phone the row below the code names the instructions of the line.
        const targets = page.locator('.nt-ins-links');
        await targets.waitFor();
        const [pane, code, box] = await Promise.all(['.nt-inspector', '.ui-route-host', '.nt-ins-links'].map((n) => page.locator(n).boundingBox()));
        assert.ok(code.y + code.height <= pane.y + 1 && box.y >= pane.y && box.y + box.height <= height, JSON.stringify([code, pane, box]));
      }
    };
    await check(`${name}: REG-FINDING-TO-CODE: a field result opens the instruction that changes it`, async () => {
      await run();
      // A wide window lists the results beside the chosen one, whose page holds the button.
      const button = width < 900 ? page.getByRole('button', { name: 'HP・体力のコードを開く' })
        : page.locator('.nt-detail').getByRole('button', { name: 'コードを開く', exact: true });
      const box = await button.boundingBox();
      if (width < 900) assert.ok(box.width >= 43.5 && box.height >= 43.5, `touch target ${JSON.stringify(box)}`);
      await button.click();
      await atUpdate();
    });
    await check(`${name}: REG-FINDING-TO-CODE: its page opens the same place, above the reasons`, async () => {
      await go(page, '/results');
      await page.locator('[data-screen="results"] button.ui-list-row').filter({ hasText: 'HP・体力' }).click();
      // Beside the list in a wide window, a page of its own on a phone.
      const detail = page.locator(width < 900 ? '[data-screen="finding"]' : '.nt-detail');
      const button = detail.getByRole('button', { name: 'コードを開く', exact: true });
      await button.waitFor();
      assert.ok((await button.boundingBox()).y < (await detail.locator('.ui-reason-list, .nt-detail-reasons').first().boundingBox()).y);
      await button.click();
      await atUpdate();
    });
    if (width >= 900) await check('REG-FINDING-HISTORY: Back restores the chosen finding even when two lead to the same instruction', async () => {
      await go(page, '/results');
      const rows = page.locator('.ui-findings button.ui-list-row');
      const detail = page.locator('.nt-detail');
      const damage = rows.filter({ hasText: 'ダメージ計算' });
      await damage.click();
      assert.equal(await detail.locator('.nt-detail-title').innerText(), 'ダメージ計算');
      await detail.getByRole('button', { name: 'コードを開く', exact: true }).click();
      await page.waitForURL(/\/function\/\d+\/pseudocode\?addr=4294968492/);
      const code = page.url();
      await page.goBack();
      await damage.waitFor();
      assert.equal(await detail.locator('.nt-detail-title').innerText(), 'ダメージ計算');
      assert.equal(await damage.getAttribute('aria-pressed'), 'true');
      assert.equal(await rows.first().getAttribute('aria-pressed'), 'false');

      // A different file can reuse the same claim ID. Old history must
      // fall back to the first live finding when the snapshot differs.
      await page.evaluate(() => {
        const state = history.state;
        state.viewState.selectedFinding.snapshotId = 'other-file';
        history.replaceState(state, '');
      });
      await page.goForward();
      await page.waitForURL(code);
      await page.goBack();
      await damage.waitFor();
      assert.equal(await detail.locator('.nt-detail-title').innerText(), 'HP・体力');
      assert.equal(await rows.first().getAttribute('aria-pressed'), 'true');
      await page.goForward();
      await page.waitForURL(code);
    });
    await check(`${name}: REG-RESULT-SECTIONS: folded leads are named on the first screen and open from there`, async () => {
      await go(page, '/results?sections');
      const results = page.locator('[data-screen="results"]');
      // Three findings leave room for the headings of the folded parts, so the
      // heading itself is the way there. Its label used to say "(参照元不明)"
      // after 参照元が未確認 and broke into two lines beside its count.
      const section = results.locator('details.auto-secondary');
      const jump = section.locator('summary').filter({ hasText: '参照元が未確認の手がかり 1' });
      await jump.waitFor();
      const box = await jump.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= height, JSON.stringify(box));
      assert.equal(await results.locator('.ui-result-jump').count(), 0);
      assert.equal(await section.evaluate((el) => el.open), false);
      await jump.click();
      const row = section.locator('button.ui-list-row');
      await row.waitFor();
      assert.equal(await row.count(), 1);
      const at = await row.boundingBox();
      assert.ok(at.y >= 0 && at.y + at.height <= height, JSON.stringify(at));
      // Enough findings to push those headings out of the window: name them above.
      await page.evaluate(() => {
        const app = window.__app, report = app.autoReport.report;
        window.__savedReport = app.autoReport;
        const [one] = report.pinned;
        const pinned = Array.from({ length: 16 }, (_, i) => ({ ...one, top: { ...one.top, key: `${one.top.key}#${i}` } }));
        app.autoReport = { ...app.autoReport, report: { ...report, goals: [], confirmed: [], pinned } };
      });
      try {
        await go(page, '/results?many');
        const above = results.locator('.ui-result-jump button').filter({ hasText: '参照元が未確認の手がかり 1' });
        await above.waitFor();
        assert.equal(await results.locator('.ui-findings .ui-list-row').count(), 16);
        const button = await above.boundingBox();
        assert.ok(button.y >= 0 && button.y + button.height <= height, JSON.stringify(button));
        await above.click();
        await row.waitFor();
        await page.waitForFunction((bottom) => { const r = document.querySelector('details.auto-secondary button.ui-list-row')?.getBoundingClientRect(); return r && r.top >= 0 && r.bottom <= bottom; }, height);
      } finally {
        await page.evaluate(() => { window.__app.autoReport = window.__savedReport; });
      }
      // Without a supported finding the candidates are the result.
      await page.evaluate(() => {
        const app = window.__app;
        window.__savedReport = app.autoReport;
        const { goals, strings } = app.autoReport.report;
        const { addr } = app.symbols.functionList(app.codeRegion(), 50).find((f) => f.name === '_apply_damage');
        const evidence = [{ code: 'fn-string-exclusive', kind: 'fact', detail: { text: '波動耐性:%d %d%%', users: 1, of: 9 } }];
        const lead = (p) => ({ goal: p.goal, verdict: 'ambiguous', candidates: [], top: { kind: 'function', key: String(addr), addr, evidence } });
        app.autoReport = { ...app.autoReport, report: { ...app.autoReport.report, strings,
          goals: goals.map(lead), pinned: [], confirmed: [] } };
      });
      try {
        await go(page, '/results?leads');
        await results.locator('details.auto-secondary[open] button.ui-list-row').first().waitFor();
        assert.equal(await results.locator('.ui-result-jump').count(), 0);
        // REG-LEAD-CLUE: the row says why, below the place and not over it.
        const lead = results.locator('details.auto-secondary[open] button.ui-list-row').first();
        const parts = await lead.evaluate((el) => ['title', 'subtitle'].map((n) => el.querySelector(`.ui-list-row-${n}`))
          .concat(el.querySelector('.ui-finding-clue')).map((n) => { const r = n.getBoundingClientRect(); return [n.textContent, r.top, r.bottom]; }));
        assert.match(parts[2][0], /波動耐性:%d %d%%/);
        assert.ok(parts[0][2] <= parts[1][1] + 1 && parts[1][2] <= parts[2][1] + 1, JSON.stringify(parts));
        assert.equal(await results.locator('details.auto-secondary[open]').count(), 1);
      } finally {
        await page.evaluate(() => { window.__app.autoReport = window.__savedReport; });
      }
    });
    await check(`${name}: REG-FINDING-TO-CODE: a field whose code was not read yet leads to its uses`, async () => {
      await page.evaluate(() => {
        const top = window.__app.autoReport.report.pinned.find((p) => p.goal?.id === 'hp').top;
        top.sites = [];
        top.evidence = top.evidence.filter((e) => !/-verified$/.test(e.code));
      });
      await go(page, '/results');
      const rows = page.locator('[data-screen="results"] button.ui-list-row');
      await rows.first().waitFor();
      assert.equal(await page.getByRole('button', { name: 'HP・体力のコードを開く' }).count(), 0);
      await rows.filter({ hasText: 'HP・体力' }).click();
      const detail = page.locator(width < 900 ? '[data-screen="finding"]' : '.nt-detail');
      await detail.getByRole('button', { name: '使う場所を探す' }).click();
      const sheet = page.locator('#overlays .sheet:not(.parked)');
      await sheet.filter({ hasText: 'BattleManager.' }).waitFor();
      await sheet.locator('.sheet-done').click();
    });
    await check(`${name}: results fit the screen without page errors`, async () => {
      await go(page, '/results');
      await page.locator('.ui-finding-row').first().waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
    });
    if (width >= 900) await check('REG-FINDING-TO-CODE: a retry keeps its callbacks and closing partial results refreshes the list once', async () => {
      await page.evaluate(async () => {
        const { investigationServiceFor } = await import('/js/analysis/investigation-service.js');
        const app = window.__app;
        const service = investigationServiceFor(app);
        const report = app.autoReport.report;
        let attempt = 0;
        window.reportEvents = [];
        service.overview = async () => {
          if (++attempt === 1) throw new Error('test-interrupted');
          return { report, context: { region: app.codeRegion() }, completeness: { complete: attempt > 2 } };
        };
        window.startScan = () => app.openOverview({
          onReport: () => window.reportEvents.push('complete'),
          onPartialClose: () => window.reportEvents.push('partial'),
        });
        window.startScan();
      });
      const sheet = page.locator('#overlays .sheet:not(.parked)');
      await sheet.getByRole('button', { name: '再試行' }).click();
      await sheet.filter({ hasText: '解析結果は一部のみです' }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.reportEvents), []);
      await sheet.locator('.sheet-done').click();
      await page.waitForFunction(() => window.reportEvents.length === 1);
      await page.evaluate(() => window.startScan());
      await page.waitForFunction(() => window.reportEvents.length === 2);
      assert.deepEqual(await page.evaluate(() => window.reportEvents), ['partial', 'complete']);
      assert.equal(await sheet.count(), 0);

      // REG-AUTO-TIMEOUT: retry a partial report that still has claims.
      await page.evaluate(() => {
        const app = window.__app;
        app.autoReport = { ...app.autoReport, report:{ ...app.autoReport.report, truncated:true } };
      });
      await go(page, '/results?timeout');
      const note = page.locator('[data-screen="results"] .ui-partial-note');
      await note.waitFor();
      assert.equal(await page.locator('.ui-findings .ui-list-row-title').count(), 3);
      await page.getByRole('button', { name:'再解析', exact:true }).click();
      await page.waitForURL(/\/results\?run=/);
      await page.locator('.ui-findings button.ui-list-row').first().waitFor();
      assert.equal(await note.count(), 0);
      assert.equal(await page.locator('.ui-findings .ui-list-row-title').count(), 3);
      assert.deepEqual(errors, []);
    });
    await close();
  }
}

async function columns() {
  const { page, errors, close } = await open(1440, 900);
  const list = page.locator('.ui-function-list');
  const pane = page.locator('.ui-asm-pane');
  await check('desktop: REG-WORKBENCH-COLUMNS: functions, pseudo-C and assembly stand side by side', async () => {
    await pseudocode(page, '_apply_damage');
    await pane.locator('.ui-asm-row').first().waitFor();
    const [a, b, c] = await Promise.all([list, page.locator('.ui-pseudocode'), pane].map((n) => n.boundingBox()));
    assert.ok(a.x + a.width <= b.x && b.x + b.width <= c.x && c.x + c.width <= 1440, JSON.stringify([a, b, c]));
    assert.ok(b.width >= 480 && c.y + c.height <= 900, JSON.stringify([b, c]));
    assert.equal(await list.locator('[aria-current="true"]').innerText(), '_apply_damage');
  });
  await check('desktop: #10182 embeds JetBrains Mono and separates calls, strings and numbers in both themes', async () => {
    const code = page.locator('.ui-pseudocode');
    const style = () => code.evaluate(async (el) => {
      const font = getComputedStyle(el).fontFamily.split(',')[0].replace(/"/g, '');
      const faces = await document.fonts.load('14px "' + font + '"', '0x10 <= a1');
      const colors = ['fn', 'str', 'num', 'kw'].map(t => getComputedStyle(el.querySelector('.tok-' + t)).color);
      return { font, embedded: faces.length > 0, ligatures: getComputedStyle(el).fontVariantLigatures,
        background: getComputedStyle(el).backgroundColor, colors };
    });
    const setTheme = theme => page.evaluate(t => {
      if (t) document.documentElement.dataset.theme = t;
      else document.documentElement.removeAttribute('data-theme');
    }, theme);
    const saved = await page.locator('html').getAttribute('data-theme');
    try {
      await page.emulateMedia({ colorScheme: 'dark' });
      await setTheme('light');
      const light = await style();
      assert.equal(light.font, 'JetBrains Mono');
      assert.equal(light.embedded, true);
      assert.equal(light.ligatures, 'none');
      assert.equal(light.background, 'rgb(255, 255, 255)');
      assert.equal(new Set(light.colors).size, 4);
      await setTheme(null);
      const dark = await style();
      assert.equal(dark.background, 'rgb(30, 30, 31)');
      assert.equal(await code.evaluate(el => getComputedStyle(el).getPropertyValue('--nt-window').trim()), '#1e1e1f');
      assert.equal(new Set(dark.colors).size, 4);
      assert.ok(dark.colors.every((c, i) => c !== light.colors[i]));
      await page.emulateMedia({ colorScheme: 'light' });
      await setTheme('dark');
      assert.deepEqual(await style(), dark);
    } finally {
      await setTheme(saved);
      await page.emulateMedia({ colorScheme: null });
    }
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: a pseudo-C line marks its instructions', async () => {
    await line(page, calculation).waitFor();
    await line(page, store).click();
    await page.locator('.ui-asm-row.selected').first().waitFor();
    assert.ok((await selectedInstructions(page)).includes('1000004ac'));
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: an instruction marks its pseudo-C line and keeps the keyboard', async () => {
    const top = () => page.locator('.ui-route-host').evaluate((n) => n.scrollTop);
    const before = await top();
    // The source map now assigns the condition to b.gt, after cmp.
    const branch = pane.locator('.ui-asm-row').filter({ hasText: '1000004B4' });
    await branch.locator('.asm-addr').click();
    await page.locator('.ui-pseudocode-line.selected').filter({ hasText: /if\s*\(\s*v2 > 0/ }).waitFor();
    assert.ok((await selectedInstructions(page)).includes('1000004b4'));
    await page.keyboard.press('ArrowUp');
    assert.match(await page.evaluate(() => document.activeElement.textContent), /^1000004B0/);
    await page.keyboard.press('Enter');
    await pane.locator(`.ui-asm-row.selected[data-address="${0x1000004b0n}"]`).waitFor();
    assert.ok((await selectedInstructions(page)).includes('1000004b0'));
    assert.equal(await top(), before, 'a line that is already visible does not move the screen');
    await page.waitForFunction(() => document.activeElement?.classList.contains('ui-asm-row'));
    await page.keyboard.press('ArrowUp');
    assert.match(await page.evaluate(() => document.activeElement.textContent), /^1000004AC/);
    await page.keyboard.press('Enter');
    await page.locator('.ui-pseudocode-line.selected').filter({ hasText: store }).waitFor();
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: a branch target stays in the pane, a call opens its function', async () => {
    await pane.locator('.asm-target').filter({ hasText: '1000004C4' }).click();
    assert.ok((await selectedInstructions(page)).includes('1000004c4'));
    await pseudocode(page, '_main');
    await pane.locator('.asm-target').filter({ hasText: /^_apply_damage$/ }).click();
    await page.locator('.ui-screen-title').filter({ hasText: '_apply_damage' }).waitFor();
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: the filter opens a function in the same tab and stays', async () => {
    const search = list.locator('input');
    await search.fill('sum');
    await search.press('Enter');
    await page.locator('.ui-screen-title').filter({ hasText: '_sum_to' }).waitFor();
    assert.match(page.url(), /\/pseudocode/);
    assert.equal(await search.inputValue(), 'sum');
    assert.equal(await list.locator('.ui-function-list-row').count(), 1);
    await search.press('Escape');
    await list.locator('.ui-function-list-row').nth(3).waitFor();
    await list.getByRole('button', { name: '_square', exact: true }).click();
    await page.locator('.ui-screen-title').filter({ hasText: '_square' }).waitFor();
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: the listing keeps the list and moves with it', async () => {
    await go(page, `/code/${await address(page, '_square')}`);
    await list.locator('[aria-current="true"]').filter({ hasText: '_square' }).waitFor();
    await list.getByRole('button', { name: '_main', exact: true }).click();
    await page.waitForURL(new RegExp(`/code/${await address(page, '_main')}`));
    await list.locator('[aria-current="true"]').filter({ hasText: '_main' }).waitFor();
    const [bar, view] = await Promise.all([list, page.locator('.viewwrap')].map((n) => n.boundingBox()));
    assert.ok(bar.x + bar.width <= view.x && view.height > 500, JSON.stringify([bar, view]));
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: a renamed function is renamed in the list', async () => {
    const target = await address(page, '_square');
    await page.evaluate((a) => { const app = window.__app; app.symbols.rename(BigInt(a), 'my_square'); document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { addr: BigInt(a), newName: 'my_square' } })); }, target);
    await list.getByRole('button', { name: 'my_square', exact: true }).waitFor();
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: the list leaves the other screens alone', async () => {
    for (const route of ['/investigate', '/explorer/functions', '/results', '/settings']) {
      await go(page, route);
      assert.equal(await list.count(), 0, route);
    }
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: the filter and the scroll position wait for the reader', async () => {
    await page.setViewportSize({ width: 1440, height: 260 });
    await go(page, `/code/${await address(page, '_main')}`);
    const scroller = list.locator('.ui-virtual-list');
    await scroller.locator('.ui-function-list-row').first().waitFor();
    const top = await scroller.evaluate((n) => { n.scrollTop = 40; return n.scrollTop; });
    assert.ok(top > 0);
    await go(page, '/results');
    await go(page, `/code/${await address(page, '_main')}`);
    assert.equal(await scroller.evaluate((n) => n.scrollTop), top);
    await page.setViewportSize({ width: 1440, height: 900 });
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: the docked assistant takes the place of the assembly, not of the code or the sidebar', async () => {
    await pseudocode(page, '_apply_damage');
    await page.locator('.ai-launcher').first().click();
    await page.locator('.ai-panel .ai-panel-head').waitFor();
    await pane.waitFor({ state: 'hidden' });
    assert.ok(await list.isVisible(), 'the sidebar is part of the window');
    const code = await page.locator('.ui-pseudocode').boundingBox();
    assert.ok(code.width >= 400, JSON.stringify(code));
    await page.locator('.ai-panel .ai-panel-head > :last-child').click();
    await list.waitFor();
  });
  await check('desktop: REG-WORKBENCH-COLUMNS: both columns can be put away, and that is remembered', async () => {
    await list.getByRole('button', { name: '関数一覧を隠す' }).click();
    await pane.getByRole('button', { name: 'アセンブリを隠す' }).click();
    // The pane slides out (js/ui/code-split.js), then leaves the document.
    await pane.waitFor({ state: 'detached' });
    assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('ui-asm-strip')), 'focus stays where the pane was');
    await load(page);
    await pseudocode(page, '_apply_damage');
    // The sidebar keeps the navigation; the names under it are gone.
    assert.equal(await list.locator('.ui-function-list-row').filter({ visible: true }).count(), 0);
    assert.equal(await pane.count(), 0);
    // Without room the strip is gone too, not a loose button under the code.
    await page.setViewportSize({ width: 820, height: 900 });
    assert.equal(await page.locator('.ui-asm-strip').isVisible(), false);
    await page.setViewportSize({ width: 1440, height: 900 });
    await list.getByRole('button', { name: '関数一覧を表示' }).click();
    await list.locator('.ui-function-list-row').first().waitFor();
    await page.getByRole('button', { name: 'アセンブリを横に表示' }).click();
    await pane.locator('.ui-asm-row').first().waitFor();
  });
  await check('desktop: a dense list reaches any row, also past the browser scroll limit', async () => {
    const seen = await page.evaluate(async () => {
      const { VirtualList } = await import('/js/ui/primitives.js');
      const out = [];
      for (const length of [500, 3_000_000]) {
        const list = new VirtualList({ items: { length, itemAt: (i) => i }, rowHeight: 24, dense: true, renderRow: (i) => Object.assign(document.createElement('div'), { textContent: String(i) }) });
        list.root.style.cssText = 'position:fixed;inset:0;height:400px';
        document.getElementById('app').append(list.root);
        for (const index of [0, length - 1, Math.floor(length / 2), 7]) {
          list.scrollToIndex(index);
          const box = list.root.getBoundingClientRect();
          const row = list.window.querySelector(`[data-virtual-index="${index}"]`)?.getBoundingClientRect();
          out.push([length, index, !!row && row.top >= box.top - 2 && row.bottom <= box.bottom + 2]);
        }
        list.dispose();
        list.root.remove();
      }
      return out;
    });
    assert.deepEqual(seen.filter(([, , visible]) => !visible), []);
  });
  await check('desktop: no page errors', async () => { assert.deepEqual(errors, []); });
  await close();
}

async function narrower() {
  for (const [name, width, height, options, wants] of [
    ['phone', 393, 852, {}, { list: false, pane: false }],
    // A tablet has the sidebar of a desktop window; the assembly column needs more room.
    ['tablet', 820, 1180, {}, { list: true, pane: false }],
    ['small desktop', 1100, 800, {}, { list: true, pane: true }],
    ['touch laptop', 1366, 1024, { hasTouch: true, isMobile: true }, { list: true, pane: true, row: 44, code: 24 }],
  ]) {
    const { page, errors, close } = await open(width, height, options);
    if (name === 'phone') await check('phone: #10182 keeps the jump and its full address in view', async () => {
      await pseudocode(page, '_apply_damage');
      await line(page, store).click();
      const target = page.locator('.nt-ins-link').first();
      await target.waitFor();
      assert.equal(await target.innerText(), '0x1000004AC');
      const box = await target.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width, JSON.stringify(box));
      await target.click({ trial: true });
    });
    await check(`${name}: REG-WORKBENCH-COLUMNS: shows only the columns it has room for`, async () => {
      await pseudocode(page, '_apply_damage');
      if (wants.pane) await page.locator('.ui-asm-row').first().waitFor();
      if (wants.list) await page.locator('.ui-function-list-row').first().waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.locator('.ui-function-list').isVisible(), wants.list);
      assert.equal(await page.locator('.ui-asm-pane').isVisible(), wants.pane);
      assert.equal(await page.locator('.ui-asm-strip').count(), 0, 'the strip only stands in for a closed pane');
      if (!wants.list) assert.equal(await page.locator('.ui-function-list-row').count(), 0, 'no hidden list is built');
      if (!wants.pane) assert.equal(await page.locator('.ui-asm-row').count(), 0, 'no hidden instructions are built');
      if (wants.row) {
        // #10217: on a 1366×1024 touch screen, a virtual list can recycle
        // its first row between lookup and boundingBox(). Measure both
        // live rows in one frame, then check the original 44px minimum.
        const rows = ['.ui-asm-row', '.ui-function-list-row'];
        const heights = await page.waitForFunction(selectors => {
          const values = selectors.map(selector => document.querySelector(selector)?.getBoundingClientRect().height);
          return values.every(height => height > 0) && values;
        }, rows);
        const values = await heights.jsonValue();
        // REG-ASM-BASELINE (function-press-sync.browser.mjs): 44px rows of
        // assembly stood beside 24px lines of C, so the two could not be read
        // across. A row is a line of code now; the list keeps its 44px.
        const line = await page.locator('.ui-pseudocode-line').filter({ hasText: 'return' }).first().evaluate(n => n.getBoundingClientRect().height);
        for (const [index, least] of [wants.code, wants.row].entries()) assert.ok(values[index] >= least, rows[index]);
        assert.ok(Math.abs(values[0] - line) <= 1, `row ${values[0]} beside line ${line}`);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      assert.deepEqual(errors, []);
    });
    if (wants.row) await check('#10172: compact spacing keeps the current instruction in a capped list', async () => {
      const position = await page.evaluate(async () => {
        const { createAssemblyPane } = await import('/js/ui/assembly-pane.js');
        const pane = createAssemblyPane({
          text: (_, en) => en,
          load: async () => Array.from({ length: 50_000 }, (_, i) => ({ address: BigInt(i * 4), mnemonic: 'nop', operands: '' })),
          nameAt: () => '', commentAt: () => '', onSelect() {}, onOpenTarget() {}, onOpenCode() {}, onClose() {},
        });
        const existing = document.querySelector('.ui-asm-pane');
        existing.replaceWith(pane.root);
        try {
          const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          await paint();
          const list = () => pane.root.querySelector('.ui-virtual-list');
          const topRow = () => {
            const top = list().getBoundingClientRect().top;
            const first = [...list().querySelectorAll('[data-virtual-index]')].find(row => row.getBoundingClientRect().bottom > top + 1);
            return Number(first.dataset.virtualIndex);
          };
          list().scrollTop = (list().scrollHeight - list().clientHeight) / 2;
          await paint();
          const before = topRow();
          pane.root.querySelector('button[aria-pressed]').click();
          await paint();
          return [before, topRow()];
        } finally { pane.root.replaceWith(existing); pane.destroy(); }
      });
      assert.ok(position[0] > 24_900 && Math.abs(position[0] - position[1]) <= 1, JSON.stringify(position));
    });
    await close();
  }
}

/*
 * REG-WORKBENCH-FRAME: at 1440x900 four rows stood above the code (it began at
 * y=233), the finished-analysis card covered the function list and the
 * assistant button covered the last instructions.
 */
const overlaps = (page) => page.evaluate(() => {
  const seen = (n) => n && n.getClientRects().length > 0 && getComputedStyle(n).visibility !== 'hidden';
  const hud = document.getElementById('st-auto');
  hud.hidden = false;
  const box = (n) => n.getBoundingClientRect();
  const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  const launcher = document.getElementById('ai-launcher');
  const content = [...document.querySelectorAll('.ui-function-list, .viewwrap, .statusbar, .ui-route-host, .ui-asm-pane:not(.ui-route-host *), .ui-product-chrome button:not(#ai-launcher), .ui-product-chrome input, .titlebar button, .titlebar .tb-title')].filter(seen);
  const out = [];
  for (const [name, node] of [['card', hud], ['assistant', launcher]]) {
    for (const other of content) if (!other.contains(node) && hit(box(node), box(other))) out.push(`${name} over ${other.className || other.id}`);
  }
  return out;
});
async function frame() {
  for (const [name, width, height, options, wants] of [
    ['desktop', 1440, 900, {}, { top: 145, rows: 1, map: true }],
    ['short desktop', 1366, 768, {}, { top: 145, rows: 1, map: true }],
    ['small desktop', 1100, 900, {}, { top: 145, rows: 1, map: true }],
    ['tablet on its side', 1024, 768, { hasTouch: true, isMobile: true }, { rows: 1, map: true }],
    ['touch laptop', 1366, 1024, { hasTouch: true, isMobile: true }, { rows: 1, map: true }],
  ]) {
    const { page, errors, close } = await open(width, height, options);
    const map = page.locator('.ui-file-map');
    await check(`${name}: REG-WORKBENCH-FRAME: nothing floats over the code or the controls`, async () => {
      await page.locator('#ai-launcher').waitFor();
      await go(page, `/code/${await address(page, '_main')}`);
      await page.waitForTimeout(200);
      assert.deepEqual(await overlaps(page), [], 'code');
      await go(page, '/results');
      await page.waitForTimeout(200);
      assert.deepEqual(await overlaps(page), [], 'results');
      const [file, chrome] = await Promise.all([page.locator('.titlebar').boundingBox(), page.locator('.ui-product-chrome').boundingBox()]);
      assert.equal(chrome.y < file.y + file.height - 1 ? 1 : 2, wants.rows, 'rows of the frame');
      await pseudocode(page, '_apply_damage');
      assert.deepEqual(await overlaps(page), [], 'function');
    });
    if (wants.top) await check(`${name}: REG-WORKBENCH-FRAME: the code begins right under the frame`, async () => {
      const box = await page.locator('.ui-pseudocode').boundingBox();
      assert.ok(box.y <= wants.top, `code starts at ${box.y}`);
      // What a finger needs too keeps its size; what sits beside the code does not.
      // These windows are driven by a mouse: 28 px, as in other desktop apps (44 with a finger, see browser.mjs).
      for (const node of await page.locator('.ui-bottom-nav .ui-nav-item, #ai-launcher').all()) assert.ok((await node.boundingBox()).height >= 28);
      const strip = await page.locator('.ui-code-toolbar').first().boundingBox();
      assert.ok(strip.height <= 36, `toolbar ${strip.height}`);
    });
    if (wants.map) await check(`${name}: REG-WORKBENCH-FRAME: the map lights the open function and opens the one pressed`, async () => {
      const lit = () => page.evaluate(() => {
        const canvas = document.querySelector('.ui-file-map canvas');
        const { data } = canvas.getContext('2d').getImageData(0, canvas.height - 1, canvas.width, 1);
        // The colour of the open function, from the palette of the page.
        const [r, g] = getComputedStyle(document.documentElement).getPropertyValue('--map-current').trim().match(/[0-9a-f]{2}/gi).map((v) => parseInt(v, 16));
        for (let x = 0; x < canvas.width; x++) if (data[x * 4] === r && data[x * 4 + 1] === g) return x / canvas.width;
        return -1;
      });
      await page.waitForTimeout(400);
      const before = await lit();
      assert.ok(before > 0, String(before));
      const box = await map.boundingBox();
      await page.mouse.click(box.x + box.width - 4, box.y + 4);
      await page.locator('.ui-screen-title').filter({ hasText: '_main' }).waitFor();
      await page.waitForTimeout(400);
      assert.ok((await lit()) > before);
      assert.equal(await page.evaluate(() => window.__hexUi.router.current.params.tab), 'pseudocode');
    });
    if (!options.hasTouch && width >= 1200) await check(`${name}: REG-WORKBENCH-FRAME: also beside the docked assistant`, async () => {
      await page.locator('#ai-launcher').click();
      await page.locator('.ai-panel .ai-panel-head').waitFor();
      await page.waitForTimeout(400);
      assert.deepEqual(await overlaps(page), []);
      // What is left still holds the file and the navigation in one row.
      const [file, chrome] = await Promise.all([page.locator('.titlebar').boundingBox(), page.locator('.ui-product-chrome').boundingBox()]);
      assert.ok(chrome.y < file.y + file.height - 1 && chrome.x >= file.x + file.width - 1, JSON.stringify({ file, chrome }));
      assert.ok((await page.locator('.ui-global-command').boundingBox()).width >= 120, 'the search field keeps room for a query');
      assert.equal(await page.locator('.ui-command-key').isVisible(), false, 'the shortcut does not take the room of the words');
    });
    if (name === 'small desktop') await check(`${name}: REG-NAV-ICON-LANGUAGE: the navigation keeps its icons in the other language`, async () => {
      await go(page, '/settings');
      await page.getByText('English', { exact: true }).click();
      await page.locator('.ui-nav-label', { hasText: 'Results' }).waitFor();
      assert.equal(await page.locator('.ui-bottom-nav .ui-nav-item > svg.ui-nav-icon').count(), 4);
      assert.equal(await page.locator('.ui-chrome-back svg').count(), 1);
    });
    await check(`${name}: REG-WORKBENCH-FRAME: no page errors, no sideways scroll`, async () => {
      assert.deepEqual(errors, []);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    });
    await close();
  }
}

/* REG-WORKBENCH-FRAME below 900px: the analysis card floated over the last
   instructions; its line now takes the place of the status row. */
async function narrowFrame() {
  for (const [name, width, height] of [['phone', 393, 852], ['tablet', 820, 1180], ['phone on its side', 844, 390]]) {
    const { page, close } = await open(width, height, { isMobile: width < 600 });
    await check(`${name}: REG-WORKBENCH-FRAME: the analysis line covers neither the code nor the navigation`, async () => {
      await go(page, `/code/${await address(page, '_main')}`);
      for (const state of ['running', 'done']) {
        const boxes = await page.evaluate(async (value) => {
          const hud = document.getElementById('st-auto');
          hud.hidden = false;
          hud.dataset.state = value;
          await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const box = (selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
          return { hud: box('#st-auto'), code: box('.viewwrap'), detail: box(innerWidth < 744 ? '.nt-inspector' : '#instruction-detail'), nav: box('.ui-bottom-nav') };
        }, state);
        const hit = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
        assert.ok(!hit(boxes.hud, boxes.code), `${state}: over the code ${JSON.stringify(boxes)}`);
        if (name === 'phone') {
          assert.ok(boxes.detail.bottom > boxes.detail.top, 'instruction explanation is open');
          assert.ok(!hit(boxes.hud, boxes.detail), `${state}: over the explanation ${JSON.stringify(boxes)}`);
        }
        assert.ok(!hit(boxes.hud, boxes.nav), `${state}: over the navigation ${JSON.stringify(boxes)}`);
        assert.ok(boxes.code.bottom - boxes.code.top >= 90, `${state}: the code keeps its room ${JSON.stringify(boxes)}`);
      }
    });
    if (width > height) await check('REG-SOURCE-LIST-TAP: landscape filter and first function receive taps', async () => {
      await openSourceList(page);
      // REG-SOURCE-LIST-LABEL: icon-only routes still need their localized names.
      const navigation = page.locator('.ui-bottom-nav');
      const titlebar = page.locator('.titlebar');
      const openLabel = await titlebar.locator('[data-i18n="btn.open"]').textContent();
      assert.ok(openLabel.trim());
      assert.equal(await titlebar.getByRole('button', { name: openLabel, exact: true }).count(), 1);
      const labels = await navigation.locator('.ui-nav-label').allTextContents();
      assert.equal(labels.length, 4);
      for (const label of labels) {
        assert.ok(label.trim());
        assert.equal(await navigation.getByRole('button', { name: label, exact: true }).count(), 1, label);
      }
      const filter = page.locator('.ui-function-filter');
      // Empty rows in the landscape grid intercepted taps below the icons.
      const nav = await navigation.boundingBox();
      assert.ok(nav.y + nav.height <= (await filter.boundingBox()).y, 'navigation overlaps filter');
      await filter.tap();
      assert.ok(await filter.evaluate(node => node === document.activeElement));
      // REG-SOURCE-LIST-KEYBOARD: model the same keyboard inset as browser.mjs.
      const keyboard = await navigation.evaluate(node => {
        const root = document.documentElement;
        root.classList.add('ui-keyboard-open');
        try {
          const box = node.getBoundingClientRect();
          return { top: box.top, taps: getComputedStyle(node).pointerEvents };
        } finally {
          root.classList.remove('ui-keyboard-open');
        }
      });
      assert.deepEqual(keyboard, { top: nav.y, taps: 'auto' });
      await filter.fill('_add');
      await page.locator('.ui-function-list-body[data-query="_add"] .ui-function-list-row').filter({ hasText: /^_add$/ }).tap();
      await page.locator('#app.nt-side-open').waitFor({ state: 'detached' });
      await page.locator('.nt-title-name').filter({ hasText: '_add' }).waitFor();
    });
    await close();
  }
}

/* REG-CONTROL-LANGUAGE: every plate of cells is full, so its lines never read
   as a grey slab, and no control draws a shadow or a second outline. */
async function controls() {
  await check('#10201: phone investigation buttons keep their own touch targets', async () => {
    const { page, close } = await open(320, 640, { locale: 'en-US', isMobile: true });
    try {
      await pseudocode(page, '_main');
      await go(page, '/investigate');
      const rename = page.getByRole('button', { name: 'Give it a name', exact: true });
      const analyse = page.getByRole('button', { name: 'Analyse the whole file', exact: true });
      const examples = page.locator('.ui-goal-suggestions:not(.ui-purpose-presets) button');
      const clearTarget = button => {
        const box = button.getBoundingClientRect();
        return button.scrollWidth <= button.clientWidth + 1 && [0.1, 0.5, 0.9].every(f =>
          document.elementFromPoint(box.x + box.width * f, box.y + box.height / 2)?.closest('button') === button);
      };
      await rename.waitFor();
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 640 });
        assert.ok(await rename.evaluate(clearTarget), 'clipped or obstructed mission action at ' + width);
        await page.locator('.ui-goal-form input').focus();
        await examples.first().waitFor();
        assert.ok(await analyse.evaluate(clearTarget), 'examples cover analysis at ' + width);
        await examples.last().focus();
        await page.keyboard.press('Tab');
        assert.ok(await analyse.evaluate(button => button === document.activeElement), 'Tab skipped analysis');
        assert.ok(await analyse.evaluate(clearTarget), 'focused analysis is covered at ' + width);
      }
      await rename.focus();
      await examples.first().waitFor({ state: 'hidden' });
      const hp = page.getByRole('button', { name: 'HP / health', exact: true });
      await hp.tap();
      await page.locator('#overlays .sheet:not(.parked) .sheet-title').filter({ hasText: 'HP / health' }).waitFor();
    } finally { await close(); }
  });
  for (const [name, width, height] of [['phone', 393, 852], ['tablet', 820, 1180], ['desktop', 1440, 900]]) {
    const { page, close } = await open(width, height);
    if (name === 'phone') await check('REG-UI-SAMPLE-NAME: the narrowest phone shows the whole name and wraps from its menu', async () => {
      await page.setViewportSize({ width: 320, height: 568 });
      try {
        await pseudocode(page, '_apply_damage');
        const title = page.locator('.nt-title-name');
        await title.filter({ hasText: /^_apply_damage$/ }).waitFor();
        assert.deepEqual(await title.evaluate(el => [el.clientWidth > 0, el.scrollWidth <= el.clientWidth]), [true, true]);
        const pressed = page.locator('.ui-code-toolbar .ui-quick-wrap'), wrap = titleItem(page, '折り返し');
        for (const [from, to] of [['true', 'false'], ['false', 'true']]) {
          await openTitleMenu(page);
          assert.equal(await wrap.getAttribute('aria-checked'), from);
          await wrap.tap();
          assert.equal(await pressed.getAttribute('aria-pressed'), to);
        }
      } finally { await page.setViewportSize({ width, height }); }
    });
    if (name === 'phone') await check('#10273: indexed references are readable separately from pseudo-C', async () => {
      await pseudocode(page, '_apply_damage');
      const before = await page.locator('.ui-pseudocode').first().textContent();
      await openFunctionMenu(page);
      await titleItem(page, '参照文字列').tap();
      const sheet = page.locator('#overlays .sheet:not(.parked)').last();
      await sheet.locator('.sheet-title').filter({ hasText: /^参照文字列$/ }).waitFor();
      assert.match(await sheet.textContent(), /512件の参照/);
      await sheet.locator('.sheet-done').tap();
      assert.equal(await page.locator('.ui-pseudocode').first().textContent(), before);
    });
    if (name === 'phone') await check('REG-10194-WRAP: returning to C preserves the wrap choice for this file', async () => {
      await pseudocode(page, '_apply_damage');
      const button = page.locator('.ui-code-toolbar .ui-quick-wrap');
      const shortcut = page.locator('.ui-product-chrome > .nt-wrap-toggle');
      await shortcut.tap();
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      assert.equal(await page.locator('.ui-pseudocode').first().evaluate(el => el.classList.contains('wrap')), false);
      await shortcut.tap();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      await openTitleMenu(page);
      const wrap = titleItem(page, '折り返し');
      assert.equal(await wrap.getAttribute('aria-checked'), 'true');
      await wrap.tap();
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      await go(page, '/code');
      await page.locator('.ui-code-route').waitFor();
      await pseudocode(page, '_apply_damage');
      assert.equal(await button.getAttribute('aria-pressed'), 'false');
      await openTitleMenu(page);
      assert.equal(await wrap.getAttribute('aria-checked'), 'false');
      await wrap.tap();
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      await go(page, '/code');
      await page.locator('.ui-code-route').waitFor();
      await pseudocode(page, '_apply_damage');
      assert.equal(await button.getAttribute('aria-pressed'), 'true');
      assert.ok(await page.locator('.ui-pseudocode').first().evaluate(el => el.classList.contains('wrap')));
      await openTitleMenu(page);
      assert.equal(await wrap.getAttribute('aria-checked'), 'true');
      await page.keyboard.press('Escape');
    });
    if (name === 'phone') {
      await check('REG-10194-SHEET: long titles clear the grip and version details fit on a phone', async () => {
        await go(page, '/settings');
        const version = page.locator('.ui-list-row-meta').filter({ hasText: 'Capstone' }).first();
        await version.waitFor();
        assert.ok(await version.evaluate(n => n.scrollWidth <= n.clientWidth + 1));
        const clear = await page.evaluate(async () => {
          const { Sheet } = await import('/js/ui.js');
          const sheet = new Sheet('参照元: -[AppController applicationDidEnterBackground:]');
          const title = sheet.root.querySelector('.sheet-title').getBoundingClientRect();
          const head = sheet.root.querySelector('.sheet-head').getBoundingClientRect();
          sheet.destroy();
          return title.top >= head.top + 9 && title.bottom <= head.bottom + 1;
        });
        assert.ok(clear);
      });
      await check('REG-10194-ROLE: the reason and its classification share an inset', async () => {
        await go(page, `/function/${await address(page, '_apply_damage')}/overview`);
        await page.locator('.ui-role-reasons').waitFor();
        const distance = await page.evaluate(() => {
          const reasons = document.querySelector('.ui-role-reasons');
          const title = document.querySelector('.ui-role-summary .ui-list-row-title');
          return reasons.getBoundingClientRect().left + parseFloat(getComputedStyle(reasons).paddingLeft) - title.getBoundingClientRect().left;
        });
        assert.ok(Math.abs(distance) <= 1, 'indent differs by ' + distance);
      });
      await check('REG-10194-GRAPH-SHEET: readable title and floating zoom controls leave nodes visible at fit', async () => {
        const addr = await address(page, '_apply_damage');
        await page.evaluate(async a => (await import('/js/tools.js')).showCallGraphPanel(window.__app, BigInt(a)), addr);
        const sheet = page.locator('.sheet:not(.parked)');
        try {
          await sheet.locator('.graphwrap .g-node').first().waitFor();
          await sheet.locator('.graph-tools button').last().tap();
          const state = await sheet.evaluate(el => {
            const box = s => el.querySelector(s).getBoundingClientRect();
            const title = el.querySelector('.sheet-title');
            return { title:title.innerText, height:box('.graphwrap').height,
              floating:box('.graph-tools').width < box('.graphwrap').width && box('.graph-tools').right < box('.graphwrap').right,
              clear:[...el.querySelectorAll('.g-node')].every(n => n.getBoundingClientRect().bottom <= box('.graph-tools').top + 1),
              controls:el.querySelectorAll('.graph-tools button').length };
          });
          assert.equal(state.title, 'コールグラフ');
          assert.equal(state.controls, 4);
          assert.ok(state.height > 400 && state.floating && state.clear, JSON.stringify(state));
        } finally { await sheet.locator('.sheet-done').tap(); }
      });
    }
    if (name === 'desktop') await check('REG-10194-FOOT: counts stay clear of the progress indicator', async () => {
      await pseudocode(page, '_apply_damage');
      await page.locator('.ui-function-list-foot span').first().waitFor();
      const gap = await page.evaluate(() => {
        const hud = document.getElementById('st-auto');
        hud.hidden = false;
        return hud.getBoundingClientRect().top - document.querySelector('.ui-function-list-foot').getBoundingClientRect().bottom;
      });
      assert.ok(gap >= -1, 'the two sidebar rows overlap');
    });
    await check(`${name}: REG-CONTROL-LANGUAGE: the goals and the steps fill their plates`, async () => {
      await go(page, '/investigate');
      await page.locator('.ui-purpose-presets .ui-suggestion').first().waitFor();
      if (name === 'phone') {
        // One column under three headings: every goal starts at the same edge and nothing stands beside it.
        const rows = await page.locator('.ui-purpose-presets .ui-suggestion').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect()).map(({ left, right, top, bottom }) => ({ left, right, top, bottom })).sort((a, b) => a.top - b.top));
        assert.equal(rows.length, 13);
        assert.equal(await page.getByRole('button', { name: 'レベル・経験値' }).count() + await page.getByRole('button', { name: 'Level / EXP' }).count(), 1);
        assert.equal(await page.locator('.ui-purpose-group:visible').count(), 3);
        assert.ok(rows.every((row, i) => row.left === rows[0].left && row.right >= width - 24 && (!i || row.top >= rows[i - 1].bottom - 1)), JSON.stringify(rows));
        return;
      }
      const holes = await page.evaluate(() => [...document.querySelectorAll('.ui-investigate-hero .ui-goal-suggestions, .ui-mission-steps')].map((plate) => {
        const last = [...plate.children].filter((n) => n.getClientRects().length).at(-1).getBoundingClientRect(); const box = plate.getBoundingClientRect();
        return Math.max(box.right - last.right, box.bottom - last.bottom);
      }));
      assert.equal(holes.length, 3);
      for (const hole of holes) assert.ok(hole <= 2, JSON.stringify(holes));
      assert.equal(await page.locator('.ui-purpose-presets .ui-suggestion').count(), 13);
    });
    await check(`${name}: REG-CONTROL-LANGUAGE: controls are flat, an index row fits its height`, async () => {
      await go(page, '/explorer/functions');
      await page.locator('.ui-virtual-row').first().waitFor();
      const state = await page.evaluate(() => ({
        lifted: [...document.querySelectorAll('.ui-screen button')].filter((n) => /rgba?\([^)]*\) 0px [1-9]/.test(getComputedStyle(n).boxShadow) && !/inset/.test(getComputedStyle(n).boxShadow)).length,
        spill: [...document.querySelectorAll('.ui-virtual-row')].filter((row) => [...row.querySelectorAll('.ui-list-row-title, .ui-list-row-subtitle, button')].filter((n) => n.getClientRects().length).some((n) => { const a = n.getBoundingClientRect(); const b = row.getBoundingClientRect(); return a.top < b.top - 1 || a.bottom > b.bottom + 1; })).length,
      }));
      assert.deepEqual(state, { lifted: 0, spill: 0 });
    });
    await close();
  }
}

// Real file-open events and the production viewer. The short list viewport
// puts _main below the fold even in the six-function practice file.
async function deviceOpen() {
  const { page, close, errors } = await open(1440, 720);
  try {
    const upload = () => page.evaluate(async () => {
      const { makeSampleFile } = await import('/js/sample.js');
      const app = window.__app;
      await app.openFile(makeSampleFile());
      await app.symbolsReady;
      await app.analysisResumeReady;
    });
    await check('REG-DEVICE-LANDING-RACE: an explicit address replaces a delayed x86 landing', async () => {
      const { makeElf64Fixture } = await import('../universal-binary.mjs');
      // Move myfunc three NOPs past the entry point and name it main so
      // both functions are in the page decoded for the explicit jump.
      const elf = makeElf64Fixture();
      const view = new DataView(elf.buffer);
      elf.set(new TextEncoder().encode('main\0'), 0x126);
      view.setBigUint64(0x198, view.getBigUint64(0x198, true) + 3n, true);
      view.setBigUint64(0x1a0, 13n, true);
      const jump = await page.evaluate(async bytes => {
        const app = window.__app;
        window.__HEX_EPHEMERAL_MODE__ = true;
        const index = app.viewer.variableIndex;
        const navigate = index.navigate;
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        index.navigate = async function (...args) { await gate; return navigate.apply(this, args); };
        try {
          await app.openFile(new File([new Uint8Array(bytes)], 'landing.elf'));
          await app.symbolsReady;
          const target = app.codeRegion().vmAddr;
          const pending = app.viewer._pendingAddressTarget?.address;
          window.__hexUi.router.navigate('/code/' + target);
          return { pending, target };
        } finally {
          index.navigate = navigate;
          release();
        }
      }, [...elf]);
      await page.waitForFunction(() => !window.__app.viewer.variablePending);
      const outcome = await page.evaluate(() => {
        const app = window.__app;
        return { route: window.__hexUi.router.current.fullPath,
          selected: app.viewer.rowAddress(app.viewer.selectedRow),
          stored: app.viewer.rowAddress(app.store.get('selectedRow')) };
      });
      await page.evaluate(() => window.__app.openSample());
      assert.equal(jump.pending, jump.target + 3n);
      assert.deepEqual(outcome, { route: '/code/' + jump.target, selected: jump.target, stored: jump.target });
    });

    await check('REG-DEVICE-LANDING: automatic main keeps the list at the top, explicit jumps reveal it', async () => {
      await page.waitForFunction(() => window.__hexUi.router.current.params.tab === 'pseudocode');
      await page.evaluate(() => { window.__HEX_EPHEMERAL_MODE__ = true; });
      await page.evaluate(() => { document.querySelector('.ui-function-list-body').style.maxHeight = '58px'; });
      await upload();
      const list = page.locator('.ui-function-list-body .ui-virtual-list');
      await list.locator('button[aria-current=true]').filter({ hasText: '_main' }).waitFor();
      assert.equal(await page.evaluate(() => window.__hexUi.router.current.fullPath), '/code');
      assert.equal(await list.evaluate(n => n.scrollTop), 0);
      assert.ok(await list.evaluate(n => n.scrollHeight > n.clientHeight));
      await go(page, '/code/' + await address(page, '_add'));
      await list.locator('button[aria-current=true]').filter({ hasText: '_add' }).waitFor();
      await go(page, '/code/' + await address(page, '_main'));
      await page.waitForFunction(() => document.querySelector('.ui-function-list-body .ui-virtual-list')?.scrollTop > 0);
      await page.evaluate(() => window.__app.goToFileOffset(0n));
      await page.locator('#viewport.mode-hex').waitFor();
      await upload();
      assert.equal(await page.evaluate(() => window.__app.store.get('displayMode')), 'asm');
      await page.locator('#mode-switch [data-mode=hex]').click();
      await upload();
      assert.equal(await page.evaluate(() => window.__app.store.get('displayMode')), 'hex');
      await list.locator('button').first().waitFor();
      assert.equal(await list.evaluate(n => n.scrollTop), 0);
    });

    await check('REG-DEVICE-SEARCH-LANGUAGE: live labels and HP results use the selected language', async () => {
      await page.evaluate(() => window.__app.setLanguage('en'));
      assert.equal(await page.locator('.addrbar').getAttribute('aria-label'), 'Current location and actions');
      assert.equal(await page.locator('#mode-switch').getAttribute('aria-label'), 'Display mode');
      await page.locator('.ui-global-command').fill('HP');
      const results = page.locator('#ui-command-results');
      await results.getByText('Investigate HP / health', { exact: true }).waitFor();
      await page.evaluate(() => window.__app.setLanguage('ja'));
      await results.getByText('目的として調べる: HP・体力', { exact: true }).waitFor();
      assert.equal(await page.locator('.addrbar').getAttribute('aria-label'), '現在位置と操作');
      await page.keyboard.press('Escape');
    });

    await check('REG-DEVICE-RAW: decode only on explicit choice, keep the choice local to these bytes', async () => {
      await page.setViewportSize({ width: 320, height: 568 });
      await page.evaluate(() => { window.__HEX_EPHEMERAL_MODE__ = false; });
      const bytes = { name: 'raw.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('2000000bc0035fd6', 'hex') };
      await page.locator('#file-input').setInputFiles(bytes);
      const select = page.locator('#raw-architecture');
      await select.waitFor();
      await page.evaluate(() => window.__app.analysisResumeReady);
      assert.equal(await select.inputValue(), 'unknown');
      assert.equal(await page.evaluate(() => window.__app.store.get('displayMode')), 'hex');
      const box = await select.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.height >= 44);
      assert.equal(await page.locator('#integrity-banner summary').innerText(), '形式不明');
      await page.locator('.integrity-banner-close').click();
      await select.selectOption('arm64');
      await page.locator('#rows .c-mn').filter({ hasText: /^ret$/ }).first().waitFor();
      assert.match(await page.locator('#rows').innerText(), /add[\s\S]*w0, w1, w0/);
      const saved = await page.evaluate(() => {
        const { fingerprint, resume } = window.__app._captureDeltaRecord();
        return { identity: fingerprint.architecture, choice: resume.rawArchitecture };
      });
      assert.deepEqual(saved, { identity: 'unknown', choice: 'arm64' });
      const exported = await page.evaluate(() => window.__app.exportDeltaJson().json);
      await select.selectOption('x86_64');
      await page.locator('#rows .c-mn').filter({ hasText: /^and$/ }).first().waitFor();
      await page.locator('#st-left').filter({ hasText: /4 行/ }).waitFor({ state: 'attached' });
      assert.equal(await page.evaluate(() => window.__app.backend.formatId), 'unknown');
      await select.selectOption('riscv64');
      await page.locator('#rows .c-mn').filter({ hasText: /^c\.addi4spn$/ }).first().waitFor();
      await select.selectOption('unknown');
      await page.locator('#viewport.mode-hex').waitFor();
      // REG-DEVICE-RAW-IMPORT: a deliberate import supersedes a decoder
      // chosen earlier in this session, including a return to Hex-only.
      for (const choice of ['unknown', 'x86_64']) {
        await select.selectOption(choice);
        const restored = await page.evaluate(async json => {
          const app = window.__app;
          const { ok } = await app.importDeltaJson(json);
          return { ok, arch: app.store.get('architecture'), mode: app.store.get('displayMode') };
        }, exported);
        assert.deepEqual(restored, { ok: true, arch: 'arm64', mode: 'asm' });
        assert.equal(await select.inputValue(), 'arm64');
        await page.locator('#rows .c-mn').filter({ hasText: /^ret$/ }).first().waitFor();
      }
      assert.equal(await page.evaluate(() => window.__app.flushDeltaSave()), true);
      await upload();
      assert.equal(await select.count(), 0);
      assert.equal(await page.evaluate(() => window.__app.store.get('displayMode')), 'hex');

      // A name and size match is insufficient to reuse a saved decoder.
      const reopen = buffer => page.evaluate(async data => {
        const app = window.__app;
        await app.openFile(new File([new Uint8Array(data)], 'raw.bin'));
        await app.analysisResumeReady;
      }, [...buffer]);
      await reopen(Buffer.alloc(bytes.buffer.length));
      assert.equal(await select.inputValue(), 'unknown');
      await reopen(bytes.buffer);
      assert.equal(await select.inputValue(), 'arm64');
      await page.locator('#rows .c-mn').filter({ hasText: /^ret$/ }).first().waitFor();
      await page.evaluate(() => window.__app.setMode('hex'));
      assert.equal(await page.evaluate(() => window.__app.flushDeltaSave()), true);
      await reopen(bytes.buffer);
      assert.equal(await select.inputValue(), 'arm64');
      assert.equal(await page.evaluate(() => window.__app.store.get('displayMode')), 'hex');

      // Conversely, a late automatic restore must respect the new choice.
      await page.evaluate(async data => {
        const app = window.__app;
        const load = app.deltaSession.load;
        app.deltaSession.load = async function (...args) {
          const saved = await load.apply(this, args);
          app.setRawArchitecture('x86_64');
          return saved;
        };
        try {
          await app.openFile(new File([new Uint8Array(data)], 'raw.bin'));
          await app.analysisResumeReady;
        } finally {
          app.deltaSession.load = load;
        }
      }, [...bytes.buffer]);
      assert.equal(await page.evaluate(() => window.__app.lastDeltaRestore?.record.resume.rawArchitecture), 'arm64');
      assert.equal(await select.inputValue(), 'x86_64');
      assert.equal(await page.evaluate(() => window.__app.store.get('displayMode')), 'asm');
      // Observe the scheduled write before another open can flush it.
      await page.waitForFunction(async () => {
        const app = window.__app;
        const saved = await app.deltaSession.load(app._currentDeltaKey());
        return saved?.resume.rawArchitecture === 'x86_64';
      }, null, { polling: 100 });
      await reopen(bytes.buffer);
      assert.equal(await select.inputValue(), 'x86_64');
      await select.selectOption('unknown');
      const hexOnly = await page.evaluate(() => window.__app.exportDeltaJson().json);
      await select.selectOption('x86_64');
      assert.equal(await page.evaluate(async json => (await window.__app.importDeltaJson(json)).ok, hexOnly), true);
      assert.equal(await select.inputValue(), 'unknown');
      await page.locator('#viewport.mode-hex').waitFor();
      assert.deepEqual(errors, []);
    });
  } finally { await close(); }
}

/* The list of a large file (bainary-test: 153,492 functions, 194,912 after
   discovery), on the real sidebar with a stand-in for the analysis. */
async function largeList() {
  const { page, close } = await open(1440, 900);
  await page.evaluate(async () => {
    const { createFunctionSidebar } = await import('/js/ui/function-sidebar.js');
    const all = (count, step) => Array.from({ length: count }, (_, i) => ({ addr: BigInt(0x100000000 + i * step), name: `sub_${(0x100000000 + i * step).toString(16).toUpperCase()}` }));
    const t = window.__big = { rows: all(150_000, 16), all, current: null };
    const app = { prefs: {}, symbols: { get funcs() { return t.rows; } } };
    t.sidebar = createFunctionSidebar({
      app, text: (ja) => ja, labelOf: (item) => item.name, currentFunction: () => t.current, open: address => { t.opened = address; }, isBusy: () => false,
      mount: (root) => { root.id = 'big-list'; root.style.cssText = 'position:fixed;inset:0 auto 0 0;width:232px;height:900px;z-index:9999;display:flex;flex-direction:column'; document.body.append(root); },
      query: async (q) => t.rows.filter((row) => row.name.includes(q)),
    });
    t.sidebar.setVisible(true);
  });
  const list = page.locator('#big-list');
  await check('desktop: REG-SIDEBAR-TYPING: a filter over 150,000 functions answers at once', async () => {
    await list.locator('.ui-function-list-row').first().waitFor();
    const ms = await page.evaluate(async () => {
      const root = document.querySelector('#big-list'); const input = root.querySelector('input'); const body = root.querySelector('.ui-function-list-body');
      const from = performance.now(); input.value = 'sub_1000F0000'; input.dispatchEvent(new Event('input', { bubbles: true }));
      while (body.dataset.query !== input.value && performance.now() - from < 5000) await new Promise((r) => setTimeout(r, 10));
      return performance.now() - from;
    });
    assert.ok(ms < 1200, `${ms} ms`); // the old pause alone was 1,500 ms
  });
  await check('desktop: REG-SIDEBAR-ANCHOR: functions found above the reader do not move the list', async () => {
    const seen = await page.evaluate(async () => {
      const t = window.__big; const root = document.querySelector('#big-list'); const input = root.querySelector('input'); const body = root.querySelector('.ui-function-list-body');
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true }));
      while (body.dataset.query !== '') await pause(20);
      const scroller = root.querySelector('.ui-virtual-list');
      scroller.scrollTop = 20_000; await pause(100);
      const top = () => { const box = scroller.getBoundingClientRect(); return [...root.querySelectorAll('.ui-function-list-row')].find((row) => row.getBoundingClientRect().bottom > box.top + 1).textContent; };
      const before = top();
      t.rows = [...Array.from({ length: 40_000 }, (_, i) => ({ addr: BigInt(0x1000 + i * 16), name: `new_${i}` })), ...t.rows];
      t.sidebar.invalidate();
      const foot = root.querySelector('.ui-function-list-foot');
      for (let i = 0; i < 400 && !/190,000/.test(foot.textContent); i++) await pause(20);
      return { before, after: top(), foot: foot.textContent };
    });
    assert.match(seen.foot, /190,000/);
    assert.equal(seen.after, seen.before);
  });
  // REG-SIDEBAR-GROW: a large file first lists its 54 named functions and two
  // seconds later all 10,461. At the top of the list nothing was held: the
  // open function went from the first row to row 5,000, out of view.
  await check('desktop: REG-SIDEBAR-GROW: the list grows around the function that is open, or the row the reader scrolled to', async () => {
    const seen = await page.evaluate(async () => {
      const t = window.__big; const root = document.querySelector('#big-list'); const body = root.querySelector('.ui-function-list-body');
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const every = (step) => t.all(Math.ceil(10_800 / step), 16 * step);
      const show = async (rows) => {
        t.rows = rows; t.sidebar.invalidate();
        for (let i = 0; i < 400 && !root.querySelector('.ui-function-list-foot').textContent.startsWith(rows.length.toLocaleString() + ' '); i++) await pause(20);
      };
      const at = (address) => {
        const row = root.querySelector(`[data-address="${address}"]`); const box = body.querySelector('.ui-virtual-list').getBoundingClientRect();
        return row && row.getBoundingClientRect().bottom > box.top && row.getBoundingClientRect().top < box.bottom ? Math.round(row.getBoundingClientRect().top - box.top) : null;
      };
      t.sidebar.reset(); t.current = null;
      const named = every(200);
      t.current = named[20].addr; t.sidebar.setLanding(t.current);
      await show(named);
      const scroller = () => body.querySelector('.ui-virtual-list');
      const out = { top: scroller().scrollTop, open: [at(t.current)] };
      root.querySelector(`[data-address="${t.current}"]`).focus({ preventScroll: true });
      for (const step of [20, 1]) { await show(every(step)); out.open.push(at(t.current)); }
      out.focus = document.activeElement.dataset?.address === t.current.toString();
      // Scrolled a little: the open function is still in view, and what the
      // reader put at the top counts.
      await show(every(20));
      scroller().scrollTop += 137; await pause(60);
      const box = scroller().getBoundingClientRect();
      const first = [...root.querySelectorAll('.ui-function-list-row')].find((row) => row.getBoundingClientRect().bottom > box.top + 1).dataset.address;
      out.openInView = at(t.current) != null;
      out.first = [at(first)];
      for (const step of [4, 1]) { await show(every(step)); out.first.push(at(first)); }
      return out;
    });
    assert.equal(seen.top, 0);
    assert.ok(seen.open[0] > 0);
    assert.deepEqual(seen.open, [seen.open[0], seen.open[0], seen.open[0]], 'the open function stays where it is');
    assert.equal(seen.focus, true, 'the focus stays on its function');
    assert.equal(seen.openInView, true);
    assert.deepEqual(seen.first, [seen.first[0], seen.first[0], seen.first[0]], 'the first row the reader sees stays');
  });
  await check('desktop: REG-SIDEBAR-OBJC-NAMES: methods of one class can be told apart', async () => {
    const shown = await page.evaluate(async () => {
      const t = window.__big; const root = document.querySelector('#big-list'); const input = root.querySelector('input');
      t.rows = ['applicationDidBecomeActive:', 'applicationWillTerminate:'].map((s, i) => ({ addr: BigInt(4096 + i * 4), name: `-[AppController ${s}]` }));
      input.value = 'App'; input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
      return [...root.querySelectorAll('.ui-function-list-row')].map((row) => { const part = row.querySelector('.ui-fn-selector'); return { text: row.textContent, readable: !!part && part.clientWidth / part.scrollWidth > 0.7 }; });
    });
    assert.deepEqual(shown, [{ text: '-[AppController applicationDidBecomeActive:]', readable: true }, { text: '-[AppController applicationWillTerminate:]', readable: true }]);
  });
  await check('REG-10194-NAMES: filtered Objective-C results show both class and selector', async () => {
    await page.evaluate(() => {
      window.__big.rows = ['AppController', 'NJPurchaseURLConnectionOperation'].map((name, i) => ({
        addr: BigInt(4096 + i * 4), name: '-[' + name + ' applicationDidEnterBackground:]',
      }));
    });
    await list.locator('input').fill('applicationDidEnterBackground');
    await list.locator('.ui-fn-class').filter({hasText:'NJPurchase'}).waitFor();
    const fits = await list.locator('.ui-fn-class, .ui-fn-selector').evaluateAll(nodes =>
      nodes.map(n => n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1));
    assert.deepEqual(fits, [true, true, true, true]);
    await list.locator('.ui-fn-selector').nth(1).evaluate(node => node.click());
    assert.equal(await page.evaluate(() => window.__big.opened), 4100n, 'nested selector opens its own function');
  });
  await check('REG-SIDEBAR-WORK: moving the selection and refreshing measure only the needed rows', async () => {
    const seen = await list.evaluate(async root => {
      const t = window.__big, input = root.querySelector('input');
      const refresh = async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise(requestAnimationFrame);
      };
      const marked = () => [...root.querySelectorAll('[aria-current="true"]')].map(row => row.dataset.address);
      let reads = 0;
      const rows = t.all(10_800, 16);
      t.rows = rows.map(({ addr, name }) => ({ name, get addr() { reads++; return addr; } }));
      input.value = '';
      t.current = rows[9000].addr;
      await refresh();
      const scroller = root.querySelector('.ui-virtual-list');
      const before = scroller.scrollTop;
      let removals = 0, measurements = 0;
      for (const row of root.querySelectorAll('.ui-function-list-row')) {
        const remove = row.removeAttribute.bind(row);
        row.removeAttribute = key => { if (key === 'aria-current') removals++; remove(key); };
        const wrapper = row.parentElement, rect = wrapper.getBoundingClientRect.bind(wrapper);
        wrapper.getBoundingClientRect = () => { measurements++; return rect(); };
      }
      reads = 0;
      t.current = rows[9001].addr;
      t.sidebar.markCurrent();
      const result = { reads, removals, selected: marked(), expected: String(t.current), stayed: before === scroller.scrollTop };
      // A refresh can clear the selection even when no markCurrent call preceded it.
      t.current = null;
      await refresh();
      result.measurements = measurements;
      result.cleared = marked();
      result.anchored = before > 0 && Math.abs(scroller.scrollTop - before) <= 1;
      // A missing address is not the next address (the anchor fallback).
      const top = scroller.scrollTop;
      t.current = rows[1].addr - 1n;
      t.sidebar.markCurrent();
      result.missing = scroller.scrollTop === top && !marked().length;
      // Until the cleared input publishes, the displayed results are still ranked.
      t.rows.reverse();
      input.value = 'sub_';
      await refresh();
      input.value = '';
      t.current = rows[10].addr;
      t.sidebar.markCurrent();
      result.ranked = marked();
      result.rankedExpected = String(t.current);
      t.current = null;
      t.rows = [];
      await refresh();
      result.empty = !root.hasAttribute('data-current') && !root.querySelector('.ui-virtual-list');
      return result;
    });
    assert.deepEqual(seen.selected, [seen.expected]);
    assert.ok(seen.stayed && seen.anchored && seen.missing, JSON.stringify(seen));
    assert.deepEqual(seen.ranked, [seen.rankedExpected]);
    assert.ok(seen.reads <= 32 && seen.removals === 1 && seen.measurements <= 2, JSON.stringify(seen));
    assert.deepEqual(seen.cleared, []);
    assert.equal(seen.empty, true);
  });
  await close();
}

// #10214: the last function has no following start. The sample's final
// NOP belongs to the analysis window, but lies outside the proven body.
async function lastFunctionInspector(page) {
  await page.setViewportSize({ width: 768, height: 1024 });
  await pseudocode(page, '_main');
  await page.locator('#ui-function-panel-assembly-tab').tap();
  const main = await address(page, '_main');
  const site = 0x1000004fcn;
  const tap = async suffix => {
    await page.locator('#rows .c-addr').filter({ hasText: '100000' + suffix }).tap();
    await page.locator('.nt-ins-facts dd').first().filter({ hasText: '100000' + suffix }).waitFor();
  };
  const pseudo = page.locator('.nt-ins-action[data-action="pseudo"]');
  await tap('4D0');
  await tap('4FC');
  // #10214 enters via the assembly tab, which pins mode=asm (498764c3c,
  // fewer-clearer-screens.test.mjs). A row tap must keep that exact route.
  assert.equal(new URL(page.url()).hash, '#/code/' + main + '?mode=asm');
  assert.equal(await page.evaluate(addr => window.__app.symbols.functionStartAt(addr), site), null);
  await pseudo.tap();
  await page.waitForURL(url => url.hash === `#/function/${main}/pseudocode?addr=${site}`);
  await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();

  // Keep the entire sample visible for the padding control, independent
  // of how a partly visible final listing row is clipped (#10210).
  await page.setViewportSize({ width: 768, height: 1900 });
  await go(page, '/code/' + main);
  await tap('538');
  const refused = page.locator('.toast').filter({ hasText: '関数を特定できません' });
  await pseudo.tap();
  await refused.waitFor();
  assert.equal(new URL(page.url()).hash, '#/code/' + main);
  await refused.waitFor({ state: 'detached' });
  await tap('4FC');
  await page.evaluate(() => {
    const api = window.__app.analysisQueries;
    const original = api.function.bind(api);
    api.function = async (...args) => {
      const result = await original(...args);
      if (!window.holdProof) return { ...result, completeness: 'partial' };
      return new Promise(resolve => {
        window.releaseProof = () => resolve(result);
      });
    };
  });
  await pseudo.tap();
  await refused.waitFor();
  assert.equal(new URL(page.url()).hash, '#/code/' + main);
  await page.evaluate(() => { window.holdProof = true; });
  await pseudo.tap();
  await page.waitForFunction(() => !!window.releaseProof);
  await tap('4D0');
  await page.evaluate(() => { window.releaseProof(); });
  assert.equal(new URL(page.url()).hash, '#/code/' + main, 'late proof cannot change the selection');

  // Discovery can split the open function while the proof is pending,
  // without changing the binary, selected row or snapshot identity.
  await page.evaluate(() => { window.releaseProof = null; });
  await tap('4FC');
  await pseudo.tap();
  await page.waitForFunction(() => !!window.releaseProof);
  const owner = await page.evaluate(addr => {
    const app = window.__app;
    app.symbols.addFunctions([addr]);
    app.syncSymbolsStore();
    window.releaseProof();
    return app.symbols.functionStartAt(addr);
  }, site);
  assert.equal(owner, site);
  assert.equal(new URL(page.url()).hash, '#/code/' + main, 'the old proof cannot cross a newly discovered function start');
  await pseudo.tap();
  await page.waitForURL(url => url.hash === `#/function/${site}/pseudocode`);
}

// The pane below the code explains one line and acts on that line.
async function inspector() {
  const { page, close } = await open(1440, 620);
  const selectLine = async () => {
    await go(page, `/code/${await address(page, '_apply_damage')}`);
    await page.locator('.nt-ins-facts dd').first().filter({ hasText: '100000490' }).waitFor();
  };
  const scrollAway = async () => {
    await page.evaluate(() => { const v = window.__app.viewer; v.goToRow(0, 'top'); v.invalidate(); });
    await page.waitForFunction(() => !/100000490/.test(document.querySelector('.addr-cur').textContent));
  };
  await check('REG-LISTING-TARGET: the note shortcut follows the address bar before and after scrolling', async () => {
    await selectLine();
    await page.waitForFunction(() => document.querySelector('#addr-cur').textContent === '0x100000490');
    const checkNote = async (expected) => {
      assert.equal(await page.locator('#addr-cur').textContent(), expected);
      await page.keyboard.press(';');
      const note = page.locator('#overlays .sheet-form:not(.parked)');
      // #10285 added a separate status hint for pending saves.
      const target = (await note.locator('.hint:not([role="status"])').textContent()).split('\n')[0];
      await note.locator('.sheet-done').click();
      await note.waitFor({ state: 'detached' });
      assert.equal(target, expected);
    };
    await checkNote('0x100000490');
    await scrollAway();
    const top = await page.evaluate(() => {
      const v = window.__app.viewer;
      return '0x' + v.topAddress().toString(16).toUpperCase();
    });
    assert.notEqual(top, '0x100000490');
    await checkNote(top);
    // The previous selection can come back into view without a scroll event.
    try {
      await page.setViewportSize({ width: 1440, height: 1100 });
      await page.waitForFunction(() => document.querySelector('#addr-cur').textContent === '0x100000490');
      await checkNote('0x100000490');
    } finally {
      await page.setViewportSize({ width: 1440, height: 620 });
    }
  });
  await check('REG-INSPECTOR-ADDRESS: after scrolling, the pane still acts on the line it explains', async () => {
    await selectLine(); await scrollAway();
    assert.match(await page.locator('.nt-ins-facts dd').first().textContent(), /100000490/);
    await page.locator('.nt-ins-action[data-action="patch"]').click();
    await page.locator('.inline-patch-input').waitFor();
    const patched = await page.evaluate(() => { const v = window.__app.viewer; return v.rowAddress(v.selectedRow).toString(16); });
    assert.equal(patched, '100000490');
    await page.keyboard.press('Escape');
    await selectLine(); await scrollAway();
    await page.locator('.nt-ins-action[data-action="pseudo"]').click();
    await page.locator('.ui-screen-title').filter({ hasText: '_apply_damage' }).waitFor();
    await selectLine(); await scrollAway();
    await page.locator('.nt-ins-action[data-action="xrefs"]').click();
    await page.locator('#overlays .sheet:not(.parked)').filter({ hasText: /100000490|_apply_damage/ }).waitFor();
    await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click();
  });
  await check('REG-INSPECTOR-SELBAR: copy and clear are reachable while several lines are selected', async () => {
    await selectLine();
    const rows = page.locator('#rows > .row:visible');
    await rows.nth(3).click(); await rows.nth(6).click({ modifiers: ['Shift'] });
    await page.locator('#selbar:not([hidden])').waitFor();
    const covered = await page.locator('#selbar button').evaluateAll((buttons) => buttons.filter((b) => b.offsetParent).filter((b) => { const q = b.getBoundingClientRect(); return !b.contains(document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2)); }).map((b) => b.id || b.textContent));
    assert.deepEqual(covered, []);
    assert.equal(await page.locator('.nt-inspector').isVisible(), false);
  });
  await close();
  const tablet = await open(820, 1180);
  await check('tablet: REG-INDEX-PRIORITY: the order by priority can still be chosen', async () => {
    await go(tablet.page, '/explorer/functions');
    const priority = tablet.page.locator('.nt-column[data-column="priority"]');
    await priority.click();
    await tablet.page.locator('.nt-column[data-column="priority"][aria-pressed="true"]').waitFor();
    assert.equal(await tablet.page.getByLabel('並び順', { exact: true }).evaluate((node) => node.value), 'priority');
  });
  await check('tablet: #10214: the inspector needs a proven instruction in the open function', () => lastFunctionInspector(tablet.page));
  await tablet.close();
}

async function reviewRegressions() {
  await check('REG-DEBUG-NULL-BASE: the suggested buffer fixes the argument that supplied the faulting base', async () => {
    const { page, close } = await open(390, 844);
    try {
      await page.evaluate(async () => {
        const { showDebugger } = await import('/js/tools-base.js');
        const app = window.__app;
        const insns = [{ mn:'mov', ops:'x19, x2' },
          ...Array.from({ length:36 }, () => ({ mn:'nop', ops:'' })),
          { mn:'ldr', ops:'x0, [x19, #0x18]' }, { mn:'ret', ops:'' }];
        const backend = Object.create(app.backend);
        backend.fetchChunk = async () => ({ mn: insns.map(i => i.mn), ops: insns.map(i => i.ops) });
        showDebugger(Object.assign(Object.create(app), { backend }), app.codeRegion().vmAddr);
      });
      const sheet = page.locator('.sheet-debugger');
      const run = sheet.getByRole('button', { name:'最後まで実行', exact:true });
      await run.click();
      await sheet.getByText(/NULL .+0x18/).waitFor();
      await sheet.getByRole('button', { name:'ダミー領域を引数にセット (x2)', exact:true }).click();
      assert.equal(await sheet.getByLabel('x0', { exact:true }).inputValue(), '0');
      assert.match(await sheet.getByLabel('x2', { exact:true }).inputValue(), /^0x[1-9a-f]/);
      await run.click();
      await sheet.getByText(/関数が正常に終了/).waitFor();
    } finally { await close(); }
  });
  const { page, close } = await open(1440, 840);
  const start = await address(page, '_apply_damage');
  await go(page, '/code/' + start);
  await page.locator('.nt-title-name').filter({hasText: '_apply_damage'}).waitFor();
  await check('REG-TOOLBAR-GAP: Explain stays clear of Undo and the function title', async () => {
    for (const width of [1240, 1280, 1300, 1320, 1440]) {
      await page.setViewportSize({width, height:840});
      const gaps = await page.evaluate(() => {
        const rect = s => document.querySelector(s).getBoundingClientRect();
        const modes = rect('.addr-modes'), undo = rect('.ui-chrome-undo');
        return [modes.left - rect('.nt-title').right, undo.left - modes.right, undo.width, modes.width];
      });
      assert.ok(gaps.every(g => g > 0), width + ' ' + JSON.stringify(gaps));
    }
  });
  await page.setViewportSize({width:1440, height:840});
  await check('REG-PATCH-MARKS: active byte within an instruction marks its function and only its row', async () => {
    await page.evaluate(async () => {
      const a = window.__app, offset = 0x4ad;
      const [original] = new Uint8Array(await a.store.get('file').slice(offset, offset + 1).arrayBuffer());
      a.patches.add(BigInt(offset), [original], [original ^ 4]);
      a.store.set({ patches: a.patches.size });
    });
    await pseudocode(page, '_apply_damage');
    await page.locator('.ui-asm-row').first().waitFor();
    const badge = page.locator('.ui-workspace-head .ui-patch-marker');
    assert.equal(await badge.isVisible(), true);
    assert.deepEqual(await page.locator('.ui-asm-row.patched').evaluateAll(rows => rows.map(row => BigInt(row.dataset.address).toString(16))), ['1000004ac']);
    assert.ok(await page.locator('.ui-pseudocode-line.patched').count() > 0);
    // REG-PATCH-MARKS: growing one active patch crosses into the next
    // instruction without changing the active count. Stay on this tab.
    await page.evaluate(async () => {
      const a = window.__app, offset = 0x4ad;
      const bytes = new Uint8Array(await a.store.get('file').slice(offset, offset + 4).arrayBuffer());
      a.patches.add(BigInt(offset), bytes, bytes.map(b => b ^ 4));
    });
    await page.locator('.ui-asm-row.patched').nth(1).waitFor({timeout:5000});
    assert.deepEqual(await page.locator('.ui-asm-row.patched').evaluateAll(rows => rows.map(row => BigInt(row.dataset.address).toString(16))), ['1000004ac', '1000004b0']);
    await go(page, '/function/' + start + '/flow');
    await page.locator('.ui-graph-shell').waitFor();
    assert.equal(await badge.isVisible(), true);
    assert.equal(await page.locator('.g-title').filter({ hasText:'書き換え済み' }).count(), 1);
    await page.evaluate(() => {
      const a = window.__app;
      a.patches.setEnabled(0x4adn, false);
      a.store.set({ patches: a.patches.size });
    });
    await badge.waitFor({state:'detached'});
    await pseudocode(page, '_apply_damage');
    assert.equal(await badge.count(), 0);
    assert.equal(await page.locator('.ui-asm-row.patched').count(), 0);
  });
  await check('REG-TITLE-FILE: fallback to the file when no function owns the new address', async () => {
    await go(page, '/code/' + start);
    await page.locator('.nt-title-name').filter({hasText:'_apply_damage'}).waitFor();
    await page.evaluate(() => window.__app.openFile(new File([new Uint8Array(80)], 'second.raw')));
    await page.waitForFunction(() => document.querySelector('#tb-name').textContent === 'second.raw' && document.querySelector('.addr-fn').hidden);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('.nt-title-name').textContent(), 'second.raw');
  });
  await check('REG-X86-PATCH-MARKS: a byte in add does not mark the preceding two-byte mov', async () => {
    const { makeElf64Fixture } = await import('../universal-binary.mjs');
    const elf = makeElf64Fixture();
    elf.set([0x89, 0xf8, 0x01, 0xf0, 0xc3], 0x100); // mov eax,edi; add eax,esi; ret
    new DataView(elf.buffer).setBigUint64(0x1a0, 5n, true);
    await page.evaluate(async bytes => {
      const app = window.__app;
      await app.openFile(new File([new Uint8Array(bytes)], 'patch-width.elf'));
      await app.symbolsReady;
      await app.analysisResumeReady;
      app.patches.add(0x103n, [0xf0], [0xf0], { addr:0x401003n });
      app.store.set({ patches:app.patches.size });
    }, [...elf]);
    // The first projection must not wait for the assembly side pane.
    await page.evaluate(() => {
      const api = window.__app.analysisQueries;
      const instructions = api.instructions.bind(api);
      window.holdWidths = () => {
        const gate = Promise.withResolvers();
        window.releaseWidths = gate.resolve;
        window.widthReads = 0;
        window.widthSignal = null;
        api.instructions = async (...args) => {
          const result = await instructions(...args);
          const first = ++window.widthReads === 1;
          if (first) window.widthSignal = args[3].signal;
          const outcome = await gate.promise;
          if (first && outcome === 'reject') throw new Error('transient instruction lookup failure');
          return result;
        };
      };
      window.holdWidths();
    });
    await go(page, '/function/' + 0x401000 + '/pseudocode');
    try {
      await page.waitForFunction(() => window.widthReads > 0);
      await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
      assert.equal(await page.locator('.ui-asm-row.patched').count(), 0);
      assert.equal(await page.locator('.ui-pseudocode-line.patched').count(), 0);
    } finally {
      await page.evaluate(() => window.releaseWidths());
    }
    await page.locator('.ui-asm-row.patched').first().waitFor();
    assert.equal(await page.evaluate(() => window.widthReads), 1);
    assert.ok(await page.locator('.ui-pseudocode-line.patched').count() > 0);
    assert.deepEqual(await page.locator('.ui-asm-row.patched').evaluateAll(rows =>
      rows.map(row => BigInt(row.dataset.address))), [0x401002n]);
  });
  // REG-X86-PATCH-MARKS (#10217): a painted function still owns the
  // pending width lookup, and a failed lookup must not poison a reopened pane.
  const reopenWithWidthsHeld = async () => {
    await go(page, '/results');
    await page.locator('.ui-asm-pane').waitFor({ state: 'detached' });
    await page.evaluate(() => window.holdWidths());
    await go(page, '/function/' + 0x401000 + '/pseudocode');
    await page.waitForFunction(() => window.widthReads > 0);
    await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
  };
  await check('REG-X86-PATCH-MARKS: leaving pseudocode cancels the pending width lookup', async () => {
    await reopenWithWidthsHeld();
    try {
      await go(page, '/results');
      await page.locator('.ui-asm-pane').waitFor({ state: 'detached' });
      assert.equal(await page.evaluate(() => window.widthSignal.aborted), true);
    } finally {
      await page.evaluate(() => window.releaseWidths());
    }
  });
  await check('REG-X86-PATCH-MARKS: reopening assembly retries a rejected lookup and updates both panes', async () => {
    await reopenWithWidthsHeld();
    const pane = page.locator('.ui-asm-pane');
    // The pane starts loading in its first ResizeObserver callback. Fail
    // only after it has joined the request already made by pseudocode.
    await pane.evaluate(node => new Promise(resolve => {
      const observer = new ResizeObserver(() => {
        if (!node.offsetWidth) return;
        observer.disconnect();
        window.releaseWidths('reject');
        resolve();
      });
      observer.observe(node);
    }));
    const failure = pane.getByText('命令を表示できません');
    await failure.waitFor();
    await pane.getByRole('button', { name: 'アセンブリを隠す' }).click();
    await page.locator('.ui-asm-strip').click();
    await pane.locator('.ui-asm-row').first().or(failure).waitFor();
    assert.equal(await page.evaluate(() => window.widthReads), 2);
    assert.ok(await page.locator('.ui-pseudocode-line.patched').count() > 0);
    assert.deepEqual(await pane.locator('.ui-asm-row.patched').evaluateAll(rows =>
      rows.map(row => BigInt(row.dataset.address))), [0x401002n]);
  });
  await close();
}

/* What the reading screens look like once laid out (REG-CODE-EVEN-LINES,
   REG-EVIDENCE-LAYOUT, REG-WARNING-WALL, REG-OVERVIEW-WALL). */
async function readingScreens() {
  for (const [name, width, height] of [['phone', 390, 844], ['iPad', 820, 1180], ['desktop', 1440, 900]]) {
    const { page, errors, close } = await open(width, height);
    const fn = await address(page, '_apply_damage');
    await check(`${name}: REG-CODE-EVEN-LINES: a line of pseudo-C that can be pressed is as high as the others`, async () => {
      await pseudocode(page, '_apply_damage');
      const heights = await page.locator('.ui-pseudocode-line:not(.prelude)').evaluateAll((lines) => lines.map((n) => {
        const style = getComputedStyle(n);
        return [n.getAttribute('role') === 'button', parseFloat(style.minHeight), n.getBoundingClientRect().height, n.textContent.slice(0, 30)];
      }));
      const [pressable, plain] = [heights.filter(h => h[0]), heights.filter(h => !h[0])];
      assert.ok(pressable.length && plain.length, 'both kinds of line are on the screen');
      const one = Math.min(...plain.map(h => h[2]).filter(Boolean));
      assert.ok(pressable.every(h => h[1] >= 24), 'the target size stays');
      assert.ok(Math.min(...pressable.map(h => h[2])) <= one + 2, JSON.stringify(heights.slice(0, 8)));
    });
    await check(`${name}: REG-EVIDENCE-LAYOUT: evidence stands inside the margins and fits the screen`, async () => {
      await page.evaluate((addr) => {
        const app = window.__app;
        app.pinpointEvidence.record({ address:BigInt(addr), query:'HP', rank:1, score:37.849999999999994, binaryId:app.backend.binaryId ?? app.store.get('fileInfo').binaryId,
          sliceIndex:app.store.get('sliceIndex'), epoch:app.backend.gen, reasons:[{ kind:'calls-match', text:'有力候補「sub_1000255BC」を呼んでいる', hop:null }] });
      }, fn);
      await go(page, `/function/${fn}/evidence`);
      await page.locator('.ui-screen .ui-workspace-content .ui-card').first().waitFor();
      const box = await page.evaluate(() => {
        const host = document.querySelector('.ui-workspace-content'), rect = n => n.getBoundingClientRect();
        const rows = [...host.querySelectorAll('.ui-list-row')].map(rect);
        return { children:[...host.children].map(n => n.className), overflow:document.documentElement.scrollWidth - innerWidth,
          left:Math.min(...[...host.querySelectorAll('.ui-list-row-title, .ui-card-title')].map(n => rect(n).left + parseFloat(getComputedStyle(n).paddingLeft))) - rect(host).left,
          right:Math.max(...rows.map(r => r.right)), width:innerWidth, text:host.innerText };
      });
      assert.deepEqual(box.children, ['ui-stack']);
      assert.ok(box.left >= 12, `text starts ${box.left}px from the edge`);
      assert.ok(box.right <= box.width + 1 && box.overflow <= 1, JSON.stringify(box));
      assert.doesNotMatch(box.text, /calls-match|段数不明|37\.849/);
    });
    await check(`${name}: REG-OVERVIEW-WALL: the overview fits, and no unnamed row repeats its address`, async () => {
      await go(page, `/function/${fn}/overview`);
      await page.locator('.ui-overview').waitFor();
      const seen = await page.evaluate(() => ({ overflow:document.documentElement.scrollWidth - innerWidth,
        repeated:[...document.querySelectorAll('.ui-related .is-unnamed .ui-list-row-subtitle')].filter(n => /^0x/i.test(n.textContent)).length }));
      assert.ok(seen.overflow <= 1 && seen.repeated === 0, JSON.stringify(seen));
    });
    await check(`${name}: REG-WARNING-WALL: 193 skipped places take one line`, async () => {
      await go(page, '/settings'); // the function screens keep the warning out of the way of the code
      await page.evaluate(() => window.__app._renderIntegrityBanner({ warnings:Array.from({ length:193 },
        (_, i) => `Ignored Mach-O initializer offset at 0x${(0x1000 + i * 4).toString(16)} (raw 0x${i.toString(16)}): unmapped`) }));
      await page.locator('.integrity-banner-body > summary').click();
      const lines = await page.locator('.integrity-banner-detail > p').allInnerTexts();
      assert.equal(lines.length, 2, lines.join('|').slice(0, 200));
      assert.match(lines[1], /ほかに 192 件/);
      await page.locator('.integrity-banner-close').click();
    });
    await check(`${name}: the reading screens raise no page errors`, async () => assert.deepEqual(errors, []));
    await close();
  }
}

// The analysis has a wall-clock budget per function: give it the machine alone.
try { await reviewRegressions(); await findings(); await deviceOpen(); await readingScreens(); await Promise.all([columns(), narrower(), frame()]); await inspector(); await Promise.all([narrowFrame(), controls(), largeList()]); }
finally { await browser.close(); server.close(); }
console.log(`${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
