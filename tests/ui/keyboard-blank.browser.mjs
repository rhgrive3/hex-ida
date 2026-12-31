/*
 * The on-screen keyboard (iPad and phone).
 *
 * REG-KEYBOARD-BLANK: typing in 「関数を絞り込む」 on an iPad left a pure white
 * area over the lower half of the window. The app box was made as high as the
 * visible part, and Safari shows what is below it (the empty page) while the
 * keyboard slides and when it pans. Expected: the window is painted down to
 * the last pixel, nothing beside the sidebar moves, and what the filter finds
 * stands above the keyboard.
 *
 * Playwright has no keyboard, so its effect on visualViewport is simulated:
 * the height shrinks and, as in Safari, offsetTop may grow.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSourceList } from './phone-shell.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json; charset=utf-8' };
const FILTER = '.ui-function-filter';

const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
const pw = await import('playwright');
const lib = pw.chromium ? pw : pw.default;
const engines = [];
for (const engine of ['webkit', 'chromium']) {
  try { engines.push([engine, await lib[engine].launch()]); } catch { console.log(`note  ${engine} is not installed here`); }
}
if (!engines.length) { console.error('no browser engine could be launched'); process.exit(1); }

let failures = 0;
const check = async (name, run) => {
  try { await run(); console.log('ok    ' + name); } catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 6).join(' ')}`); }
};

const SIZES = [
  { name: 'iPad landscape', width: 1180, height: 820, keyboard: 400, wide: true },
  { name: 'iPad portrait', width: 820, height: 1180, keyboard: 380, wide: true },
  { name: 'phone', width: 393, height: 852, keyboard: 336, wide: false },
  { name: 'phone landscape', width: 844, height: 390, keyboard: 190, wide: false },
];

const keyboard = async (page, height, offsetTop = 0, scale = 1) => {
  await page.evaluate(({ height, offsetTop, scale }) => {
    const viewport = window.visualViewport;
    const value = (v) => ({ configurable: true, value: v });
    Object.defineProperties(viewport, { height: value(height), offsetTop: value(offsetTop), scale: value(scale) });
    viewport.dispatchEvent(new Event('resize'));
    viewport.dispatchEvent(new Event('scroll'));
  }, { height, offsetTop, scale });
  await page.waitForTimeout(80);
};
const noKeyboard = async (page) => {
  await page.evaluate(() => {
    for (const key of ['height', 'offsetTop', 'scale']) delete window.visualViewport[key];
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await page.waitForTimeout(80);
};
/** Places of the lower part of the window where only the empty page is. */
const emptyPlaces = (page, from) => page.evaluate((from) => {
  const found = [];
  for (let y = Math.max(0, from); y < innerHeight; y += 12) for (const x of [4, innerWidth * .3, innerWidth / 2, innerWidth - 4]) {
    const node = document.elementFromPoint(x, y);
    if (!node || node === document.body || node === document.documentElement) found.push(`${Math.round(x)},${y}`);
  }
  return found;
}, from);
const boxes = (page) => page.evaluate(() => Object.fromEntries(['.app', '.ui-product-chrome', '.viewwrap', '.addrbar', '.nt-source', '.nt-source .ui-bottom-nav', '.ui-function-list', '.ui-function-filter']
  .map((selector) => { const box = document.querySelector(selector)?.getBoundingClientRect(); return [selector, box && [box.x, box.y, box.width, box.height].map(Math.round)]; })));

async function open(browser, size, colorScheme) {
  const context = await browser.newContext({ viewport: { width: size.width, height: size.height }, hasTouch: true, locale: 'ja-JP', colorScheme });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => {});
  await page.evaluate(async () => {
    const app = window.__app;
    await app.openSample();
    await app.symbolsReady;
    await app.ensureFunctions(app.codeRegion());
    window.__hexUi.router.navigate('/code');
  });
  await page.waitForTimeout(600);
  await openSourceList(page);
  await page.locator('.ui-function-list-row').first().waitFor();
  // The pixels beside the sidebar are compared: background work, which writes its counts there, has to be over.
  await page.waitForFunction(() => document.querySelector('.auto-hud')?.dataset.state === 'done');
  return { page, close: () => context.close() };
}

for (const [engine, browser] of engines) for (const size of SIZES) for (const theme of /** @type {const} */ (['light', 'dark'])) {
  const name = `${engine} ${size.name} ${theme}`;
  const { page, close } = await open(browser, size, theme);
  const visible = size.height - size.keyboard;
  const content = { x: size.wide ? 260 : 0, y: 60, width: size.wide ? size.width - 260 : size.width, height: size.height - 60 };
  try {
    const before = await boxes(page);
    const painted = size.wide ? await page.screenshot({ clip: content }) : null;
    await page.locator(FILTER).focus();
    await keyboard(page, visible);

    await check(`${name}: REG-KEYBOARD-BLANK: the window is there down to the last pixel`, async () => {
      assert.deepEqual(await emptyPlaces(page, 0), []);
      // What shows if Safari uncovers the page itself: the colour of the window.
      const colours = await page.evaluate(() => [document.documentElement, document.body].map((node) => getComputedStyle(node).backgroundColor));
      const [r, g, b] = colours[0].match(/[\d.]+/g).map(Number);
      assert.equal(colours[0], colours[1]);
      assert.equal(r + g + b < 200, theme === 'dark', colours[0]);
    });
    if (size.wide) await check(`${name}: nothing beside the sidebar changes by a pixel`, async () => {
      const now = await boxes(page);
      for (const part of ['.app', '.ui-product-chrome', '.viewwrap', '.addrbar']) assert.deepEqual(now[part], before[part], part);
      assert.ok((await page.screenshot({ clip: content })).equals(painted), 'the content was painted differently');
    });
    await check(`${name}: the field and what it finds are above the keyboard`, async () => {
      await page.locator(FILTER).fill('a');
      await page.waitForFunction(() => document.querySelector('.ui-function-list-body')?.getAttribute('data-query') === 'a');
      // The rule that slid the former bottom bar away also stopped the places here.
      assert.equal(await page.locator('.nt-source .ui-bottom-nav').evaluate((node) => getComputedStyle(node).pointerEvents), 'auto');
      const seen = await page.evaluate((limit) => {
        const above = (node) => { const box = node.getBoundingClientRect(); return box.height > 0 && box.top >= 0 && box.bottom <= limit && node.contains(document.elementFromPoint(box.x + 20, box.y + box.height / 2)); };
        return { field: above(document.querySelector('.ui-function-filter')), rows: [...document.querySelectorAll('.ui-function-list-row')].filter(above).length };
      }, visible);
      assert.equal(seen.field, true);
      assert.ok(seen.rows >= (size.height < 500 ? 2 : 4), `${seen.rows} rows`);
      await page.locator(FILTER).fill('');
    });
    await check(`${name}: REG-KEYBOARD-PAN: panned by Safari, the window follows and stays painted`, async () => {
      const by = Math.min(size.keyboard, size.keyboard - 30);
      await keyboard(page, visible, by);
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains('ui-keyboard-open')), true);
      assert.deepEqual(await emptyPlaces(page, by), []);
      const now = await boxes(page);
      assert.equal(now['.ui-product-chrome'][1], before['.ui-product-chrome'][1] + by, 'the toolbar stands at the top of what is visible');
      const field = now[FILTER];
      assert.ok(field[1] >= by && field[1] + field[3] <= by + visible, `the field is at ${field[1]}`);
    });
    await check(`${name}: closing the keyboard puts everything back`, async () => {
      await page.evaluate(() => /** @type {HTMLElement} */ (document.activeElement).blur());
      await noKeyboard(page);
      assert.deepEqual(await boxes(page), before);
    });
    if (theme === 'light') {
      await check(`${name}: REG-KEYBOARD-PINCH: zooming in is not a keyboard`, async () => {
        await keyboard(page, size.height / 2, 90, 2);
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('ui-keyboard-open')), false);
        assert.deepEqual(await boxes(page), before);
        await noKeyboard(page);
      });
      await check(`${name}: turned over with the keyboard up, the window fits again`, async () => {
        await page.locator(FILTER).focus();
        await keyboard(page, visible);
        await page.evaluate(() => { for (const key of ['height', 'offsetTop', 'scale']) delete window.visualViewport[key]; });
        await page.setViewportSize({ width: size.height, height: size.width });
        await page.waitForTimeout(400);
        assert.deepEqual((await boxes(page))['.app'], [0, 0, size.height, size.width]);
        assert.deepEqual(await emptyPlaces(page, 0), []);
      });
    }
  } catch (error) { failures++; console.log(`FAIL  ${name} — ${error.message}`); } finally { await close(); }
}
for (const [, browser] of engines) await browser.close();
server.close();
console.log(failures ? `${failures} failure(s)` : 'keyboard: PASS');
process.exit(failures ? 1 : 0);
