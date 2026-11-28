/*
 * Pseudo-C layout regression (phones, iPad mini, landscape, desktop).
 *
 * The code used to start at ~60% of the screen under stacked headers, with an
 * 8-button toolbar wrapping to 2-3 rows. This suite fails if the code starts
 * low, the toolbar wraps, the "More" menu leaves the viewport, the display
 * toggles stop working, Find stops accepting instruction addresses, or the
 * toolbar stops staying visible while the code scrolls.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
    const rows = await page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first().evaluate((bar) => new Set([...bar.children].filter((c) => c.getBoundingClientRect().height > 0).map((c) => { const r = c.getBoundingClientRect(); return Math.round((r.top + r.height / 2) / 24); })).size);
    check(`${name}: toolbar is a single row`, rows === 1, String(rows));
    check(`${name}: no horizontal page overflow`, await page.evaluate(() => document.body.scrollWidth - innerWidth <= 1));

    await page.getByRole('button', { name: /^(表示の切り替えと行への移動|Display options and go to line)$/ }).click();
    const panel = await page.locator('.ui-view-menu-panel').boundingBox();
    check(`${name}: More menu stays inside the viewport`, !!panel && panel.x >= 0 && panel.x + panel.width <= width + 1 && panel.y + panel.height <= height + 1, JSON.stringify(panel));
    const wrap = page.getByRole('button', { name: /^(折り返し|Wrap)$/ });
    check(`${name}: Wrap starts off`, await wrap.getAttribute('aria-pressed') === 'false');
    await wrap.click();
    check(`${name}: Wrap turns on and wraps the code`, await wrap.getAttribute('aria-pressed') === 'true' && await page.locator('.ui-pseudocode').evaluate((el) => el.classList.contains('wrap')));
    const clean = page.getByRole('button', { name: 'Clean View' });
    const before = await clean.getAttribute('aria-pressed');
    await clean.click();
    check(`${name}: Clean View toggles`, await clean.getAttribute('aria-pressed') !== before);
    await page.mouse.click(4, height - 80);
    check(`${name}: More menu closes on an outside tap`, await page.locator('.ui-view-menu-panel').evaluate((p) => p.hidden));

    const target = await page.evaluate((a) => '0x' + (BigInt(a) + 4n).toString(16), fn);
    await page.getByRole('button', { name: /^(検索|Find)$/ }).click();
    await page.locator('.ui-pseudocode-find-input').fill(target);
    await page.locator('.ui-pseudocode-find-input').press('Enter');
    await page.waitForTimeout(200);
    check(`${name}: Find accepts an instruction address`, await page.locator('.ui-pseudocode-line.selected').count() >= 1, target);

    await page.mouse.move(width / 2, height * 0.7);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(250);
    const bar = await page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first().boundingBox();
    check(`${name}: toolbar stays visible while the code scrolls`, !!bar && bar.y >= -1 && bar.y < height * 0.3, String(bar && Math.round(bar.y)));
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
