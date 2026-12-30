/* Scratch: use the app the way a reader does, and keep what was on the screen. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright';
import { openSourceList, openTitleMenu, titleItem, openFunctionMenu, isPhone } from './phone-shell.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const OUT = '/tmp/use'; fs.mkdirSync(OUT, { recursive: true });
const VIEW = (process.env.VIEW || 'desktop').replace('-webkit', ''); const WEBKIT = /webkit/.test(process.env.VIEW || '');
const [width, height] = { desktop: [1440, 900], phone: [393, 852], tablet: [820, 1180] }[VIEW];
const wideMode = VIEW === 'desktop';
const browser = await (WEBKIT ? webkit.launch() : chromium.launch({ args: ['--no-sandbox'] }));
const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo', hasTouch: !wideMode, acceptDownloads: true });
const page = await context.newPage();
page.setDefaultTimeout(12000);
page.on('pageerror', (e) => console.log('  PAGEERROR ' + e.message.slice(0, 300)));
page.on('console', (m) => { if (m.type() === 'error') console.log('  console.error ' + m.text().slice(0, 240)); });
page.on('download', async (d) => { const f = `${OUT}/dl-${d.suggestedFilename()}`; await d.saveAs(f); console.log(`  DOWNLOAD ${d.suggestedFilename()} ${fs.statSync(f).size}`); });
let n = 0;
const shot = async (name) => {
  const base = `${OUT}/${String(n).padStart(2, '0')}-${name}`;
  await page.screenshot({ path: base + '.jpg', type: 'jpeg', quality: 60 }).catch(() => {});
  const text = await page.locator('body').ariaSnapshot({ timeout: 20000 }).catch((e) => 'SNAP ' + e.message);
  fs.writeFileSync(base + '.txt', page.url() + '\n' + text);
};
async function step(name, run, wait = 700) {
  n++;
  const t = Date.now();
  let note = 'ok';
  try { const r = await run(); if (r !== undefined) note = 'ok ' + JSON.stringify(r); } catch (e) { note = 'MISS ' + String(e.message).split('\n').slice(0, 3).join(' | ').slice(0, 300); }
  const took = Date.now() - t;
  await page.waitForTimeout(wait);
  const toast = await page.locator('.toast').allInnerTexts().catch(() => []);
  await shot(name);
  console.log(`${String(n).padStart(2, '0')} ${name} ${took}ms ${note} ${toast.length ? 'TOAST ' + JSON.stringify(toast) : ''} @${page.url().split('#')[1] || ''}`);
}
const press = (role, name, opt = {}) => page.getByRole(role, { name, ...opt }).filter({ visible: true }).first().click();
const nav = async (name) => { await openSourceList(page); await page.locator('.ui-bottom-nav').getByRole('button', { name }).click(); };
const tab = async (name) => { if (await isPhone(page)) { await openTitleMenu(page); await titleItem(page, name).first().click(); } else await page.getByRole('tab', { name }).first().click(); };
const omni = async (text, enter = true) => {
  const box = page.getByRole('searchbox', { name: '検索と移動' }).filter({ visible: true });
  if (!await box.count()) await page.locator('.ui-global-command').first().click();
  const b = page.getByRole('searchbox', { name: '検索と移動' }).filter({ visible: true }).first();
  await b.click(); await b.fill(''); await b.pressSequentially(text, { delay: 25 });
  await page.waitForTimeout(900);
  if (enter) await b.press('Enter');
};
const esc = () => page.keyboard.press('Escape');
const fnUrl = (addr, v) => page.evaluate(([a, w]) => window.__hexUi.router.navigate(`/function/${BigInt(a)}/${w}`), [addr, v]);

await step('start', async () => { await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction(() => !!window.__hexUi); });
await step('open-file', async () => { await page.setInputFiles('#file-input', '/tmp/bainary-test'); await page.waitForFunction(() => /bainary/.test(window.__app.store.get('fileInfo')?.name || '')); });
const report = () => page.evaluate(() => ({ report: !!window.__app.autoReport?.report, pinned: window.__app.autoReport?.report?.pinned?.length, staged: window.__app.getAutoAnalysisState?.()?.staged?.status, running: !!window.__app.getAutoAnalysisState?.()?.staged?.overviewRunning }));
await step('indexed', async () => { await page.waitForFunction(() => ['done', 'error'].includes(window.__app.getAutoAnalysisState?.()?.staged?.status) && !!window.__app.autoReport?.report, null, { timeout: 300000 }); return report(); });
const flowSeen = () => page.evaluate(() => { const g = document.querySelector('.ui-graph-host .graphwrap'); if (!g) return null; const b = g.getBoundingClientRect(), t = g.querySelector('.graph-tools').getBoundingClientRect(), f = g.querySelector('.g-line'), l = f.getBoundingClientRect(); return { zoom: g.querySelector('.graph-tools button:nth-child(2)').textContent, blocks: g.querySelectorAll('.g-node').length, linePx: Math.round(l.height * 10) / 10, firstShown: l.left >= b.left && l.top >= b.top && l.bottom <= t.top, first: f.textContent, scroll: [Math.round(g.scrollLeft), Math.round(g.scrollTop)] }; });
await step('flow-big', async () => { await fnUrl('0x1001A5384', 'flow'); await page.locator('.ui-graph-host .g-line').first().waitFor({ timeout: 60000 }); await page.waitForTimeout(1500); return flowSeen(); });
await step('flow-big-turn', async () => { const v = page.viewportSize(); await page.setViewportSize({ width: Math.max(500, v.width - 200), height: v.height }); await page.waitForTimeout(700); const r = await flowSeen(); await page.setViewportSize(v); await page.waitForTimeout(700); return [r, await flowSeen()]; });
await step('flow-big-whole', async () => { await page.locator('.ui-graph-host .graph-tools button').nth(3).click(); await page.waitForTimeout(500); return flowSeen(); });
await step('flow-again', async () => { await fnUrl('0x1001A5384', 'overview'); await page.waitForTimeout(800); await fnUrl('0x1001A5384', 'flow'); await page.waitForTimeout(2000); return flowSeen(); });
await step('flow-entry', async () => { await page.locator('.ui-graph-host .graph-tools button').nth(4).click(); await page.waitForTimeout(500); return flowSeen(); });
await step('flow-mid', async () => { await fnUrl('0x100004A54', 'flow'); await page.waitForTimeout(3000); return flowSeen(); });
await step('flow-small', async () => { await fnUrl('0x100004000', 'flow'); await page.waitForTimeout(3000); return flowSeen(); });
await step('calls-graph', async () => { await fnUrl('0x1001A5384', 'calls'); await page.waitForTimeout(2500); return page.evaluate(() => document.querySelector('.ui-graph-shell .graph-tools button:nth-child(2)')?.textContent); });
const { execFileSync } = await import('node:child_process');
execFileSync('tar', ['czf', '/tmp/use.tgz', '-C', '/tmp', 'use']);
const b64 = fs.readFileSync('/tmp/use.tgz').toString('base64');
for (let i = 0; i < b64.length; i += 4000) console.log('B64 ' + b64.slice(i, i + 4000));
await browser.close(); server.close();
