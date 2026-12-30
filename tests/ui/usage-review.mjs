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
const seen = () => page.evaluate(() => {
  const lum = (c) => { const v = (c.match(/[\d.]+/g) || []).slice(0, 3).map((x) => { x /= 255; return x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4; }); return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]; };
  const host = document.querySelector('.ui-route-host'); const box = host.getBoundingClientRect();
  return [...document.querySelectorAll('.ui-pseudocode-line.selected')].slice(0, 3).map((n) => {
    const r = n.getBoundingClientRect(), cs = getComputedStyle(n), a = lum(cs.color), b = lum(cs.backgroundColor);
    return { cls: n.className, top: Math.round(r.top), bottom: Math.round(r.bottom), hostBottom: Math.round(box.bottom), color: cs.color, bg: cs.backgroundColor, contrast: +((Math.max(a, b) + .05) / (Math.min(a, b) + .05)).toFixed(2) };
  });
});
for (const goal of ['所持金・コイン', 'レベル・経験値', 'スコア', 'メダル']) {
  await step('fresh-' + goal, async () => { await nav('結果'); await press('button', goal + 'のコードを開く'); await page.locator('.ui-pseudocode-line.selected').first().waitFor({ state: 'attached' }); await page.waitForTimeout(2500); return seen(); });
}
const ask = async (q) => {
  for (let i = 0; i < 3; i++) await esc();
  await nav('調べる');
  const box = page.locator('.ui-route-host').getByRole('textbox').or(page.locator('.ui-route-host').getByRole('searchbox')).filter({ visible: true }).first();
  await box.fill(q); await box.press('Enter'); await page.waitForTimeout(400);
  await page.waitForFunction(() => { const s = [...document.querySelectorAll('.sheet:not(.parked)')].at(-1); return s && !/キャンセル/.test(s.innerText); }, null, { timeout: 120000 });
};
await step('goal-open', async () => { await ask('コインを増やす'); await page.locator('.sheet:not(.parked)').last().getByRole('button', { name: /sub_1001A5384/ }).first().click(); }, 3000);
await step('goal-jump', async () => press('button', /該当箇所へ移動/), 1200);
await step('goal-tap-line', async () => { await page.locator('.ui-pseudocode-line').filter({ hasText: /sub_1001A5E90/ }).first().locator('.ui-code-ln, [class*=num], span').first().click({ position: { x: 3, y: 3 } }).catch(() => {}); if (!await page.locator('.ui-pseudocode-line.selected').count()) await page.locator('.ui-pseudocode-line').filter({ hasText: /sub_1001A5E90/ }).first().click({ position: { x: 20, y: 5 } }); await page.waitForTimeout(500); return seen(); });
await step('goal-tap-dark', async () => { await page.emulateMedia({ colorScheme: 'dark' }); await page.waitForTimeout(400); const r = await seen(); return r; });
await page.emulateMedia({ colorScheme: 'light' });
await step('goal-results-code', async () => { await nav('結果'); await press('button', '所持金・コインのコードを開く'); await page.waitForTimeout(3000); return seen(); });
const status = async () => ({ ...(await report()), note: (await page.locator('.ui-route-host .ui-partial-note').first().innerText().catch(() => '')).slice(0, 60), rows: await page.locator('.ui-route-host .ui-finding-row, .ui-route-host .ui-list-row').count(), empty: await page.getByText('全体解析の結果はまだありません').count() });
await step('assembly-pane', async () => page.evaluate(() => { const r = document.querySelector('.ui-asm-row.selected'); const h = document.querySelector('.ui-asm-body')?.getBoundingClientRect(); const b = r?.getBoundingClientRect(); return r ? { text: r.textContent.slice(0, 30), top: Math.round(b.top), pane: [Math.round(h.top), Math.round(h.bottom)] } : null; }));
await step('comment', async () => { await page.evaluate(() => { window.__app.notes.setComment ? window.__app.notes.setComment(0x1001A5AD8n, 'ここ') : window.__app.setComment?.(0x1001A5AD8n, 'ここ'); }); await nav('結果'); await page.waitForTimeout(1500); return status(); });
await step('rename', async () => { await fnUrl('0x1001A5384', 'overview'); await page.waitForTimeout(1500); await page.evaluate(() => document.activeElement?.blur?.()); await page.keyboard.press('n'); const i = page.locator('.sheet:not(.parked) input, .dialog input').filter({ visible: true }).first(); await i.waitFor({ timeout: 6000 }); await i.fill('addCoin'); await i.press('Enter'); await page.waitForTimeout(1500); return page.evaluate(() => window.__app.symbols.nameAt(0x1001A5384n)); });
await step('rename-results', async () => { await nav('結果'); await page.waitForTimeout(1500); return status(); });
await step('rename-undo-results', async () => { await page.evaluate(() => window.__app.undoEdit()); await nav('コード'); await nav('結果'); await page.waitForTimeout(1500); return status(); });
await step('patch', async () => { await page.evaluate(() => { window.__hexUi.router.navigate('/code/' + 0x1001A5AD8n); }); await page.waitForTimeout(1500); await page.locator('.nt-ins-action[data-action="patch"]').filter({ visible: true }).first().click(); const i = page.locator('.inline-patch-input'); await i.waitFor(); await i.fill('mvo w0, #1'); await i.press('Enter'); await page.waitForTimeout(600); });
await step('patch-nop', async () => { const i = page.locator('.inline-patch-input'); await i.fill('nop'); await i.press('Enter'); await page.waitForTimeout(500); await esc(); await page.waitForTimeout(1500); return report(); });
await step('patch-results', async () => { await nav('結果'); await page.waitForTimeout(1500); return status(); });
await step('patch-finding', async () => { await page.evaluate(() => window.__hexUi.router.navigate('/finding/claim-2')); await page.waitForTimeout(1200); });
await step('patch-undo-results', async () => { await page.evaluate(() => window.__app.undoEdit()); await page.waitForTimeout(500); await nav('結果'); await page.waitForTimeout(1500); return status(); });
await page.evaluate(async () => { const m = await import('/js/analysis/investigation-service.js'); const v = m.investigationServiceFor(window.__app); const old = v.overview.bind(v); window.__ov = []; v.overview = (o) => { const t = Date.now(); return old(o).then((r) => { window.__ov.push('ok ' + (Date.now() - t)); return r; }, (e) => { window.__ov.push((Date.now() - t) + ' ' + String(e?.stack || e).slice(0, 300)); throw e; }); }; }).catch(() => {});
await step('patch-redo-rerun', async () => { await page.evaluate(() => window.__app.redoEdit()); await nav('コード'); await nav('結果'); await page.waitForTimeout(1500); const before = await status(); const t = Date.now(); await press('button', /再解析|ファイル全体を解析/); await page.waitForFunction(() => { const x = document.querySelector('.sheet:not(.parked)')?.innerText || ''; return /完了できませんでした/.test(x) || (!!window.__app.autoReport?.report && !/解析しています/.test(x)); }, null, { timeout: 120000 }).catch(() => {}); await page.waitForTimeout(2000); return { ms: Date.now() - t, ov: await page.evaluate(() => window.__ov), coin: await page.evaluate(() => JSON.stringify((window.__app.autoReport?.report?.goals || []).map((g) => [String(g.goal?.id || g.id), g.verdict || g.pinned?.verdict, String(g.pinned?.top?.addr ?? g.pinned?.top?.sites?.[0]?.firstStore ?? g.top?.sites?.[0]?.firstStore ?? '')]).slice(0, 14), (k, v) => typeof v === 'bigint' ? '0x' + v.toString(16) : v)), before: before.rows, after: await status() }; });
await step('rerun-closed', async () => { for (let i = 0; i < 3; i++) await esc(); await page.waitForTimeout(800); return status(); });
await step('reload', async () => { await page.reload(); await page.waitForFunction(() => !!window.__app?.store?.get('fileInfo'), null, { timeout: 60000 }); await page.waitForTimeout(45000); return status(); });
await step('evidence', async () => { await ask('コインを増やす'); await page.locator('.sheet:not(.parked)').last().getByRole('button', { name: /sub_1001A5384/ }).first().click(); await page.waitForTimeout(1500); await fnUrl('0x1001A5384', 'evidence'); await page.waitForTimeout(2000); return (await page.locator('.ui-route-host').innerText()).match(/順位[^·\n]*/)?.[0]; });
await step('calls', async () => { await fnUrl('0x1001A5384', 'calls'); await page.waitForTimeout(2500); });
await step('overview-strings', async () => { await fnUrl('0x1001A5384', 'overview'); await page.waitForTimeout(2500); const m = page.locator('.ui-more-strings'); const n = await m.count(); if (n) { await m.scrollIntoViewIfNeeded(); await m.click(); } await page.waitForTimeout(500); return { more: n, rows: await page.locator('.ui-related-strings .ui-list-row').count() }; });
await step('overview-blank', async () => { await fnUrl('0x100004A54', 'overview'); await page.waitForTimeout(2000); });
await step('search-icon', async () => { await omni('0x100025110').catch((e) => String(e).slice(0, 60)); await page.waitForTimeout(1500); return page.evaluate(() => { const f = document.querySelector('.ui-command-center'), i = f.querySelector('.ui-icon').getBoundingClientRect(), b = f.getBoundingClientRect(); return { left: f.scrollLeft, icon: Math.round(i.x), box: Math.round(b.x) }; }); });
// Pictures travel in the log: the artifact host is not reachable for the reviewer.
const { execFileSync } = await import('node:child_process');
execFileSync('tar', ['czf', '/tmp/use.tgz', '-C', '/tmp', 'use']);
const b64 = fs.readFileSync('/tmp/use.tgz').toString('base64');
for (let i = 0; i < b64.length; i += 4000) console.log('B64 ' + b64.slice(i, i + 4000));
await browser.close(); server.close();
