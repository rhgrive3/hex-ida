/*
 * From an answer to a saved edit, on a phone, with the built-in sample.
 *
 * REG-ANSWER-PATCH-SITE: Patch on the answer opened the function start.
 * REG-PATCH-HAZARDS: an edit that breaks the stack was staged with one Enter.
 * REG-INLINE-DRAFT: a tap elsewhere dropped the typed text silently.
 * REG-PATCH-PARKED: undo switched a switched-off edit on, so it was exported.
 * REG-PSEUDO-PHONE-REVEAL: `?addr=` left the selected line off screen.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { serve } from '../ai-ui-support.mjs';

const FN = 0x100000490n, SUB = 0x1000004a8n, STORE = 0x1000004acn;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
const server = await serve();
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'ja-JP' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.evaluate(async () => {
    const app = window.__app;
    await app.openSample();
    await app.symbolsReady;
    await app.ensureFunctions(app.codeRegion());
  });
  const code = (addr) => page.evaluate((a) => window.__hexUi.router.navigate('/code/' + a), String(addr));
  const staged = () => page.evaluate(() => window.__app.patches.listAll().map((p) => [Number(p.addr & 0xfffn), p.text, p.enabled]));
  const input = page.locator('.inline-patch-input');
  const select = async (addr) => {
    await code(addr);
    await page.waitForFunction((a) => window.__app.viewer.rowAddress(window.__app.viewer.selectedRow) === BigInt(a), String(addr));
  };
  const inline = async (addr) => {
    await select(addr);
    await page.locator('.nt-ins-action[data-action="patch"]').tap();
    await input.waitFor();
  };

  // The answer names the write, and its Patch button opens there.
  await page.evaluate(async ([fn, site]) => {
    const { showCandidates } = await import('/js/ui/panels/investigation.js');
    const { investigationServiceFor } = await import('/js/analysis/investigation-service.js');
    const app = window.__app;
    const detail = { site: BigInt(site), adds: false, subtracts: true, assigns: false, answers: true };
    investigationServiceFor(app).investigate = async () => ({
      completeness: { complete: true, reasons: [] }, context: {},
      ranked: { candidates: [{ addr: BigInt(fn), score: 48, reasons: [{ code: 'value-form', points: 30, detail }] }] },
      pin: { kind: 'function', verdict: 'likely', top: { kind: 'function', addr: BigInt(fn), evidence: [{ code: 'fn-value-form', lr: 1.6, id: false, detail }] } },
    });
    showCandidates(app, { id: 'hp', ja: 'HP', en: 'HP' });
  }, [String(FN), String(STORE)]);
  const answer = page.locator('.answer-summary');
  await answer.waitFor();
  assert.match(await answer.innerText(), /値を扱う命令: 0x1000004AC/);
  await answer.getByRole('button', { name: '書き換える', exact: true }).tap();
  const studio = page.locator('.patch-studio').last();
  await studio.locator('.patch-src').waitFor();
  assert.match(await studio.locator('.patch-where').innerText(), /0x1000004AC/);
  assert.match(await studio.locator('.bigval').first().innerText(), /^str w8/);
  assert.doesNotMatch(await studio.innerText(), /常に true/, 'a constant return only fits at the start of a function');
  // The calculation is one tap away, and the way back is offered there.
  await studio.locator('.patch-related').getByText('値を計算する命令').tap();
  await page.locator('.patch-where', { hasText: '0x1000004A8' }).waitFor();
  assert.match(await page.locator('.patch-related').last().innerText(), /値を書き込む命令[\s\S]*0x1000004AC/);
  await page.evaluate(async () => { (await import('/js/ui.js')).closeAllSheets(); });

  // An ordinary edit takes one step.
  await inline(SUB);
  await input.fill('nop');
  await page.getByRole('button', { name: '登録', exact: true }).tap();
  await page.waitForFunction(() => window.__app.patches.size === 1);
  assert.deepEqual(await staged(), [[0x4a8, 'nop', true]]);
  await page.keyboard.press('Escape');

  // Removing the frame needs a second yes, and changing the text takes it back.
  await inline(FN);
  await input.fill('nop');
  await input.press('Enter');
  const again = page.getByRole('button', { name: 'それでも書き換える' });
  await again.waitFor();
  assert.match(await page.locator('.inline-patch-hint').innerText(), /スタックポインタ/);
  assert.equal((await staged()).length, 1);
  await input.fill('mov w1, #999999');
  assert.equal(await again.count(), 0);
  await input.press('Enter');
  await again.waitFor();
  assert.match(await page.locator('.inline-patch-hint').innerText(), /まだ登録していません[\s\S]*mov x29, sp/);
  assert.equal((await staged()).length, 1);
  await input.press('Enter');
  await page.waitForFunction(() => window.__app.patches.size === 2);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__app.undoEdit());

  // PR #10261, comment 5094964314: without function bounds only the staging step
  // reads all replaced bytes. Its reason was dropped, and the next Enter patched.
  const before = await staged();
  await select(SUB);
  await select(FN);
  await page.evaluate(() => {
    const { symbols } = window.__app;
    for (const name of ['functionAt', 'functionStartAt']) symbols[name] = () => null;
  });
  await page.locator('.nt-ins-action[data-action="patch"]').tap();
  await input.waitFor();
  await input.fill('nop; nop');
  assert.doesNotMatch(await page.locator('.inline-patch-hint').innerText(), /スタックポインタ/, 'the condition this guards');
  await input.press('Enter');
  await again.waitFor();
  assert.match(await page.locator('.inline-patch-hint').innerText(), /まだ登録していません[\s\S]*スタックポインタ/);
  assert.deepEqual(await staged(), before);
  await input.fill('add x0, x0, #1; nop');
  assert.doesNotMatch(await page.locator('.inline-patch-hint').innerText(), /スタックポインタ/, 'a new text is judged again');
  await input.press('Escape');
  await input.waitFor({ state: 'detached' });
  await page.evaluate(() => { for (const name of ['functionAt', 'functionStartAt']) delete window.__app.symbols[name]; });

  // The full editor asks as well, for typed text and for one-tap edits.
  await page.evaluate(async (a) => (await import('/js/tools.js')).showPatchEditor(window.__app, BigInt(a), null), String(FN));
  await page.getByText('この命令を何もしない（nop）にする').tap();
  const dialog = page.getByRole('alertdialog');
  assert.match(await dialog.innerText(), /スタックポインタ/);
  await dialog.getByRole('button', { name: 'キャンセル' }).tap();
  assert.equal((await staged()).length, 1);
  await page.evaluate(async () => { (await import('/js/ui.js')).closeAllSheets(); });

  // Typed text survives a tap elsewhere.
  await inline(STORE);
  await input.fill('str wzr, [x0, #0x20]');
  await input.evaluate((el) => el.blur());
  await input.waitFor({ state: 'detached' });
  await page.locator('.toast').getByRole('button', { name: '続ける' }).tap();
  await input.waitFor();
  assert.equal(await input.inputValue(), 'str wzr, [x0, #0x20]');
  await input.press('Escape');
  await input.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.toast').getByRole('button', { name: '続ける' }).count(), 0, 'Esc is a decision');

  // A switched-off edit stays switched off through replace + undo, and remove + undo.
  const parked = [[0x4a8, 'nop', false]];
  await page.evaluate(() => window.__app.patches.setEnabled(window.__app.patches.list()[0].offset, false));
  await inline(SUB);
  await input.fill('add w8, w8, w9');
  await input.press('Enter');
  await page.waitForFunction(() => window.__app.patches.size === 1);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__app.undoEdit());
  assert.deepEqual(await staged(), parked);
  await page.evaluate(() => window.__app.redoEdit());
  assert.deepEqual(await staged(), [[0x4a8, 'add w8, w8, w9', true]]);

  // The saved file differs in exactly these four bytes, and says it needs signing.
  await page.evaluate(async () => (await import('/js/tools.js')).showPatches(window.__app));
  const download = page.waitForEvent('download');
  await page.locator('.patch-manager').getByRole('button', { name: '書き換えた' }).first().tap();
  const saved = await readFile(await (await download).path());
  assert.match(await page.locator('.toast', { hasText: '保存しました' }).innerText(), /再署名/);
  const original = Buffer.from(await page.evaluate(async () => [...new Uint8Array(await window.__app.store.get('file').arrayBuffer())]));
  assert.equal(saved.length, original.length);
  const changed = [...saved.keys()].filter((i) => saved[i] !== original[i]);
  const offset = await page.evaluate(() => Number(window.__app.patches.list()[0].offset));
  assert.ok(changed.length > 0 && changed.every((i) => i >= offset && i < offset + 4), changed.join());
  assert.equal(saved.readUInt32LE(offset), 0x0b090108, 'add w8, w8, w9');
  await page.evaluate(async () => { (await import('/js/ui.js')).closeAllSheets(); });

  // A pseudocode link to an instruction brings its line onto the screen, and a tap leaves the page alone.
  await page.setViewportSize({ width: 390, height: 460 });
  await page.evaluate(([fn, at]) => window.__hexUi.router.navigate(`/function/${fn}/pseudocode?addr=${at}`), [String(FN), String(STORE)]);
  const line = page.locator('.ui-pseudocode-line.selected');
  await line.waitFor();
  await page.waitForFunction(() => {
    const row = document.querySelector('.ui-pseudocode-line.selected').getBoundingClientRect();
    const host = document.querySelector('.ui-route-host').getBoundingClientRect();
    return row.top >= host.top - 1 && row.bottom <= host.bottom + 1;
  });

  assert.deepEqual(errors, []);
  console.log('ok  answer to saved edit on a phone');
} finally { await browser.close(); server.close(); }
