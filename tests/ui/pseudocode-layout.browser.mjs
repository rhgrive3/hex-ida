/*
 * Pseudo-C layout regression (phones, iPad mini, landscape, desktop).
 *
 * The code used to start at ~60% of the screen under stacked headers, with an
 * 8-button toolbar wrapping to 2-3 rows. This suite fails if the code starts
 * low, the toolbar wraps, the function "•••" menu leaves the viewport, the display
 * toggles stop working, Find stops accepting instruction addresses, or the
 * toolbar stops staying visible while the code scrolls.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isPhone, openFunctionMenu, openTitleMenu, titleItem } from './phone-shell.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BINARY = path.join(ROOT, 'benchmarks/public/codefuse-arm64/inputs/a4e4c352d4e684f01b41d1a21a4e83cbc9a24cc57165494df95babd438ee4641.bin');
const VIEWPORTS = [
  ['phone-small', 375, 667], ['phone', 393, 852], ['phone-landscape', 844, 390],
  ['ipad-mini', 744, 1133], ['ipad-mini-landscape', 1133, 744], ['ipad', 1024, 1366], ['desktop', 1440, 900],
];
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.wasm':'application/wasm', '.json':'application/json; charset=utf-8' };

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let failures = 0;
const check = (name, ok, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

const pw = await import('playwright').catch(() => null);
const lib = pw?.chromium ? pw : pw?.default;
if (!lib?.chromium) { console.error('playwright is required'); process.exit(1); }
// WebKit is what iPad / iPhone run; Chromium covers desktop. Each installed
// engine runs; at least one must.
const engines = [];
for (const engine of ['webkit', 'chromium']) {
  try { engines.push([engine, await lib[engine].launch()]); } catch { console.log(`note  ${engine} is not installed here`); }
}
if (!engines.length) { console.error('no browser engine could be launched'); process.exit(1); }
const server = await serve();
const url = `http://127.0.0.1:${server.address().port}/`;
for (const [engine, browser] of engines) {
try {
  for (const [vpName, width, height] of VIEWPORTS) {
    const name = `${engine}/${vpName}`;
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 1200 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 15000 });
    await page.setInputFiles('#file-input', BINARY);
    await page.waitForFunction(() => (window.__app?.symbols?.functionCount || 0) > 0, null, { timeout: 60000 });
    const fn = await page.evaluate(() => { const a = window.__app; const l = a.symbols.functionList(a.codeRegion(), 5000); return l[Math.floor(l.length / 2)].addr.toString(); });
    await page.evaluate((a) => window.__hexUi.router.navigate('/function/' + a + '/pseudocode'), fn);
    await page.waitForSelector('.ui-pseudocode-line:not(.prelude)', { timeout: 30000 });
    await page.waitForTimeout(300);

    const codeTop = await page.locator('.ui-pseudocode').evaluate((el) => el.getBoundingClientRect().top / innerHeight);
    check(`${name}: pseudocode starts in the upper part of the screen`, codeTop <= (height <= 480 ? 0.45 : 0.32), codeTop.toFixed(2));
    const bar = page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first();
    // A phone gives the row of buttons to the code: the title opens the same actions.
    const phone = await isPhone(page);
    if (phone) {
      check(`${name}: no toolbar row stands between the title and the code`, !await bar.isVisible() || (await bar.boundingBox()).height <= 1);
    } else {
      const rows = await bar.evaluate((node) => new Set([...node.children].filter((c) => c.getBoundingClientRect().height > 0).map((c) => { const r = c.getBoundingClientRect(); return Math.round((r.top + r.height / 2) / 24); })).size);
      check(`${name}: toolbar is a single row`, rows === 1, String(rows));
    }
    check(`${name}: no horizontal page overflow`, await page.evaluate(() => document.body.scrollWidth - innerWidth <= 1));

    // Display toggles live in the function "•••" menu under 「表示」 (one menu
    // instead of a second 「その他 ▾」 next to it).
    // #10108: checked display actions expose menuitemcheckbox, while
    // ordinary actions still expose menuitem. Check both state and glyph.
    const menuItem = (re) => page.locator('.menu').getByRole('menuitemcheckbox', { name: re });
    await openFunctionMenu(page);
    const panel = await page.locator('.menu').boundingBox();
    check(`${name}: More menu stays inside the viewport`, !!panel && panel.x >= 0 && panel.x + panel.width <= width + 1 && panel.y + panel.height <= height + 1, JSON.stringify(panel));
    check(`${name}: Wrap starts off`, !/^✓/.test((await menuItem(/折り返し|Wrap/).textContent()).trim()));
    await menuItem(/折り返し|Wrap/).click();
    check(`${name}: Wrap turns on and wraps the code`, await page.locator('.ui-pseudocode').evaluate((el) => el.classList.contains('wrap')));
    await openFunctionMenu(page);
    check(`${name}: Wrap reports its checked state`, await menuItem(/折り返し|Wrap/).getAttribute('aria-checked') === 'true');
    const cleanBefore = /^✓/.test((await menuItem(/整形表示|Clean View/).textContent()).trim());
    await menuItem(/整形表示|Clean View/).click();
    await openFunctionMenu(page);
    check(`${name}: Clean View toggles`, /^✓/.test((await menuItem(/整形表示|Clean View/).textContent()).trim()) !== cleanBefore);
    check(`${name}: Clean View reports the new state`, await menuItem(/整形表示|Clean View/).getAttribute('aria-checked') === String(!cleanBefore));
    await page.mouse.click(4, height - 80);
    check(`${name}: More menu closes on an outside tap`, await page.locator('.menu').count() === 0);

    const target = await page.evaluate((a) => '0x' + (BigInt(a) + 4n).toString(16), fn);
    if (phone) { await openTitleMenu(page); await titleItem(page, /^(関数内を検索|Find in function)$/).click(); }
    else await page.getByRole('button', { name: /^(検索|Find)$/ }).click();
    // REG-READER-FIND: redraw replaces every row. A cached match on the
    // previous DOM cannot highlight or navigate the corresponding new row.
    const input = page.locator('.ui-pseudocode-find-input');
    await input.fill(';');
    await openFunctionMenu(page);
    await menuItem(/JS風に読む|JS-style view/).click();
    check(`${name}: reading mode is explained`, phone
      ? await page.locator('.nt-ins-note').isVisible() && (await page.locator('.nt-ins-note').innerText()).length > 20
      : await page.locator('.ui-reading-hint').isVisible());
    check(`${name}: open find follows the new rows`, await page.locator('.ui-pseudocode-line.ui-find-active').count() === 1);
    await input.fill('memory.read');
    await openFunctionMenu(page);
    await menuItem(/JS風に読む|JS-style view/).click();
    check(`${name}: C view drops JS-only matches`, await page.locator('.ui-pseudocode-find-count').textContent() === '0/0');
    await page.locator('.ui-pseudocode-find-input').fill(target);
    await page.locator('.ui-pseudocode-find-input').press('Enter');
    await page.waitForTimeout(200);
    check(`${name}: Find accepts an instruction address`, await page.locator('.ui-pseudocode-line.selected').count() >= 1, target);

    await page.mouse.move(width / 2, height * 0.7);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(250);
    const held = await (phone ? page.locator('.nt-title') : bar).boundingBox();
    check(`${name}: toolbar stays visible while the code scrolls`, !!held && held.y >= -1 && held.y < height * 0.3, String(held && Math.round(held.y)));
    check(`${name}: no page errors`, errors.length === 0, errors.join(' | ').slice(0, 200));
    await page.close();
  }
} finally {
  await browser.close();
}
}
server.close();
console.log(`${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
