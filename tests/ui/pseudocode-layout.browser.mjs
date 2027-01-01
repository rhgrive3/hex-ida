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

import { isPhone, openFunctionMenu, openSourceList, openTitleMenu, titleItem } from './phone-shell.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BINARY = path.join(ROOT, 'benchmarks/public/codefuse-arm64/inputs/a4e4c352d4e684f01b41d1a21a4e83cbc9a24cc57165494df95babd438ee4641.bin');
const VIEWPORTS = [
  ['phone-en', 320, 568], ['phone-small', 375, 667], ['phone', 393, 852], ['phone-landscape', 844, 390],
  ['ipad-mini', 744, 1133], ['tablet-en', 768, 1024], ['ipad-mini-landscape', 1133, 744], ['ipad', 1024, 1366], ['desktop', 1440, 900],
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
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 1200, locale: vpName.endsWith('-en') ? 'en-US' : undefined });
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 15000 });
    await page.setInputFiles('#file-input', BINARY);
    await page.waitForFunction(() => (window.__app?.symbols?.functionCount || 0) > 0, null, { timeout: 60000 });
    if (vpName === 'phone-en') {
      const warning = page.locator('#integrity-banner');
      await page.waitForFunction(() => !window.__app.store.get('fileLoading'));
      await page.evaluate(() => {
        window.__app.viewer.select(0, false);
        window.__app._renderIntegrityBanner({ warnings: [
          'code signature structure is partial; validity remains unknown',
          'chained-fixups: segment 2 chained page coverage exceeded the shared metadata budget',
        ] });
      });
      const summary = warning.locator('summary');
      check(`${name}: REG-DEVICE-WARNING: both limits fit without ellipsis`, await summary.evaluate(n =>
        n.innerText.includes('Signature unverified') && n.innerText.includes('Partial fixups') && n.scrollWidth <= n.clientWidth + 1));
      await summary.press('Enter');
      const detail = warning.locator('.integrity-banner-detail');
      check(`${name}: Enter opens diagnostics with an instruction selected`,
        await detail.isVisible() && /partial.*chained-fixups/s.test(await detail.innerText()));
      check(`${name}: budget exhaustion identifies an analysis limit`, /analysis limit/i.test(await detail.innerText()));
      await summary.press('Space');
      check(`${name}: Space collapses diagnostics`, await detail.isHidden());
      const unsupported = 'chained-fixups: segment 2 uses unsupported pointer format 8';
      for (const extra of [
        [unsupported],
        ['segment 2 uses unsupported pointer format 8'],
        ['chained-fixups: chained import table is incomplete; binding-site coverage cannot be complete',
          'chained-fixups: segment 2 chained page coverage exceeded the shared metadata budget'],
      ]) {
        await page.evaluate(items => window.__app._renderIntegrityBanner({ warnings: [
          'code signature structure is partial; validity remains unknown', ...items,
        ] }), extra);
        check(`${name}: REG-DEVICE-WARNING: visible categories for ${extra[0]}`, await summary.evaluate((n, imports) =>
          n.innerText.includes('Signature unverified') && n.innerText.includes('Partial fixups')
          && (!imports || n.innerText.includes('Partial imports')) && n.scrollWidth <= n.clientWidth + 1
          && n.scrollHeight <= n.clientHeight + 1 && n.offsetHeight <= 46, extra.length === 2));
        await summary.press('Enter');
        check(`${name}: cause remains available`, (await detail.innerText()).includes(extra.length === 1 ? extra[0] : 'Analysis limit'));
      }
      // A focused scrolling region must keep Space even when a function is selected.
      const codeRoute = await page.evaluate(() => {
        const app = window.__app;
        const fn = app.symbols.functionList(app.codeRegion(), 50)[0];
        const route = '/code/' + fn.addr;
        window.__hexUi.router.navigate(route);
        app._renderIntegrityBanner({ warnings: Array.from({ length: 30 },
          (_, i) => 'Diagnostic ' + i + ': warning with a deliberately long explanation') });
        return route;
      });
      await summary.press('Enter');
      await detail.focus();
      check(`${name}: expanded diagnostics have keyboard focus and overflow`, await detail.evaluate(el =>
        el === document.activeElement && el.scrollTop === 0 && el.scrollHeight > el.clientHeight && el.clientHeight > 0));
      await page.keyboard.press('Space');
      await page.waitForFunction(route => window.__hexUi.router.current.fullPath !== route
        || document.querySelector('.integrity-banner-detail').scrollTop > 0, codeRoute, { timeout: 3000 });
      check(`${name}: REG-DEVICE-WARNING: Space scrolls diagnostics without switching to pseudocode`,
        await detail.evaluate((el, route) => el.scrollTop > 0 && window.__hexUi.router.current.fullPath === route, codeRoute));
      await warning.locator('.integrity-banner-close').click();
    }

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

    if (vpName === 'tablet-en') {
      const tabs = page.locator('.ui-workspace-head [role="tablist"]');
      check(`${name}: REG-DEVICE-TABS: all labels through Runtime fit beside the actions`, await tabs.evaluate(el => {
        const rect = el.getBoundingClientRect();
        const buttons = [...el.querySelectorAll('[role="tab"]')];
        return buttons.at(-1)?.textContent.trim() === 'Runtime' && buttons.every(button => {
          const r = button.getBoundingClientRect();
          return r.left >= rect.left - 1 && r.right <= rect.right + 1 && r.width > 0
            && button.scrollWidth <= button.clientWidth + 1 && button.contains(document.elementFromPoint(r.right - 2, r.top + r.height / 2));
        });
      }));
    }

    if (vpName === 'desktop') {
      await page.setViewportSize({ width: 768, height: 1024 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      check(`${name}: REG-DEVICE-LAUNCHER: narrowing with a mouse keeps the launcher above Functions`,
        await page.locator('#ai-launcher').evaluate(button => {
          const r = button.getBoundingClientRect();
          return !!button.closest('.ui-product-chrome') && r.width >= 44
            && r.bottom <= document.querySelector('.ui-function-list').getBoundingClientRect().top;
        }));
      await page.setViewportSize({ width: 844, height: 390 });
      await openSourceList(page);
      const launcher = page.locator('#ai-launcher');
      await launcher.focus();
      check(`${name}: landscape launcher stays in the source list above Functions`, await launcher.evaluate(button => {
        const r = button.getBoundingClientRect();
        return !!button.closest('.ui-bottom-nav') && r.height >= 44 && r.width >= 44
          && r.bottom <= document.querySelector('.ui-function-list').getBoundingClientRect().top;
      }));
      await page.setViewportSize({ width: 768, height: 1024 });
      await page.locator('.ui-product-chrome > #ai-launcher').waitFor();
      check(`${name}: REG-LAUNCHER-FOCUS: returning to tablet keeps keyboard focus on the launcher`,
        await launcher.evaluate(button => button.matches(':focus') && !button.closest('[inert]')));
      await page.setViewportSize({ width, height });
    }

    // Display toggles live in the function "•••" menu under 「表示」 (one menu
    // instead of a second 「その他 ▾」 next to it).
    // #10108: checked display actions expose menuitemcheckbox, while
    // ordinary actions still expose menuitem. Check both state and glyph.
    const menuItem = (re) => page.locator('.menu').getByRole('menuitemcheckbox', { name: re });
    await openFunctionMenu(page);
    const panel = await page.locator('.menu').boundingBox();
    check(`${name}: More menu stays inside the viewport`, !!panel && panel.x >= 0 && panel.x + panel.width <= width + 1 && panel.y + panel.height <= height + 1, JSON.stringify(panel));
    if (phone) {
      const labelsFit = () => page.locator('.nt-ins-actions').evaluate(async bar => {
        // When the progress HUD leaves, WebKit can advance the inspector's
        // slide between reading the button and its label. Measure both at rest.
        await Promise.all(bar.closest('.nt-inspector').getAnimations().map(move => move.finished));
        const actions = [...bar.querySelectorAll('button:not([hidden])')];
        return actions.length === 4 && actions.every(b => {
          const r = b.getBoundingClientRect();
          const label = b.querySelector('span');
          const text = label.getBoundingClientRect();
          return label.textContent === b.getAttribute('aria-label') && text.height >= 10 && text.width >= label.scrollWidth - 1
            && text.left >= r.left && text.right <= r.right && text.top >= r.top && text.bottom <= r.bottom
            && r.width >= 44 && r.height >= 44 && r.bottom <= innerHeight + 1;
        });
      });
      check(`${name}: REG-DEVICE-LABELS: inspector actions have readable labels`, await labelsFit());
      if (vpName === 'phone-en') {
        const enlarged = await page.addStyleTag({ content: '.nt-ins-action > span { font-size: 20px !important; }' });
        try {
          check(`${name}: REG-DEVICE-LABELS: 20px References and Assembly fit inside their buttons`, await labelsFit());
        } finally { await enlarged.evaluate(el => el.remove()); }
      }
      check(`${name}: REG-DEVICE-WRAP: C fits without horizontal scrolling by default`,
        await menuItem(/折り返し|Wrap/).getAttribute('aria-checked') === 'true'
        && await page.locator('.ui-pseudocode').evaluate(el => el.classList.contains('wrap') && el.scrollWidth <= el.clientWidth + 1));
      await menuItem(/折り返し|Wrap/).click();
      await openFunctionMenu(page);
    }
    check(`${name}: Wrap is off before enabling it`, !/^✓/.test((await menuItem(/折り返し|Wrap/).textContent()).trim()));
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
    // REG-READING-LABELS: a JS-style rendering still copies the original pseudo-C.
    const shownMode = page.locator(phone ? '.nt-title-sub' : '#ui-function-panel-pseudocode-tab');
    const copy = phone ? page.locator('.nt-ins-actions [data-action="copy"]') : bar.locator(':scope > .ui-secondary-action').first();
    await page.waitForFunction(() => document.querySelector('.ui-reading-hint:not([hidden])'));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    check(`${name}: JS view identifies the displayed language and the copy source`,
      /^(疑似JS|Pseudo-JS)$/.test(await shownMode.innerText()) && /^(Cをコピー|Copy C)$/.test(await copy.innerText()));
    check(`${name}: reading mode is explained`, phone
      ? await page.locator('.nt-ins-note').isVisible() && (await page.locator('.nt-ins-note').innerText()).length > 20
      : await page.locator('.ui-reading-hint').isVisible());
    // REG-READER-HINT-FIT: at 320px the third line of the English
    // reader hint extended beyond the inspector's 44px box.
    if (vpName === 'phone-en') {
      const hint = page.locator('.nt-ins-note');
      // #10287: “original C” incorrectly promises the program's source code.
      check('English reader hint identifies the default copy as pseudo-C',
        /default copy.*original pseudo-C/i.test(await hint.innerText()));
      check('English reader hint fits at 320px',
        await hint.evaluate(el => el.scrollHeight <= el.clientHeight + 1));
    }
    check(`${name}: open find follows the new rows`, await page.locator('.ui-pseudocode-line.ui-find-active').count() === 1);
    await input.fill('memory.read');
    await openFunctionMenu(page);
    await menuItem(/JS風に読む|JS-style view/).click();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    check(`${name}: returning to C resets both labels`,
      /^(疑似C|Pseudo-C)$/.test(await shownMode.innerText()) && /^(コピー|Copy)$/.test(await copy.innerText()));
    check(`${name}: C view drops JS-only matches`, await page.locator('.ui-pseudocode-find-count').textContent() === '0/0');
    await page.locator('.ui-pseudocode-find-input').fill(target);
    await page.locator('.ui-pseudocode-find-input').press('Enter');
    await page.waitForTimeout(200);
    check(`${name}: Find accepts an instruction address`, await page.locator('.ui-pseudocode-line.selected').count() >= 1, target);

    const findOpener = phone ? page.locator('.nt-title') : page.getByRole('button', { name: /^(検索|Find)$/ });
    await input.press('Escape');
    check(`${name}: Escape restores the visible Find opener`, await findOpener.evaluate(el => el === document.activeElement));
    if (phone) { await openTitleMenu(page); await titleItem(page, /^(関数内を検索|Find in function)$/).click(); }
    else await findOpener.click();
    await page.locator('.ui-find-close').click();
    check(`${name}: closing Find by pointer restores the opener`, await findOpener.evaluate(el => el === document.activeElement));
    const reader = page.locator('.ui-pseudocode').first();
    await reader.focus();
    await page.keyboard.press('Control+f');
    await input.waitFor();
    await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true });
    check(`${name}: IME Escape leaves Find open`, await input.isVisible());
    await input.press('Escape');
    check(`${name}: Ctrl+F restores keyboard focus to the reader`, await reader.evaluate(el => el === document.activeElement));

    await page.mouse.move(width / 2, height * 0.7);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(250);
    const held = await (phone ? page.locator('.nt-title') : bar).boundingBox();
    check(`${name}: toolbar stays visible while the code scrolls`, !!held && held.y >= -1 && held.y < height * 0.3, String(held && Math.round(held.y)));
    if (vpName === 'tablet-en') {
      // REG-DEVICE-TABS: the sample adds Practice beside the seven tabs.
      await page.evaluate(async () => {
        const app = window.__app;
        await app.openSample();
        await app.symbolsReady;
        await app.ensureFunctions(app.codeRegion());
        const fn = app.symbols.functionList(app.codeRegion(), 50).find(f => f.name === '_apply_damage');
        window.__hexUi.router.navigate('/function/' + fn.addr + '/pseudocode');
      });
      const guide = page.locator('.ui-workspace-head').getByRole('button', { name: 'Practice' });
      await guide.waitFor();
      check(`${name}: REG-DEVICE-TABS: Runtime fits with Practice`,
        await page.locator('.ui-workspace-head [role="tablist"]').evaluate(el => {
          const tabs = [...el.querySelectorAll('[role="tab"]')];
          return tabs.at(-1)?.textContent.trim() === 'Runtime' && el.scrollWidth <= el.clientWidth + 1
            && tabs.every(t => t.clientWidth > 0 && t.scrollWidth <= t.clientWidth + 1);
        }));
      // In the built-in practice binary, generic navigation keeps a user's Hex
      // choice; an explicit Assembly action selects instructions for this visit.
      const sampleAddr = await page.evaluate(() => window.__hexUi.router.current.params.address);
      await page.evaluate(addr => {
        window.__hexUi.router.navigate('/code/' + addr);
        window.__app.setMode('hex');
        window.__hexUi.router.navigate('/function/' + addr + '/overview');
        window.__hexUi.router.navigate('/code/' + addr);
      }, sampleAddr);
      check(`${name}: normal code return keeps Hex`, await page.evaluate(() => window.__app.store.get('displayMode') === 'hex'));
      await page.evaluate(addr => window.__hexUi.router.navigate('/function/' + addr + '/overview'), sampleAddr);
      await page.getByRole('tab', { name: 'Assembly', exact: true }).click();
      await page.waitForFunction(() => window.__hexUi.router.current.route.id === 'code');
      check(`${name}: Assembly opens the requested function without changing the global Hex preference`,
        await page.evaluate(addr => window.__app.store.get('displayMode') === 'asm' && window.__app.preferredMode === 'hex'
          && window.__hexUi.router.current.params.address === addr, sampleAddr));
      await page.evaluate(addr => window.__hexUi.router.navigate('/function/' + addr + '/pseudocode'), sampleAddr);
      await page.evaluate(() => window.__hexUi.router.back());
      await page.waitForFunction(() => window.__hexUi.router.current.route.id === 'code' && !window.__hexUi.router._pendingRestore);
      check(`${name}: history restores Assembly but keeps the global Hex preference`,
        await page.evaluate(() => window.__app.store.get('displayMode') === 'asm' && window.__app.preferredMode === 'hex'));
      await page.evaluate(() => window.__hexUi.router.forward());
      // Folded #include lines precede the function and stay hidden on restore.
      await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
      await page.evaluate(() => window.__app.setMode('hex'));
      await page.locator('.ui-pseudocode').first().focus();
      await page.keyboard.press('Space');
      await page.waitForFunction(() => window.__hexUi.router.current.route.id === 'code');
      check(`${name}: the Space instruction toggle switches Hex to Assembly`,
        await page.evaluate(() => window.__app.store.get('displayMode') === 'asm' && window.__app.preferredMode === 'hex'));
      await page.evaluate(addr => window.__hexUi.router.navigate('/function/' + addr + '/pseudocode'), sampleAddr);
      await guide.click();
      await page.locator('.sheet .sample-guide').waitFor();
      check(`${name}: Practice opens from the header`, await page.locator('.sheet .sample-guide').isVisible());
    }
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
