/* Scratch: the same walk through the app for main and for each proposal. */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { openSourceList, closeSourceList, openTitleMenu, openFunctionMenu, isPhone } from '../tests/ui/phone-shell.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.woff2': 'font/woff2' };
const serve = (ROOT) => new Promise((done) => {
  const s = http.createServer((req, res) => {
    const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  s.listen(0, '127.0.0.1', () => done(s));
});
const [VIEW, THEME] = process.env.VIEW.split('-');
const V = { desktopX: [1440, 900, false, 2], desktop: [1440, 900, false, 1], tablet: [820, 1180, true, 1.5], tabletL: [1180, 820, true, 1.5], phone: [412, 892, true, 2], phoneS: [360, 740, true, 2], phoneL: [892, 412, true, 2] }[VIEW];
let ONLY = null;
const OUT = '/tmp/look'; fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const F = '0x1001A5384';
let missed = 0;
for (const spec of process.env.VARIANTS.split(/[ ,]+/).filter(Boolean)) {
  const [variant, want = process.env.ONLY] = spec.split('=');
  ONLY = want ? new RegExp(want) : null;
  let root = REPO;
  if (variant !== 'base') {
    root = `/tmp/v/${variant}`;
    fs.mkdirSync('/tmp/v', { recursive: true });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', root, 'HEAD'], { cwd: REPO });
    for (const one of variant.split('+')) {
      const f = fs.readdirSync(`${REPO}/lab/patches`).find((n) => n.startsWith(one));
      execFileSync('git', ['apply', '--index', `${REPO}/lab/patches/${f}`], { cwd: root, stdio: 'inherit' });
    }
  }
  const server = await serve(root);
  const context = await browser.newContext({ viewport: { width: V[0], height: V[1] }, hasTouch: V[2], isMobile: V[2], deviceScaleFactor: V[3], colorScheme: THEME, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  page.on('pageerror', (e) => console.log('  PAGEERROR ' + e.message.slice(0, 300)));
  page.on('console', (m) => { if (m.type() === 'error') console.log('  console.error ' + m.text().slice(0, 240)); });
  const dir = `${OUT}/${variant}`; fs.mkdirSync(dir, { recursive: true });
  const shot = async (name, run = async () => {}, wait = 600) => {
    if (ONLY && !ONLY.test(name)) return;
    let note = 'ok';
    try { const r = await run(); if (r !== undefined) note += ' ' + JSON.stringify(r); } catch (e) { missed++; note = 'MISSED ' + String(e.message).split('\n').slice(0, 2).join(' | ').slice(0, 260); }
    await page.waitForTimeout(wait);
    await page.screenshot({ path: `${dir}/${process.env.VIEW}_${name}.jpg`, type: 'jpeg', quality: 82 }).catch((e) => console.log('  SHOT ' + e.message.slice(0, 120)));
    console.log(`${variant} ${process.env.VIEW} ${name} ${note}`);
  };
  const go = (p, w = 900) => page.evaluate((x) => window.__hexUi.router.navigate(x), p).then(() => page.waitForTimeout(w));
  const esc = async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(250); };
  const scroll = (n) => page.evaluate((k) => { const c = [...document.querySelectorAll('.ui-route-host, .ui-route-host *')].filter((e) => e.scrollHeight > e.clientHeight + 60 && /auto|scroll/.test(getComputedStyle(e).overflowY) && e.clientHeight > 250).sort((a, b) => b.clientHeight - a.clientHeight)[0]; if (c) c.scrollTop = c.clientHeight * 0.85 * k; return !!c; }, n);
  await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction(() => !!window.__hexUi);
  await page.waitForTimeout(1200);
  await shot('00-start');
  await shot('01-investigate-nofile', () => go('/investigate'));
  await page.setInputFiles('#file-input', '/tmp/bainary-test');
  await page.waitForTimeout(900);
  await shot('02-opening');
  await page.waitForFunction(() => ['done', 'error'].includes(window.__app.getAutoAnalysisState?.()?.staged?.status) && !!window.__app.autoReport?.report, null, { timeout: 300000 }).catch((e) => console.log('ANALYSIS ' + e.message.slice(0, 100)));
  await page.waitForTimeout(6000);
  const show = (mod, fn, ...args) => page.evaluate(async ([m, f, a]) => { const u = await import(new URL('js/ui.js', location.href.split('#')[0]).href); u.closeAllSheets(); await new Promise((r) => setTimeout(r, 300)); const x = await import(new URL(`js/${m}.js`, location.href.split('#')[0]).href); x[f](window.__app, ...a)?.catch?.(() => {}); }, [mod, fn, args]).then(() => page.waitForTimeout(1500));
  const close = () => page.evaluate(async () => { const u = await import(new URL('js/ui.js', location.href.split('#')[0]).href); u.closeAllSheets(); }).then(() => page.waitForTimeout(400));
  await shot('10-investigate', () => go('/investigate', 1500));
  await shot('11-investigate-answer', async () => { const b = page.locator('.ui-route-host').getByRole('searchbox').or(page.locator('.ui-route-host input[type="text"], .ui-route-host textarea')).filter({ visible: true }).first(); await b.fill('コインを増やす'); await b.press('Enter'); await page.waitForTimeout(6000); });
  await shot('20-code', async () => { await go('/code', 1200); await page.evaluate((a) => window.__app.goToAddress(BigInt(a)), F); await page.waitForTimeout(1500); return page.url().split('#')[1]; });
  await shot('21-code-line', async () => { await page.locator('.rows > .row').filter({ visible: true }).nth(7).click({ position: { x: 150, y: 10 } }); await page.waitForTimeout(900); });
  await shot('22-code-linemenu', async () => { await page.locator('.rows > .row').filter({ visible: true }).nth(7).click({ button: 'right', position: { x: 150, y: 10 } }); await page.waitForTimeout(700); }); await esc();
  await shot('23-hex', async () => { await page.evaluate(() => document.querySelector('[data-mode="hex"]').click()); await page.waitForTimeout(1000); });
  await page.evaluate(() => document.querySelector('[data-mode="asm"]').click()).catch(() => {});
  for (const s of ['functions', 'strings', 'classes', 'sections', 'external', 'data']) await shot('30-index-' + s, async () => { await go('/explorer/' + s, 2200); if (VIEW === 'desktopX' && s === 'functions') await page.mouse.move(700, 408); });
  await shot('40-results', () => go('/results', 2000));
  await shot('41-results-b', () => scroll(1));
  for (const t of ['overview', 'pseudocode', 'calls', 'flow', 'evidence', 'runtime']) await shot('50-fn-' + t, () => go(`/function/${BigInt(F)}/${t}`, t === 'pseudocode' || t === 'flow' ? 4500 : 2500));
  await shot('51-fn-overview-b', async () => { await go(`/function/${BigInt(F)}/overview`, 2500); return scroll(1); });
  await shot('52-fn-menu', () => openFunctionMenu(page)); await esc();
  await shot('53-pseudo-line', async () => { await go(`/function/${BigInt(F)}/pseudocode`, 3500); await page.locator('.ui-pseudocode-line').filter({ visible: true }).nth(8).click(); });
  for (const s of ['diff', 'settings', 'learn', 'help', 'advanced']) await shot('60-' + s, () => go('/' + s, 1200));
  await shot('61-settings-b', async () => { await go('/settings', 900); return scroll(1); });
  await go('/code', 900);
  await shot('70-list', () => openSourceList(page)); await closeSourceList(page).catch(() => {});
  if (await isPhone(page)) { await shot('71-title-menu', () => openTitleMenu(page)); await esc(); }
  await shot('72-more', () => page.locator('.ui-more-button').filter({ visible: true }).first().click()); await esc();
  await shot('73-search', async () => { const b = page.locator('.ui-global-command').first(); await b.click(); await b.pressSequentially('coin', { delay: 40 }); await page.waitForTimeout(1500); }); await esc(); await esc();
  for (const [n, m, f, ...a] of [['tools', 'tools', 'showTools'], ['notes', 'tools', 'showNotes'], ['patches', 'tools', 'showPatches'], ['fileinfo', 'panels', 'showFileInfo'], ['jump', 'panels', 'showJump'], ['search', 'panels', 'showSearch'], ['glossary', 'panels', 'showGlossary'], ['term', 'panels', 'showTerm', 'register'], ['debugger', 'tools', 'showDebugger'], ['strings', 'panels', 'showStrings']]) await shot('80-sheet-' + n, () => show(m, f, ...a));
  await close();
  await shot('90-ai', async () => { await openSourceList(page); await page.locator('.ai-launcher').filter({ visible: true }).first().click(); await page.waitForTimeout(1800); });
  await context.close(); server.close();
}
await browser.close();
execFileSync('tar', ['cf', '/tmp/look.tar', '-C', '/tmp', 'look']);
const b64 = fs.readFileSync('/tmp/look.tar').toString('base64');
console.log('B64SIZE ' + b64.length + ' missed ' + missed);
for (let i = 0; i < b64.length; i += 30000) console.log('B64 ' + b64.slice(i, i + 30000));
