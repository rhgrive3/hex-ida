/*
 * REG-UI-DESIGN: the screens as a beginner meets them, in a real browser.
 * Each check failed on the previous design.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm' };
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n')[0]}`); }
}
async function loadPlaywright() {
  const unwrap = (m) => (m?.chromium ? m : m?.default?.chromium ? m.default : null);
  try { const got = unwrap(await import('playwright')); if (got) return got; } catch { /* fall through */ }
  const cache = path.join(process.env.HOME || '', '.npm', '_npx');
  if (!fs.existsSync(cache)) return null;
  for (const dir of fs.readdirSync(cache)) {
    const candidate = path.join(cache, dir, 'node_modules', 'playwright', 'index.js');
    if (!fs.existsSync(candidate)) continue;
    try { const got = unwrap(await import(pathToFileURL(candidate).href)); if (got) return got; } catch { /* continue */ }
  }
  return null;
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const pw = await loadPlaywright();
if (!pw) {
  console.log('FAIL  playwright is required for the design checks');
  failures++;
} else {
  const browser = await pw.chromium.launch({ args: ['--no-sandbox'] });
  try {
    for (const [name, width, height] of [['phone', 393, 852], ['landscape', 844, 390], ['desktop', 1440, 900]]) {
      const page = await browser.newPage({ viewport: { width, height }, locale: 'ja-JP', hasTouch: width < 900 });
      page.setDefaultTimeout(8000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const go = (route) => page.evaluate((r) => window.__hexUi.router.navigate(r), route);
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.waitForFunction(() => !!window.__hexUi);
      const done = page.locator('#overlays .sheet:not(.parked) .sheet-done');
      await check(`${name}: REG-UI-GUIDE-ON-DEMAND: open stays available until the guide is requested`, async () => {
        await page.waitForTimeout(550);
        assert.equal(await done.count(), 0);
        await page.locator('#btn-guide').click();
        await page.locator('#overlays .guide-nav').waitFor();
      });
      if (await done.count()) {
        await done.last().click();
        await done.first().waitFor({ state: 'detached' });
      }

      await check(`${name}: REG-UI-DESIGN-WELCOME: title and both actions are visible at once`, async () => {
        const boxes = await page.evaluate(() => {
          const top = Math.max(...[...document.querySelectorAll('.ui-context-bar, #toolbar, header')].map((n) => n.getBoundingClientRect()).filter((r) => r.top < 120 && r.height < 120).map((r) => r.bottom), 0);
          return ['.empty-title', '.empty .btn-primary', '.empty .btn-secondary'].map((s) => {
            const r = document.querySelector(s).getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { s, top, y: r.top, bottom: r.bottom, visible: !!hit?.closest(s) };
          });
        });
        for (const box of boxes) assert.ok(box.visible && box.y >= 0 && box.bottom <= height, JSON.stringify(box));
        assert.ok(await page.locator('.empty .empty-mark').count() === 1, 'the welcome screen carries the mark');
      });

      await check(`${name}: REG-UI-DESIGN-NOFILE: 調べる without a file offers only the way to start`, async () => {
        await go('/investigate');
        const screen = page.locator('.ui-screen[data-screen="investigate"]');
        await screen.locator('.ui-state').first().waitFor();
        assert.equal(await screen.locator('input').count(), 0, 'no search box that cannot work yet');
        assert.ok(await screen.getByRole('button', { name: 'サンプルで試す' }).count() >= 1);
      });

      await check(`${name}: REG-UI-DESIGN-MENU: ••• without a file lists only what works`, async () => {
        await page.locator('.ui-more-button').click();
        const menu = page.locator('.menu');
        await menu.waitFor();
        const text = await menu.innerText();
        assert.ok(!/レポートを書き出す|クラスツリー/.test(text), text.replace(/\n/g, ' '));
        assert.ok(/設定/.test(text) && /ヘルプ/.test(text));
        assert.ok(await menu.locator('svg.menu-icon, .menu-icon svg').count() >= 3, 'items have icons');
        await page.keyboard.press('Escape');
      });

      await check(`${name}: REG-UI-DESIGN-SETTINGS: choices are one-tap segments with a single selected option`, async () => {
        await go('/settings');
        const groups = page.locator('.ui-screen[data-screen="settings"] .ui-segment[role="radiogroup"]');
        await groups.first().waitFor();
        assert.ok(await groups.count() >= 4);
        for (const group of await groups.all()) {
          assert.ok(await group.getAttribute('aria-label') || await group.getAttribute('aria-labelledby'));
          assert.equal(await group.locator('[role="radio"][aria-checked="true"]').count(), 1);
          if (width < 900) for (const box of await group.locator('[role="radio"]').evaluateAll((all) => all.map((n) => n.getBoundingClientRect().height))) assert.ok(box >= 43.5, `touch target ${box}`);
        }
      });

      await page.evaluate(() => window.__app.openSample());
      await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
      const fn = await page.evaluate(async () => { const a = window.__app; await a.symbolsReady; await a.ensureFunctions(a.codeRegion()); return a.symbols.functionList(a.codeRegion(), 20).find((f) => /sum_to/.test(f.name)).addr.toString(); });

      await check(`${name}: REG-UI-DESIGN-EVIDENCE-HEAD: every function tab keeps ☆ and •••`, async () => {
        for (const tab of ['overview', 'evidence']) {
          await go(`/function/${fn}/${tab}`);
          const head = page.locator('.ui-screen[data-screen="function"] .ui-workspace-head');
          await head.getByRole('button', { name: '関数の操作' }).waitFor();
          assert.ok(await head.getByRole('button').filter({ hasText: /[☆★]/ }).count() >= 1, tab);
        }
      });

      await check(`${name}: REG-UI-DESIGN-FN-TITLE: a short name stays on one line`, async () => {
        await go(`/function/${fn}/pseudocode`);
        await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
        const lines = await page.locator('.ui-screen[data-screen="function"] .ui-screen-title').first().evaluate((n) => { const range = document.createRange(); range.selectNodeContents(n); return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size; });
        assert.equal(lines, 1);
      });

      if (name === 'phone') {
        await check('REG-UI-QUICK-WRAP: long lines can be wrapped directly on a phone', async () => {
          const button = page.locator('.ui-code-toolbar .ui-quick-wrap');
          const code = page.locator('.ui-pseudocode').first();
          await button.click();
          assert.equal(await button.getAttribute('aria-pressed'), 'true');
          assert.ok(await code.evaluate(n => n.classList.contains('wrap') && n.scrollWidth <= n.clientWidth + 1));
          await button.click();
          assert.equal(await button.getAttribute('aria-pressed'), 'false');
        });
        await check('REG-UI-RESULT-SIZE: the run button fits above the phone navigation', async () => {
          await page.setViewportSize({ width: 320, height: 667 });
          try {
            await go('/results');
            const run = page.locator('[data-screen="results"] .ui-primary-action');
            await run.waitFor();
            assert.ok(await run.evaluate(n => {
              const r = n.getBoundingClientRect();
              return n.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 4));
            }));
          } finally { await page.setViewportSize({ width, height }); }
        });
      }

      await check(`${name}: REG-UI-DESIGN-CODE-CONTRAST: explanations and addresses are readable (WCAG AA)`, async () => {
        await go(`/code/${fn}`);
        await page.locator('#rows .row .c-note').nth(3).waitFor();
        const poor = await page.evaluate(() => {
          const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
          const rgb = (color) => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
          const lum = (c) => { const f = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
          const surface = lum(rgb(getComputedStyle(document.documentElement).getPropertyValue('--ui-surface').trim()));
          return [...document.querySelectorAll('#rows .row .c-note, #rows .row .c-addr')].filter((n) => n.textContent.trim())
            .map((n) => { const ink = lum(rgb(getComputedStyle(n).color)); return [n.className, (Math.max(ink, surface) + 0.05) / (Math.min(ink, surface) + 0.05)]; })
            .filter(([, ratio]) => ratio < 4.5);
        });
        assert.deepEqual(poor, []);
      });

      await check(`${name}: REG-UI-DESIGN-AI-HEAD: the AI panel shows its whole title and its close button`, async () => {
        await go(`/code/${fn}`);
        await page.locator('.ai-launcher').first().click();
        const head = page.locator('.ai-panel .ai-panel-head');
        await head.waitFor();
        // Measure after the slide-in, not during it.
        await page.locator('.ai-panel').evaluate((n) => Promise.all(n.getAnimations().map((a) => a.finished)));
        const fit = await head.evaluate((n) => {
          const title = n.querySelector('.ai-session-title');
          const close = n.lastElementChild.getBoundingClientRect();
          return { cut: title.scrollWidth - title.clientWidth, right: close.right, limit: n.getBoundingClientRect().right };
        });
        assert.ok(fit.cut <= 1 && fit.right <= fit.limit + 1 && fit.right <= width, JSON.stringify(fit));
        // REG-UI-COMPOSER: a late update used to cover the phone input.
        const reachable = await page.locator('.ai-panel .ai-input').evaluate(input => {
          const strip = window.__app._ensureAutoAnalysisStatusDom();
          const hidden = strip.hidden;
          try {
            strip.hidden = false;
            const box = input.getBoundingClientRect();
            return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === input;
          } finally { strip.hidden = hidden; }
        });
        await head.locator(':scope > :last-child').click();
        assert.ok(reachable, 'the index status must not intercept the composer');
      });

      await check(`${name}: REG-UI-LIST-SCROLL: scrolling retains overlapping rows and focus`, async () => {
        const result = await page.evaluate(async () => {
          const { VirtualList } = await import('/js/ui/primitives.js');
          let builds = 0;
          const list = new VirtualList({
            items: Array.from({ length: 10000 }, (_, i) => i), rowHeight: 44,
            renderRow(i) { builds++; return Object.assign(document.createElement('button'), { textContent: String(i) }); },
          });
          list.root.style.cssText = 'position:fixed;inset:0;height:400px';
          document.body.append(list.root);
          try {
            const row = i => list.window.querySelector(`[data-virtual-index="${i}"] button`);
            list.root.scrollTop = 44 * 15;
            list.render();
            const retained = row(20);
            retained.focus({ preventScroll: true });
            builds = 0;
            for (let i = 16; i <= 20; i++) { list.root.scrollTop = 44 * i; list.render(); }
            const forward = builds;
            for (let i = 19; i >= 15; i--) { list.root.scrollTop = 44 * i; list.render(); }
            const stable = retained === document.activeElement && row(20) === retained;
            const backward = builds - forward;
            const ids = Array.from(list.window.children, n => Number(n.dataset.virtualIndex));
            list.setItems(['replacement']);
            return { forward, backward, stable, ids, newText: row(0).textContent };
          } finally { list.dispose(); list.root.remove(); }
        });
        assert.deepEqual([result.forward, result.backward], [5, 5]);
        assert.ok(result.stable);
        assert.deepEqual(result.ids, result.ids.map((_, i) => i + 9));
        assert.equal(result.newText, 'replacement');
      });

      await check(`${name}: REG-UI-EXPLORER-FILTERS: all filters and sorting fit without sideways scrolling`, async () => {
        await go('/explorer/functions');
        const bar = page.locator('.ui-explorer-filter-bar');
        await bar.locator('select').waitFor();
        assert.ok(await bar.evaluate(n => n.scrollWidth <= n.clientWidth + 1));
        await bar.locator('.ui-saved-filter-chip').click();
        assert.equal(await bar.locator('.ui-library-filter-chip').isVisible(), false);
        await bar.locator('.ui-explorer-filter-chip').first().click();
        assert.ok(await bar.locator('.ui-library-filter-chip').isVisible());
      });

      await check(`${name}: REG-UI-IME: intermediate input does not replace the index`, async () => {
        const field = page.locator('.ui-explorer-controls input[type="search"]');
        const rows = page.locator('.ui-explorer-content .ui-virtual-row');
        await rows.first().waitFor();
        const before = await rows.count();
        assert.ok(before > 1);
        await field.evaluate(input => {
          input.dispatchEvent(new CompositionEvent('compositionstart'));
          input.value = '未確定';
          input.dispatchEvent(new InputEvent('input', { isComposing: true }));
        });
        await page.waitForTimeout(200);
        assert.equal(await rows.count(), before);
        await field.evaluate(input => {
          input.value = '_apply_damage';
          input.dispatchEvent(new CompositionEvent('compositionend'));
        });
        await page.waitForFunction(() => document.querySelectorAll('.ui-explorer-content .ui-virtual-row').length === 1);
        assert.match(await rows.first().innerText(), /_apply_damage/);
      });

      await check(`${name}: REG-UI-DIFF: the file picker is in the empty state`, async () => {
        await go('/diff');
        await page.locator('[data-screen="diff"] .ui-empty-state').waitFor();
        assert.equal(await page.locator('[data-screen="diff"] .ui-empty-state .ui-primary-action').count(), 1);
      });

      await check(`${name}: no horizontal page scroll and no page errors`, async () => {
        for (const route of ['/investigate', '/explorer/strings', '/results', '/settings', '/help', '/learn', '/advanced', '/diff', `/function/${fn}/calls`]) {
          await go(route);
          await page.waitForTimeout(120);
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth <= 1), route);
        }
        assert.deepEqual(errors, []);
      });
      await page.close();
    }
  } finally { await browser.close(); }
}
server.close();
console.log(`${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
