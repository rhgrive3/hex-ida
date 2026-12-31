/*
 * REG-OPEN-ONE-CUT: opening a file was a black scrim, a card with a bar that slid
 * for nothing, a listing at the wrong address with empty rows, a jump and a toast
 * with the parser's words. Now one page fades in, and out again once the first
 * lines can be read.
 * REG-HUD-ONE-LINE: the analysis line is one uncut row with a 44px 停止.
 * REG-CAVEAT-ONCE: a caveat is one plain line, its reasons are one press away.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { chromium } = await import('playwright');
const browser = await chromium.launch({ args: ['--no-sandbox'] });
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 2).join(' ')}`); }
}


const paint = (page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

for (const [name, width, height] of [['iPad', 1180, 820], ['iPad upright', 820, 1180], ['phone', 393, 852]]) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });

  await check(`${name}: only counted bytes draw a bar, and the page stays until the code can be read`, async () => {
    const seen = await page.evaluate(async () => {
      const app = window.__app;
      const { makeSampleFile } = await import('/js/sample.js');
      const sample = makeSampleFile();
      const cover = document.getElementById('loading');
      const track = document.getElementById('loading-track');
      const step = document.getElementById('loading-step');
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const look = () => ({
        opacity: Number(getComputedStyle(cover).opacity),
        bar: Number(getComputedStyle(track).opacity),
        width: track.firstElementChild.getBoundingClientRect().width / track.getBoundingClientRect().width,
        step: step.textContent,
        rests: track.getAnimations({ subtree: true }).every((a) => a instanceof CSSTransition),
      });
      const out = {};
      const open = app.backend.open;
      app.backend.open = async function (file, options) {
        options.onProgress({ phase: 'read', done: 0, total: 4 << 20 });
        await wait(20); out.early = look();
        options.onProgress({ phase: 'read', done: 1 << 20, total: 4 << 20 });
        await wait(700); out.quarter = look();
        await wait(300); out.still = look();
        options.onProgress({ phase: 'read', done: 4 << 20, total: 4 << 20 });
        await wait(400); out.structure = look();
        return open.call(this, file);
      };
      const bad = [];
      let done = false;
      const watch = () => {
        if (!cover.hidden || document.documentElement.classList.contains('is-landing')) { /* covered */ }
        else if (app.store.get('fileInfo') && document.querySelector('#rows .row.pending')) bad.push('empty rows in view');
        if (!done) requestAnimationFrame(watch);
      };
      requestAnimationFrame(watch);
      try { await app.openFile(new File([await sample.arrayBuffer()], 'demo.dylib')); } finally { app.backend.open = open; }
      await wait(2400);
      done = true;
      return { ...out, bad, gone: getComputedStyle(cover).visibility, landing: document.documentElement.classList.contains('is-landing') };
    });
    assert.ok(seen.early.opacity < 0.05, `a short wait shows nothing: ${seen.early.opacity}`);
    assert.equal(seen.quarter.opacity, 1);
    assert.equal(seen.quarter.bar, 1);
    assert.ok(Math.abs(seen.quarter.width - 0.25) < 0.01, JSON.stringify(seen.quarter));
    assert.deepEqual([seen.still.width, seen.still.step], [seen.quarter.width, seen.quarter.step], 'time does not move the bar');
    assert.ok(seen.quarter.rests && seen.still.rests, 'the bar has no animation of its own');
    assert.equal(seen.structure.bar, 0, 'nobody counts the parsing');
    assert.equal(seen.structure.step, 'ファイルの構造を調べています');
    assert.deepEqual(seen.bad, []);
    assert.deepEqual([seen.gone, seen.landing], ['hidden', false]);
  });

  await check(`${name}: the analysis line fits, opens its steps and keeps 停止 within reach`, async () => {
    for (const activeStage of ['names', 'strings', 'callgraph', 'goals']) {
      const line = await page.evaluate(async (active) => {
        const app = window.__app;
        clearTimeout(app._autoHudHideTimer);
        app._autoHudHideTimer = null;
        const order = ['names', 'strings', 'callgraph', 'goals'];
        const stages = Object.fromEntries(order.map((id) => [id, { status: order.indexOf(id) < order.indexOf(active) ? 'done' : id === active ? 'running' : 'idle', completed: 1, total: 2 }]));
        app._renderAutoAnalysisStatus({ binaryKey: 'test', generation: active, staged: { status: 'running', activeStage: active, stages } });
        const text = document.getElementById('st-auto-text');
        const stop = document.getElementById('st-auto-cancel').getBoundingClientRect();
        const hud = document.getElementById('st-auto').getBoundingClientRect();
        return { cut: text.scrollWidth - text.clientWidth, words: text.textContent, stop: [stop.width, stop.height], inside: stop.right <= hud.right + 0.5, height: hud.height };
      }, activeStage);
      assert.ok(line.cut <= 0, `cut off: ${JSON.stringify(line)}`);
      assert.ok(line.stop[0] >= 44 && line.stop[1] >= 40 && line.inside && line.height <= 48, JSON.stringify(line));
    }
    await page.locator('.auto-hud-main').tap();
    await page.locator('.auto-hud-panel').waitFor();
    assert.equal(await page.locator('.auto-hud-step').count(), 4);
    assert.equal(await page.locator('.auto-hud-main').getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.auto-hud-panel')).visibility === 'hidden');
  });

  await check(`${name}: a caveat is one plain line; the parser's words are in the details`, async () => {
    await page.evaluate(() => window.__hexUi.router.navigate('/code'));
    await page.evaluate(() => window.__app._renderIntegrityBanner({ name: 'x', size: 9, slices: [], warnings: ['compact unwind: compressed page 15 encoding array overlaps its entry array'] }, null));
    await paint(page);
    const line = await page.evaluate(() => {
      const banner = document.getElementById('integrity-banner');
      const close = banner.querySelector('.integrity-banner-close').getBoundingClientRect();
      const effect = banner.querySelector('.integrity-effect');
      return { words: banner.innerText, height: banner.getBoundingClientRect().height, close: [close.width, close.height], cut: effect.scrollWidth - effect.clientWidth, code: document.querySelector('.viewwrap').getBoundingClientRect().top, toast: document.querySelector('.toast')?.textContent ?? '' };
    });
    assert.match(line.words, /関数の範囲は一部のみ\s*一覧に漏れがあり得ます。/);
    assert.doesNotMatch(line.words + line.toast, /compact unwind|page 15/);
    assert.ok(line.height <= 45 && line.cut <= 0 && line.close[0] >= 44 && line.close[1] >= 44, JSON.stringify(line));
    await page.locator('#integrity-banner summary').first().tap();
    const open = await page.evaluate(() => ({ text: document.querySelector('.integrity-banner-detail').innerText, code: document.querySelector('.viewwrap').getBoundingClientRect().top }));
    assert.match(open.text, /page 15/);
    assert.equal(open.code, line.code, 'the details float and do not push the code');
    await page.locator('#integrity-banner summary').first().press('Escape');
    assert.equal(await page.locator('.integrity-banner-body').getAttribute('open'), null);
  });

  await check(`${name}: REG-CAVEAT-TOP: beside a screen the caveat stands above it and its details stay in the window`, async () => {
    for (const route of ['/investigate', '/explorer/functions']) {
      await page.evaluate((to) => window.__hexUi.router.navigate(to), route);
      await page.locator('.app.ui-screen-route .ui-screen').first().waitFor();
      await paint(page);
      await page.locator('#integrity-banner summary').first().tap();
      const place = await page.evaluate(() => {
        const box = (s) => document.querySelector(s).getBoundingClientRect();
        const line = box('#integrity-banner'), host = box('.ui-route-host'), more = box('.integrity-banner-detail');
        return { line: [line.top, line.bottom], host: host.top, more: more.bottom, window: innerHeight };
      });
      await page.locator('#integrity-banner summary').first().press('Escape');
      assert.ok(place.line[1] <= place.host + .5 && place.more <= place.window, `${route} ${JSON.stringify(place)}`);
    }
    await page.evaluate(() => window.__hexUi.router.navigate('/code'));
    await paint(page);
  });

  if (name !== 'phone') await check(`${name}: a short message leaves the last lines and the actions free`, async () => {
    const overlap = await page.evaluate(async () => {
      const { toast } = await import('/js/ui.js');
      window.__app.store.set({ deltaRestored: null });
      toast('パッチを元に戻しました');
      await new Promise((resolve) => setTimeout(resolve, 250));
      const box = document.querySelector('.toast').getBoundingClientRect();
      const hit = (r) => r.width > 0 && box.left < r.right && r.left < box.right && box.top < r.bottom && r.top < box.bottom;
      return { rows: hit(document.querySelector('#viewport').getBoundingClientRect()), actions: [...document.querySelectorAll('.nt-inspector .nt-ins-action')].filter((n) => hit(n.getBoundingClientRect())).length };
    });
    assert.deepEqual(overlap, { rows: false, actions: 0 });
  });
  if (name === 'phone') await check(`${name}: REG-HUD-LEAVES: the foot slides to its new place, laid out once`, async () => {
    for (const [route, foot] of [['/code', '.nt-inspector'], ['/investigate', '.ui-mission-card'], ['/explorer/functions', '.ui-explorer-search-row']]) {
      await page.evaluate((to) => window.__hexUi.router.navigate(to), route);
      await page.locator(foot).first().waitFor();
      await paint(page);
      const seen = await page.evaluate(async (selector) => {
        const app = window.__app, hud = document.querySelector('.auto-hud'), node = document.querySelector(selector);
        const top = () => node.getBoundingClientRect().top;
        const room = () => parseFloat(getComputedStyle(document.querySelector('.app')).paddingBottom);
        hud.hidden = false;
        const before = top();
        app._autoHudLeaves();
        const first = top(), laid = room();
        await Promise.all(node.getAnimations().map((move) => move.finished));
        return { before, first, laid, last: top(), hidden: hud.hidden };
      }, foot);
      assert.ok(seen.hidden && Math.abs(seen.first - seen.before) < 2 && seen.last - seen.before > 30 && seen.laid < 1, `${route} ${JSON.stringify(seen)}`);
    }
    await page.evaluate(() => window.__hexUi.router.navigate('/code'));
    await paint(page);
  });
  if (name === 'phone') await check(`${name}: REG-TOAST-FOOT: a message that comes while the foot slides never lies over it`, async () => {
    for (const early of [true, false]) {
      const gaps = await page.evaluate(async (first) => {
        const { toast } = await import('/js/ui.js');
        const pane = document.querySelector('.nt-inspector'), hud = document.querySelector('.auto-hud');
        document.querySelectorAll('.toast').forEach((node) => node.remove()); // a new one, not new words in the last
        hud.hidden = false;
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (first) toast('before the line goes');
        window.__app._autoHudLeaves();
        if (!first) { if (document.querySelector('.toast')) throw new Error('a message was there already'); toast('while the foot slides'); }
        const seen = [];
        for (const end = performance.now() + 600; performance.now() < end;) {
          seen.push(Math.round(pane.getBoundingClientRect().top - document.querySelector('.toast').getBoundingClientRect().bottom));
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        return { seen, left: document.documentElement.style.getPropertyValue('--nt-foot-moves') };
      }, early);
      assert.ok(Math.min(...gaps.seen) >= 0 && gaps.seen.at(-1) === 10 && gaps.left === '', JSON.stringify([early, gaps]));
    }
  });
  await check(`${name}: REG-ONE-TOAST: a new message takes the place of one that is still fading`, async () => {
    const texts = await page.evaluate(async () => {
      const { toast } = await import('/js/ui.js');
      toast('ひとつめ', { duration: 1 });
      while (!document.querySelector('.toast.is-leaving')) await new Promise((resolve) => setTimeout(resolve));
      toast('ふたつめ');
      return [...document.querySelectorAll('.toast')].map((node) => node.textContent);
    });
    assert.deepEqual(texts, ['ふたつめ']);
  });
  await context.close();
}

await browser.close();
server.close();
if (failures) process.exit(1);
