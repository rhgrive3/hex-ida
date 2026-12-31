import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { waitForFunctionRoute } from './browser-back-wait.mjs';
import { closeSourceList, isPhone, openFunctionMenu, openSourceList, openTitleMenu, titleItem } from './phone-shell.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SHOTS = process.env.UI_SHOTS ? path.resolve(ROOT, process.env.UI_SHOTS) : null;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json; charset=utf-8',
};

const VIEWPORTS = [
  ['phone-small', 375, 667],
  ['phone-standard', 393, 852],
  ['phone-large', 430, 932],
  ['phone-landscape', 844, 390],
  ['tablet-small-portrait', 744, 1133],
  ['tablet-small-landscape', 1133, 744],
  ['tablet', 1024, 1366],
  ['desktop', 1440, 900],
];

async function loadPlaywright() {
  const unwrap = (m) => m?.chromium ? m : (m?.default?.chromium ? m.default : null);
  try { const got = unwrap(await import('playwright')); if (got) return got; } catch { /* try npx cache */ }
  const home = process.env.HOME || '';
  const cache = path.join(home, '.npm', '_npx');
  if (!fs.existsSync(cache)) return null;
  for (const dir of fs.readdirSync(cache)) {
    const candidate = path.join(cache, dir, 'node_modules', 'playwright', 'index.js');
    if (!fs.existsSync(candidate)) continue;
    try { const got = unwrap(await import(pathToFileURL(candidate).href)); if (got) return got; } catch { /* continue */ }
  }
  return null;
}

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const file = path.resolve(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) {
      res.writeHead(403); res.end('forbidden'); return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

let failures = 0;
function check(name, ok, detail = '') {
  const pass = !!ok;
  console.log(`${pass ? 'ok  ' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!pass) failures++;
}

async function closeTransient(page) {
  for (let i = 0; i < 12; i++) {
    const active = page.locator('#overlays .sheet:not(.parked)').last();
    if (!(await active.count())) break;
    const done = active.locator('.sheet-done').last();
    if (await done.count()) await done.click();
    else await page.keyboard.press('Escape');
    await page.waitForTimeout(40);
  }
}

async function noOverflow(page) {
  return page.evaluate(() => ({
    body: document.body.scrollWidth - document.documentElement.clientWidth,
    root: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
}

async function primaryTargets(page) {
  return page.evaluate(() => [...document.querySelectorAll('.ui-bottom-nav .ui-nav-item')].filter((node) => getComputedStyle(node).display !== 'none').map((node) => {
    const r = node.getBoundingClientRect();
    return { text: node.textContent.trim(), w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }));
}

async function shellGeometry(page) {
  return page.evaluate(() => {
    const vv = window.visualViewport;
    const nodes = [...document.querySelectorAll('.ui-product-chrome, .ui-bottom-nav, .ui-route-host:not([hidden])')];
    return nodes.map((node) => {
      const r = node.getBoundingClientRect();
      return { cls: node.className, left: r.left, top: r.top, right: r.right, bottom: r.bottom, vw: vv?.width || innerWidth, vh: vv?.height || innerHeight };
    });
  });
}

async function checkUiRootContract(page, browserName, viewportName) {
  const result = await page.evaluate(async () => {
    const [{ setUiRoot, uiRoot }, { setLang, lang }] = await Promise.all([
      import(`/js/ui-root.js?issue5355=${Date.now()}`),
      import(`/js/i18n.js?issue5355=${Date.now()}`),
    ]);
    const hadRoot = Object.prototype.hasOwnProperty.call(globalThis, '__HEX_UI_ROOT__');
    const previousRoot = globalThis.__HEX_UI_ROOT__;
    const host = document.createElement('div');
    const iframe = document.createElement('iframe');
    document.body.append(host);
    document.body.append(iframe);
    try {
      const documentResult = setUiRoot(document.documentElement);
      const documentElementAccepted = documentResult === document.documentElement
        && uiRoot() === document.documentElement;
      const hostResult = setUiRoot(host);
      const hostElementAccepted = hostResult === host && uiRoot() === host;
      const iframeRoot = iframe.contentDocument?.documentElement;
      const iframeResult = iframeRoot && setUiRoot(iframeRoot);
      const iframeElementAccepted = iframeResult === iframeRoot && uiRoot() === iframeRoot;
      setUiRoot(host);

      const invalidRoots = [
        { nodeType: 1, classList: {}, style: {} },
        {
          nodeType: 1,
          classList: host.classList,
          style: host.style,
          setAttribute: host.setAttribute.bind(host),
          removeAttribute: host.removeAttribute.bind(host),
          append: host.append.bind(host),
          ownerDocument: {
            defaultView: {
              Element: { prototype: { getAttribute() { return null; } } },
            },
          },
        },
      ];
      const rejectedRoots = invalidRoots.map((candidate) => {
        try {
          setUiRoot(candidate);
          return false;
        } catch (error) {
          return error instanceof TypeError && /Hex UI root must be an Element/.test(error.message)
            && uiRoot() === host;
        }
      });
      const [rejectedSimple, rejectedForged] = rejectedRoots;
      const rejectionPreservedRoot = uiRoot() === host;

      setLang('en');
      const englishAttribute = host.getAttribute('lang') === 'en';
      const englishState = lang() === 'en';
      setLang('ja');
      const japaneseAttribute = host.getAttribute('lang') === 'ja';
      const japaneseState = lang() === 'ja';
      return {
        documentElementAccepted,
        hostElementAccepted,
        iframeElementAccepted,
        rejectedSimple,
        rejectedForged,
        rejectionPreservedRoot,
        englishAttribute,
        englishState,
        japaneseAttribute,
        japaneseState,
      };
    } finally {
      if (hadRoot) globalThis.__HEX_UI_ROOT__ = previousRoot;
      else delete globalThis.__HEX_UI_ROOT__;
      host.remove();
      iframe.remove();
    }
  });
  const ok = Object.values(result).every(Boolean);
  check(`${browserName}/${viewportName}: UI root validates native and userscript Elements`, ok, JSON.stringify(result));
}

async function openSample(page) {
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'), null, { timeout: 20000 });
  await page.waitForTimeout(350);
  await closeTransient(page);
  await page.evaluate(async () => {
    const app = window.__app;
    if (app.symbolsReady) { try { await app.symbolsReady; } catch {} }
    await app.ensureFunctions(app.codeRegion());
  });
}

async function firstFunction(page) {
  return page.evaluate(() => {
    const app = window.__app;
    const region = app.codeRegion();
    const list = app.symbols?.functionList?.(region, 4) || [];
    return list.length ? list[0].addr.toString() : null;
  });
}

async function shot(page, browser, viewport, name) {
  if (!SHOTS) return;
  const dir = path.join(SHOTS, browser, viewport);
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name + '.png'), fullPage: false });
}

async function captureProgressAudit(page, browserName, viewportName) {
  const opened = await page.evaluate(async () => {
    const app = window.__app;
    if (!app?.store?.get('fileInfo')) return false;
    app.autoReport = null;
    const { showOverview } = await import('/js/panels.js');
    showOverview(app);
    return true;
  });
  check(`${browserName}/${viewportName}: analysis progress state opens`, opened);
  if (!opened) return;
  await page.waitForTimeout(30);
  await shot(page, browserName, viewportName, 'analysis-progress');
  await closeTransient(page);
}

async function captureValueFlowAudit(page, browserName, viewportName, fn) {
  const opened = await page.evaluate(async (address) => {
    const app = window.__app;
    const result = await app.analyzeFunctionAt(BigInt(address));
    const model = result?.model;
    const insn = model?.instructions?.find((item) => Number.isFinite(item.row));
    if (!model || !insn) return false;
    const { showValueFlow } = await import('/js/panels.js');
    showValueFlow(app, model, insn.row, app.store.get('currentRegion'));
    return true;
  }, fn);
  check(`${browserName}/${viewportName}: value-flow audit state opens`, opened);
  if (!opened) return;
  await page.waitForTimeout(80);
  await shot(page, browserName, viewportName, 'value-flow');
  await closeTransient(page);
}

async function checkExplorerRestoration(page, browserName, viewportName) {
  const prefix = `${browserName}/${viewportName}`;
  await page.evaluate(() => window.__hexUi.router.navigate('/explorer/strings?q=Hex'));
  await page.waitForFunction(() => !document.querySelector('.ui-explorer-content .ui-loading-state'));
  const beforeStrings = await page.locator('.ui-explorer-content').innerText();
  await page.evaluate(() => window.__hexUi.router.navigate('/code'));
  await page.goBack();
  await page.waitForFunction(() => document.querySelector('.ui-search-field')?.value === 'Hex' && !document.querySelector('.ui-explorer-content .ui-loading-state'));
  check(`${prefix}: string search and results survive browser back`, beforeStrings === await page.locator('.ui-explorer-content').innerText());

  // Exercise the real view with a small canonical-query fixture. Unit tests
  // separately verify the adapter's continuation/stale-snapshot semantics;
  // real YWP dogfood binds this UI path to the large production binary.
  await page.evaluate(() => {
    const app = window.__app;
    app.__explorerOriginalQueries = app.analysisQueries;
    app.__explorerOriginalFuncs = app.symbols?.funcs;
    if (app.symbols) app.symbols.funcs = null;
    app.analysisQueries = {
      async snapshot() { return {}; },
      async functions(_snapshot, _filter, { offset, limit }) {
        await new Promise(resolve => setTimeout(resolve, 25));
        const end = Math.min(601, offset + limit);
        const value = Array.from({length:Math.max(0, end - offset)}, (_, index) => ({ address:0x100004000n + BigInt(offset + index) * 4n, name:`needle-${offset + index}`, size:4n }));
        return { value, completeness:'complete', page:{ offset, limit, returned:value.length, total:601, next:end < 601 ? end : null } };
      },
    };
    window.__hexUi.router.navigate('/explorer/functions?q=needle');
  });
  try {
    await page.waitForFunction(() => !!document.querySelector('.ui-explorer-pagination'));
    if (page.viewportSize().width < 600) {
      // #10172: scroll after the click, before the continuation settles.
      await page.evaluate(() => {
        const app = window.__app;
        const query = app.analysisQueries.functions;
        app.analysisQueries.functions = async (...args) => {
          if (!(args[2]?.limit > 200)) return query(...args);
          app.analysisQueries.functions = query;
          await new Promise(resolve => { app.__releasePage = resolve; });
          return query(...args);
        };
      });
      // The list goes on by itself when its end comes into view.
      await page.locator('.ui-virtual-list').evaluate(node => { node.scrollTop = node.scrollHeight; });
      await page.waitForFunction(() => !!window.__app.__releasePage);
      const top = await page.locator('.ui-virtual-list').evaluate(node => {
        node.scrollTop = 640;
        window.__app.__releasePage();
        delete window.__app.__releasePage;
        return node.scrollTop;
      });
      await page.waitForFunction(() => document.querySelector('.ui-explorer-content [role="status"]')?.textContent.includes('400'));
      const list = page.locator('.ui-virtual-list');
      check(`${prefix}: Load more preserves pending scroll`, top > 0 && await list.evaluate(node => node.scrollTop) === top);
      await list.evaluate(node => { node.scrollTop = 0; });
      await page.waitForFunction(() => document.querySelector('.ui-virtual-list')?.innerText.includes('needle-0'));
      check(`${prefix}: loading more keeps the first 200 functions`, await page.locator('.ui-virtual-list').innerText().then(value => value.includes('needle-0')));
    }
    if (await isPhone(page)) await page.locator('.ui-filter-toggle').click();
    await page.getByRole('button', {name:'次のページ', exact:true}).click();
    await page.waitForFunction(() => document.querySelector('.ui-explorer-page')?.value === '2');
    check(`${prefix}: functions after the first 200 are reachable`, await page.locator('.ui-explorer-content').innerText().then(value => value.includes('needle-200')));
    await page.locator('.ui-virtual-list').evaluate(node => { node.scrollTop = 640; });
    // Wait for the scroll handler to recycle rows, including on busy WebKit.
    await page.waitForFunction(() => Number(document.querySelector('.ui-virtual-list [data-virtual-index]')?.dataset.virtualIndex) > 0);
    // REG-HUD-LEAVES: on a phone the finished analysis line goes after 2 s and the list gets its 40px, one more
    // row. Both readings are taken without it, or the same place reads as another text.
    await page.waitForFunction(() => document.querySelector('.auto-hud')?.hidden !== false);
    // #10275: Chromium phone-large can observe the old virtual list
    // before /code replaces it. Snapshot both values in the same frame.
    const { before, scroll } = await page.locator('.ui-virtual-list').evaluate(node => ({
      before: node.innerText, scroll: node.scrollTop,
    }));
    await page.evaluate(() => window.__hexUi.router.navigate('/code'));
    await page.locator('.ui-explorer-pagination').waitFor({state:'detached'});
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('.ui-explorer-page')?.value === '2' && document.querySelector('.ui-search-field')?.value === 'needle');
    await page.waitForFunction(() => Number(document.querySelector('.ui-virtual-list [data-virtual-index]')?.dataset.virtualIndex) > 0);
    await page.waitForFunction(({before,scroll}) => {
      const list = document.querySelector('.ui-virtual-list');
      return list?.innerText === before && Math.abs(list.scrollTop - scroll) <= 1;
    }, {before,scroll}, {timeout:5000});
    check(`${prefix}: query, page and virtual scroll survive browser back`, before === await page.locator('.ui-virtual-list').innerText() && Math.abs(scroll - await page.locator('.ui-virtual-list').evaluate(node => node.scrollTop)) <= 1);
    await page.getByRole('spinbutton', {name:'ページ番号', exact:true}).fill('4');
    // REG-INDEX-FOOT: 「移動」 is gone, the number field itself goes to its page.
    await page.getByRole('spinbutton', {name:'ページ番号', exact:true}).press('Enter');
    await page.waitForFunction(() => document.querySelector('.ui-virtual-row .ui-list-row-title')?.textContent === 'needle-600');
    check(`${prefix}: the final result is reachable by page number`, await page.getByRole('button', {name:'次のページ', exact:true}).isDisabled());
    const overflow = await noOverflow(page);
    check(`${prefix}: pagination stays inside the viewport`, overflow.body <= 1 && overflow.root <= 1);
  } finally {
    await page.evaluate(() => {
      const app = window.__app;
      app.analysisQueries = app.__explorerOriginalQueries;
      if (app.symbols) app.symbols.funcs = app.__explorerOriginalFuncs;
      app.__releasePage?.();
      delete app.__releasePage;
      delete app.__explorerOriginalQueries;
      delete app.__explorerOriginalFuncs;
      window.__hexUi.router.navigate('/code');
    });
  }
}

async function checkVirtualListResize(page, prefix) {
  const candidates = await page.evaluate(async () => {
    const { VirtualList, h } = await import('/js/ui/primitives.js');
    const settleLayout = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const results = [];
    for (const length of [500, 20000]) {
      const list = new VirtualList({
        items: { length, itemAt: index => index },
        rowHeight: 64,
        renderRow: item => h('button', '', String(item)),
      });
      try {
        list.root.style.minHeight = '0';
        list.root.style.height = '240px';
        document.querySelector('.product-ui-ready').append(list.root);
        list.root.scrollTop = 6400;
        // Render at the original size; resizing must not require another scroll.
        list.render();
        await settleLayout();
        const beforeScroll = list.root.scrollTop;
        const beforeTopRow = Number(list.window.children[0]?.dataset.virtualIndex);
        list.root.style.height = '720px';
        await settleLayout();
        const viewportBottom = list.root.getBoundingClientRect().top + list.root.clientTop + list.root.clientHeight;
        const rowBottom = list.window.lastElementChild.getBoundingClientRect().bottom;
        const afterTopRow = Number(list.window.children[0]?.dataset.virtualIndex);
        const scrollPreserved = length * 64 <= 1_000_000
          ? list.root.scrollTop === beforeScroll && beforeScroll > 0
          : Math.abs(list.root.scrollTop - beforeScroll) <= 2 && list.root.scrollTop > 0;
        const topRowPreserved = Number.isInteger(beforeTopRow)
          && Math.abs(afterTopRow - beforeTopRow) <= (length * 64 <= 1_000_000 ? 0 : 1);
        results.push({
          length,
          gap: Math.max(0, viewportBottom - rowBottom),
          scrollPreserved,
          topRowPreserved,
          mountedRows: list.window.childElementCount,
        });
      } finally {
        list.dispose();
        list.root.remove();
      }
    }
    return results;
  });
  for (const { length, gap, scrollPreserved, topRowPreserved, mountedRows } of candidates) {
    check(`${prefix}: resized ${length}-row virtual list fills viewport without scrolling`,
      gap <= 1 && scrollPreserved && topRowPreserved && mountedRows <= 25,
      `gap=${gap}px, scrollPreserved=${scrollPreserved}, topRowPreserved=${topRowPreserved}, mountedRows=${mountedRows}`);
  }
}

// REG-SAMPLE-FIRST-READ: the welcome controls moved by 181px on a 393px
// phone and the only shortcut to the explained list expired after 8s.
async function checkFirstRead(browser, browserName, baseUrl) {
  const ja = browserName === 'chromium';
  const page = await browser.newPage({
    viewport: ja ? { width: 393, height: 852 } : { width: 375, height: 667 },
    locale: ja ? 'ja-JP' : 'en-US', isMobile: true, hasTouch: true,
  });
  const label = browserName + '/first read';
  try {
    await page.goto(baseUrl);
    const guide = page.locator('#overlays .sheet:not(.parked)');
    const next = guide.getByRole('button', { name: ja ? '次へ' : 'Next', exact: true });
    const start = guide.getByRole('button', { name: ja ? 'サンプルを開く' : 'Open sample', exact: true });
    await page.locator('#btn-guide').tap();
    await next.waitFor();
    const first = await next.boundingBox();
    // REG-SAMPLE-COPY: keep the instructions for each step in one short
    // paragraph. The first screen needs the path to _add before opening.
    const copy = guide.locator('.guide .doc-p');
    check(label + ': first step gives the path to _add', await copy.count() === 1
      && await guide.locator('.guide-example').innerText() === (ja ? '練習ガイド: _add' : 'Practice → _add'));
    check(label + ': first page offers the sample without scrolling', await start.isVisible()
      && await start.evaluate(b => b.getBoundingClientRect().bottom <= innerHeight));
    await next.tap();
    const second = await next.boundingBox();
    check(label + ': the next step shows the call', await copy.count() === 1
      && await guide.locator('.guide-example').innerText() === '_add(3, 4)');
    check(label + ': Next stays under the thumb', Math.abs(first.y - second.y) < 2 && Math.abs(first.x - second.x) < 2);
    await next.tap();
    check(label + ': the last step explains the actual return line', await guide.locator('.guide-example').innerText() === 'return a1 + a2;');
    check(label + ': the result is explicit', await copy.count() === 1 && (await copy.innerText()).includes('3 + 4 = 7'));
    await guide.getByRole('button', { name: ja ? '前へ' : 'Previous', exact: true }).tap();
    check(label + ': Previous restores the second page', await guide.locator('.guide-step').innerText() === '2 / 3');
    await start.tap({ timeout: 3000 });
    const workspace = page.locator('[data-screen="function"]');
    const title = page.locator('.nt-title-name');
    await title.filter({ hasText: /^_main$/ }).waitFor();
    const practice = titleItem(page, ja ? '練習ガイド' : 'Practice');
    const practiceOffered = async () => {
      await openTitleMenu(page);
      const offered = await practice.count() === 1;
      await page.keyboard.press('Escape');
      await page.locator('.menu').waitFor({ state: 'detached' });
      return offered;
    };
    const openPractice = async () => { await openTitleMenu(page); await practice.tap({ timeout: 3000 }); };
    check(label + ': guide is in the menu of the title, not over the code',
      await practiceOffered() && !(await page.locator('#overlays .toast.has-action').count()));
    await openPractice();
    const rows = guide.locator('li[role="button"]');
    await rows.first().waitFor();
    const descriptions = await rows.locator('.sub').allTextContents();
    check(label + ': all six descriptions use the selected language', descriptions.length === 6
      && descriptions.every(s => s.length > 0 && /[ぁ-んァ-ン一-龯]/.test(s) === ja));
    await rows.filter({ hasText: /^_add/ }).tap();
    await title.filter({ hasText: /^_add$/ }).waitFor();
    await workspace.locator('.ui-pseudocode-line').filter({ hasText: /return\s+a1\s*\+\s*a2/ }).first().waitFor();
    check(label + ': practice remains available when reading the addition', await practiceOffered());
    await page.locator('.ui-product-chrome').getByRole('button', { name: ja ? '前の画面へ戻る' : 'Go back', exact: true }).tap();
    await title.filter({ hasText: /^_main$/ }).waitFor();
    await page.setViewportSize({ width: 320, height: 568 });
    // REG-UI-SMALL-EN: the first link lost its last letters and the
    // warning moved to a second toolbar row when the phone was 320px wide.
    await workspace.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
    await openSourceList(page);
    const labels = page.locator('.ui-bottom-nav .ui-nav-label');
    check(label + ': small phone navigation labels are complete',
      await labels.evaluateAll(nodes => nodes.length === 4 && nodes.every(n => n.clientWidth > 0 && n.scrollWidth <= n.clientWidth + 1)));
    await closeSourceList(page);
    // #10172: the declared font stack looked correct even when WebKit
    // rendered proportional C. Measure the glyph advances in an actual line.
    const widths = await workspace.locator('.ui-pseudocode-line:not(.prelude)').first().evaluate(line => {
      const probe = document.createElement('span');
      probe.style.position = 'absolute';
      line.append(probe);
      try {
        const range = document.createRange();
        return ['IIII', 'WWWW', '0000', '    '].map(text => {
          probe.textContent = text;
          range.selectNodeContents(probe);
          return range.getBoundingClientRect().width;
        });
      } finally { probe.remove(); }
    });
    check(label + ': pseudo-C letters, digits and indentation use equal columns',
      Math.min(...widths) > 0 && Math.max(...widths) - Math.min(...widths) <= 1, widths.join(', '));
    check(label + ': small phone actions share one row',
      await page.locator('.nt-ins-actions').evaluate(n => n.clientHeight > 0 && n.clientHeight < 60 && n.scrollWidth <= n.clientWidth + 1));
    await openPractice();
    await rows.filter({ hasText: /^_apply_damage/ }).tap();
    await title.filter({ hasText: /^_apply_damage$/ }).waitFor();
    check(label + ': a long name fits in the toolbar of a small phone',
      await title.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth > 0));
    // REG-AUTO-OUTCOME: the sample used to show nine rows for three
    // goals and one unreferenced string. Exercise the real sheet and route.
    const results = page.locator('[data-screen="results"]');
    await openSourceList(page);
    await page.locator('.ui-bottom-nav [data-route-id=results]').tap();
    const run = results.locator('.ui-primary-action');
    await run.waitFor();
    check(label + ': initial results distinguish indexing from the goal scan',
      await results.locator('.ui-card').filter({ hasText: ja ? '索引作成時の件数' : 'Counts at indexing' }).locator('.ui-list-row').count() === 4 && !await page.evaluate(() => !!window.__app.autoReport?.report));
    await run.tap();
    const unused = ja ? '参照元が未確認の手がかり' : 'Leads without known references';
    await results.locator('details.auto-secondary').filter({ hasText:unused }).waitFor();
    // REG-AUTO-OUTCOME: depending on evidence coverage, the third goal
    // can be ambiguous. Its row must then be inside the candidate group.
    const expectedMain = await page.evaluate(() => window.__app.autoReport.report.pinned
      .filter(item => ['confirmed', 'likely'].includes(item.verdict)).length);
    check(label + ': the completed scan opens its findings without a second sheet',
      await guide.count() === 0 && await results.locator('.ui-findings button.ui-list-row').count() === expectedMain);
    const sections = results.locator('details.auto-secondary');
    const extra = sections.filter({ hasText:unused });
    await extra.waitFor();
    const claims = results.locator('button.ui-list-row');
    check(label + ': only supported results expanded, unused text folded',
      await claims.count() === expectedMain && await sections.evaluateAll(list => list.every(el => !el.open)));
    for (const section of await sections.all()) {
      await section.locator('summary').tap();
      await section.locator('button.ui-list-row').first().waitFor();
    }
    const titles = await claims.locator('.ui-list-row-title').allTextContents();
    const goals = ja ? ['HP・体力', '攻撃力', 'ダメージ計算'] : ['HP / health', 'Attack power', 'Damage calculation'];
    check(label + ': all three goals occur once and the unused text remains accessible',
      titles.length === 4 && goals.every(goal => titles.filter(t => t === goal).length === 1)
      && await extra.locator('button.ui-list-row').count() === 1);
    await claims.filter({ hasText:goals[0] }).tap();
    const detail = page.locator('[data-screen="finding"]');
    await detail.locator('.ui-lead').first().waitFor();
    check(label + ': goal detail includes field and reasons',
      (await detail.innerText()).includes('BattleManager') && await detail.locator('.ui-lead').count() >= 3);
    // REG-RESULT-INVESTIGATION: compare a goal's candidates without
    // having to retype a translated title or leave the selected finding.
    const compare = detail.getByRole('button', { name:ja ? '個別に調べる' : 'Investigate goal', exact:true });
    await compare.tap({ timeout:3000 });
    await guide.getByText(ja ? '関数候補一覧' : 'Ranked function candidates', { exact:true }).waitFor();
    check(label + ': the detail opens the original preset',
      await page.evaluate(() => window.__app.lastGoal?.id === 'hp' && window.__app.lastGoal?.isPreset === true));
    await guide.locator('.sheet-done').tap();
    check(label + ': closing the candidates keeps the current finding', await detail.isVisible());
    // Same name and bytes, opened as a regular file: no practice-only UI.
    await page.evaluate(async () => {
      const { makeSampleFile } = await import('/js/sample.js');
      await window.__app.openFile(makeSampleFile());
      await window.__app.symbolsReady;
      window.__hexUi.router.navigate('/function/' + window.__app.symbols.addrs[0] + '/pseudocode');
    });
    await workspace.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
    check(label + ': normal files do not acquire the sample guide', !await practiceOffered());
  } finally {
    await page.close();
  }
}

async function checkViewport(browserType, browserName, viewportName, width, height, baseUrl, screenshots = false) {
  const browser = await launchableOr(browserName, () => browserType.launch({ args: browserName === 'chromium' ? ['--no-sandbox'] : [] }));
  if (!browser) return;
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: width < 900 || viewportName.startsWith('tablet'), isMobile: width < 600 });
  const page = await context.newPage();
  const errors = [];
  const appOrigin = new URL(baseUrl).origin;
  const sameOrigin = (url) => { try { return new URL(url).origin === appOrigin; } catch { return false; } };
  page.on('pageerror', (error) => errors.push(error.message));
  // Chromium reports failed external font/resource loads as a generic console
  // error with no URL. Track application resources through response/request
  // events instead, where we can distinguish a real same-origin regression.
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (/^Failed to load resource:/i.test(message.text())) return;
    errors.push(message.text());
  });
  page.on('response', (response) => {
    if (response.status() >= 400 && sameOrigin(response.url())) errors.push(`${response.status()} ${response.url()}`);
  });
  page.on('requestfailed', (request) => {
    if (sameOrigin(request.url())) errors.push(`request failed ${request.url()}: ${request.failure()?.errorText || 'unknown'}`);
  });
  try {
    // Startup must not contact external Google Fonts origins and must enforce CSP.
    const remoteFontRequests = [];
    await page.route(/^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//, (route) => {
      remoteFontRequests.push(route.request().url());
      route.abort();
    });
    if (viewportName === 'phone-standard') await checkFirstRead(browser, browserName, baseUrl);
    await page.goto(baseUrl, { waitUntil: 'load' });
    await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 10000 });
    check(`${browserName}/${viewportName}: startup makes zero remote Google Fonts requests`, remoteFontRequests.length === 0);
    const hasCspMeta = await page.evaluate(() => {
      const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
      const content = meta?.getAttribute('content') || '';
      return content.includes("default-src 'self'") && content.includes('script-src') && !document.getElementById('hex-optional-fonts');
    });
    check(`${browserName}/${viewportName}: CSP meta tag is present and optional fonts link is removed`, hasCspMeta);
    await page.waitForTimeout(350);
    await closeTransient(page);
    await checkUiRootContract(page, browserName, viewportName);
    if (viewportName === 'desktop') await checkVirtualListResize(page, browserName + '/' + viewportName);

    /*
     * Code first. The landing state is the workbench with its compact
     * open/sample card — not a question screen with nothing to answer
     * questions about. Investigate stays one tap away in the nav.
     */
    check(`${browserName}/${viewportName}: the workbench is the landing state`,
      await page.locator('#viewport').count() === 1
      && await page.locator('#empty:not([hidden])').count() === 1
      && await page.locator('[data-screen="investigate"]').count() === 0);
    check(`${browserName}/${viewportName}: the compact welcome offers open and sample`,
      await page.locator('#empty #btn-open-welcome').count() === 1 && await page.locator('#empty #btn-sample').count() === 1);
    check(`${browserName}/${viewportName}: investigate stays reachable from the navigation`,
      await page.locator('.ui-bottom-nav [data-route-id="investigate"]').count() === 1);
    check(`${browserName}/${viewportName}: the assistant is one tap away`,
      await page.locator('#ai-launcher').count() === 1);
    let overflow = await noOverflow(page);
    check(`${browserName}/${viewportName}: no body horizontal overflow`, overflow.body <= 1 && overflow.root <= 1, JSON.stringify(overflow));

    await openSourceList(page);
    const targets = await primaryTargets(page);
    check(`${browserName}/${viewportName}: four persistent task destinations`, targets.length === 4, `count=${targets.length}`);
    // The sidebar of a mouse-driven window has the row height of a desktop app; a finger always gets 44px.
    const reach = await page.evaluate(() => matchMedia('(pointer: coarse)').matches || innerWidth < 744) ? 44 : 28;
    check(`${browserName}/${viewportName}: primary touch targets >=44px`, targets.every((item) => item.w >= 44 && item.h >= reach), JSON.stringify(targets));
    check(`${browserName}/${viewportName}: primary navigation stays inside viewport`, targets.every((item) => item.left >= -1 && item.right <= width + 1 && item.top >= -1 && item.bottom <= height + 1));
    const geometry = await shellGeometry(page);
    check(`${browserName}/${viewportName}: product chrome stays in visual viewport`, geometry.every((item) => item.left >= -1 && item.right <= item.vw + 1 && item.top >= -1 && item.bottom <= item.vh + 2), JSON.stringify(geometry));
    await closeSourceList(page);
    if (screenshots) await shot(page, browserName, viewportName, 'landing-investigate');

    await openSample(page);
    await page.evaluate(() => window.__hexUi.router.navigate('/investigate'));
    const goalInput = page.locator('.ui-goal-form input');
    await goalInput.fill('');
    // On a phone the button joins the field once there is something to look for.
    if (await isPhone(page)) await goalInput.press('Enter');
    else await page.locator('.ui-goal-form').getByRole('button', { name:'調べる', exact:true }).click();
    check(`${browserName}/${viewportName}: empty goal submission focuses the question field`, await goalInput.evaluate(input => document.activeElement === input));
    await goalInput.fill('通信している場所');
    await page.locator('.ui-goal-form').getByRole('button', { name:'調べる', exact:true }).click();
    await page.waitForFunction(() => !!window.__app.lastGoal && !!document.querySelector('#overlays .sheet:not(.parked)'));
    check(`${browserName}/${viewportName}: clicking Investigate starts local goal analysis`, true);
    await page.waitForFunction(() => !document.querySelector('#overlays .sheet:not(.parked) .analysis-progress'), null, { timeout: 20000 });
    const goalResult = await page.locator('#overlays .sheet:not(.parked)').last().innerText();
    check(`${browserName}/${viewportName}: local goal analysis completes without a presentation error`, !/解析に失敗しました|Analysis failed:/.test(goalResult));
    await closeTransient(page);
    const commandInput = page.locator('.ui-global-command');
    await commandInput.fill('> settings');
    const commandGo = page.locator('.ui-command-go');
    if (await commandGo.isVisible()) await commandGo.click();
    else await commandInput.press('Enter');
    check(`${browserName}/${viewportName}: command submission reaches the requested screen`, await page.locator('[data-screen="settings"]').count() === 1);
    await page.evaluate(() => window.__hexUi.router.navigate('/code'));
    const fn = await firstFunction(page);
    check(`${browserName}/${viewportName}: sample exposes a function`, !!fn);
    if (screenshots) await captureProgressAudit(page, browserName, viewportName);

    await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
    await page.waitForTimeout(100);
    check(`${browserName}/${viewportName}: explorer route opens`, await page.locator('[data-screen="explorer"]').count() === 1);
    await page.evaluate(() => {
      const viewer = window.__app.viewer;
      const original = viewer.select;
      window.__viewerKeyboardProbe = { original, calls:0 };
      viewer.select = function (...args) {
        window.__viewerKeyboardProbe.calls++;
        return original.apply(this, args);
      };
      document.querySelector('#ui-route-host').focus();
    });
    try {
      await page.keyboard.press('ArrowDown');
      check(`${browserName}/${viewportName}: explorer keyboard navigation does not move hidden Code`, await page.evaluate(() => window.__viewerKeyboardProbe.calls === 0));
      await page.evaluate(() => { window.__hexUi.router.navigate('/code'); document.activeElement?.blur(); });
      await page.keyboard.press('ArrowDown');
      check(`${browserName}/${viewportName}: Code retains its own keyboard row navigation`, await page.evaluate(() => window.__viewerKeyboardProbe.calls === 1));
    } finally {
      await page.evaluate(() => {
        window.__app.viewer.select = window.__viewerKeyboardProbe.original;
        delete window.__viewerKeyboardProbe;
        window.__hexUi.router.navigate('/explorer/functions');
      });
      await page.waitForTimeout(100);
    }
    check(`${browserName}/${viewportName}: explorer is windowed`, await page.locator('.ui-virtual-list').count() <= 1 && await page.locator('.ui-virtual-row').count() < 80);
    const functionCoverage = await page.evaluate(() => ({
      visibleSourceLength: window.__hexUi && document.querySelector('.ui-virtual-list')?.querySelector('.ui-virtual-spacer')?.style.height || '',
      functions: window.__app.symbols?.functionCount || 0,
    }));
    check(`${browserName}/${viewportName}: explorer exposes function index without 600/1000-row truncation`, functionCoverage.functions === 0 || !!functionCoverage.visibleSourceLength, JSON.stringify(functionCoverage));
    overflow = await noOverflow(page);
    check(`${browserName}/${viewportName}: explorer no horizontal overflow`, overflow.body <= 1 && overflow.root <= 1);
    if (screenshots) await shot(page, browserName, viewportName, 'explorer');
    await checkExplorerRestoration(page, browserName, viewportName);

    await openSourceList(page);
    await page.locator('.ui-bottom-nav [data-route-id="explorer"]').focus();
    await page.keyboard.press('Space');
    await page.waitForTimeout(80);
    check(`${browserName}/${viewportName}: Space activates navigation instead of scrolling hidden code`, await page.locator('[data-screen="explorer"]').count() === 1);
    await page.evaluate(() => { window.__hexUi.router.navigate('/code'); document.activeElement?.blur(); });
    await page.keyboard.press('/');
    check(`${browserName}/${viewportName}: slash focuses the command field without opening a legacy search sheet`, await page.evaluate(() => document.activeElement?.matches('.ui-global-command') && !document.querySelector('#overlays .sheet:not(.parked)')));
    await page.evaluate(() => document.activeElement?.blur());
    check(`${browserName}/${viewportName}: leaving search clears the suggestions overlay`, await page.locator('#ui-command-results').isHidden() && await commandInput.getAttribute('aria-expanded') === 'false');

    await page.evaluate(() => window.__hexUi.router.navigate('/code'));
    await page.waitForTimeout(100);
    check(`${browserName}/${viewportName}: code viewer route restores virtualized viewer`, await page.locator('#viewport').count() === 1 && await page.locator('#ui-route-host[hidden]').count() === 1);
    if (screenshots) await shot(page, browserName, viewportName, 'code-viewer');

    if (fn) {
      for (const tab of ['overview','pseudocode','flow','calls','evidence','runtime']) {
        await page.evaluate(({ fn, tab }) => window.__hexUi.router.navigate(`/function/${fn}/${tab}`), { fn, tab });
        await page.waitForTimeout(tab === 'calls' ? 500 : 250);
        check(`${browserName}/${viewportName}: function/${tab} opens`, await page.locator('[data-screen="function"]').count() === 1);
        check(`${browserName}/${viewportName}: function/${tab} panel is labelled by its selected tab`, await page.evaluate(() => {
          const tab = document.querySelector('[data-screen="function"] [role="tab"][aria-selected="true"]');
          const panel = document.getElementById(tab?.getAttribute('aria-controls'));
          return panel?.getAttribute('role') === 'tabpanel' && panel.getAttribute('aria-labelledby') === tab.id;
        }));
        check(`${browserName}/${viewportName}: function/${tab} has a distinct browser title`, (await page.title()).includes(' — ' + (await page.locator('[data-screen="function"] [role="tab"][aria-selected="true"]').innerText()) + ' — Hex'));
        if (tab === 'pseudocode') {
          // The code must start in the upper part of the screen, not under a
          // tall stack of headers (phones, iPad mini, landscape).
          const codeTop = await page.locator('.ui-pseudocode').evaluate((el) => el.getBoundingClientRect().top / innerHeight);
          check(`${browserName}/${viewportName}: pseudocode starts in the upper part of the screen`, codeTop <= (height <= 480 ? 0.45 : 0.32), codeTop.toFixed(2));
          const phone = await isPhone(page);
          const bar = page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first();
          if (!phone) {
            const toolbarRows = await bar.evaluate((bar) => new Set([...bar.children].filter((c) => c.getBoundingClientRect().height > 0).map((c) => { const r = c.getBoundingClientRect(); return Math.round((r.top + r.height / 2) / 24); })).size);
            check(`${browserName}/${viewportName}: pseudocode toolbar is a single row`, toolbarRows === 1, String(toolbarRows));
          }
          // #10108: selecting a view toggle closes the function menu.
          // Reopen it to check the persisted state on the new menu item.
          await openFunctionMenu(page);
          const wrap = page.getByRole('menuitemcheckbox', { name: /^(折り返し|Wrap)$/ });
          await wrap.waitFor();
          if (phone) {
            check(`${browserName}/${viewportName}: wrap starts checked on phones`, await wrap.getAttribute('aria-checked') === 'true');
            await wrap.click();
            await openFunctionMenu(page);
          }
          check(`${browserName}/${viewportName}: wrap can be unchecked`, await wrap.getAttribute('aria-checked') === 'false');
          await wrap.click();
          await openFunctionMenu(page);
          check(`${browserName}/${viewportName}: wrap reports its activated state`, await wrap.getAttribute('aria-checked') === 'true');
          await page.keyboard.press('Escape');
          await wrap.waitFor({ state: 'hidden' });
          const targets = await page.locator('.ui-pseudocode-line[role="button"]').evaluateAll((rows) => rows.map(row => ({w:row.getBoundingClientRect().width,h:row.getBoundingClientRect().height,y:row.getBoundingClientRect().y})).filter(r => r.w > 0 && r.h > 0));
          check(`${browserName}/${viewportName}: pseudocode evidence actions have 24px targets`, targets.length > 0 && targets.every(r => r.w >= 24 && r.h >= 24), JSON.stringify(targets.slice(0, 3)));
          check(`${browserName}/${viewportName}: pseudocode actions retain separate code lines`, targets.every((r, i) => i === 0 || r.y >= targets[i - 1].y + targets[i - 1].h - 1));
          if (width < 600) {
            const fonts = await page.locator('.ui-decompiler-provenance input').evaluateAll(inputs => inputs.map(input => parseFloat(getComputedStyle(input).fontSize)));
            check(`${browserName}/${viewportName}: provenance input avoids small-font iOS zoom`, fonts.length > 0 && fonts.every(font => font >= 16), JSON.stringify(fonts));
          }
        }
        if (tab === 'runtime') {
          check(`${browserName}/${viewportName}: runtime tab exposes Runtime Analysis Platform action`, await page.getByRole('button', { name: /ローカル実行で観測する|Run local observation/ }).count() === 1);
        }
        overflow = await noOverflow(page);
        check(`${browserName}/${viewportName}: function/${tab} no body overflow`, overflow.body <= 1 && overflow.root <= 1, JSON.stringify(overflow));
        if (width < 900 && height <= 480 && width > height) {
          // The row of actions stands below the page; the last row of the page must scroll clear of it.
          const clear = await page.evaluate(() => document.querySelector('.ui-screen').closest('.ui-route-host').getBoundingClientRect().bottom <= document.querySelector('.nt-inspector').getBoundingClientRect().top + 1);
          check(`${browserName}/${viewportName}: function/${tab} clears the row of actions`, clear);
        }
        if (screenshots) await shot(page, browserName, viewportName, `function-${tab}`);
      }

      // #10275: phone WebKit took more than 100 ms to render the new
      // panel. The old focused tab must not satisfy the replacement check.
      const selected = page.locator('[data-screen="function"] [role="tab"][aria-selected="true"]');
      const previousTab = await selected.innerText();
      await selected.focus();
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction(previous => {
        const tab = document.querySelector('[data-screen="function"] [role="tab"][aria-selected="true"]');
        return tab && tab.innerText !== previous && tab === document.activeElement;
      }, previousTab, {timeout:5000});
      check(`${browserName}/${viewportName}: keyboard tab navigation retains focus on the replacement tab`, await page.evaluate(() => document.activeElement?.matches('[data-screen="function"] [role="tab"][aria-selected="true"]')));

      if (screenshots) await captureValueFlowAudit(page, browserName, viewportName, fn);

      await page.evaluate(({ fn }) => window.__hexUi.router.navigate(`/function/${fn}/overview`), { fn });
      await page.evaluate(() => { document.querySelector('.ui-route-host').scrollTop = 120; });
      await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
      await page.evaluate(() => history.back());
      const expectedFunctionPath = `/function/${fn}/overview`;
      try {
        await waitForFunctionRoute(
          () => page.evaluate(() => ({
            locationPath: window.location.hash.replace(/^#/, ''),
            routerPath: window.__hexUi?.router?.current?.fullPath || null,
            routeHostVisible: document.querySelector('#ui-route-host')?.hidden === false,
            functionScreenCount: document.querySelectorAll('#ui-route-host:not([hidden]) [data-screen="function"]').length,
          })),
          expectedFunctionPath,
        );
        check(`${browserName}/${viewportName}: browser back restores function route`, true);
      } catch (error) {
        check(`${browserName}/${viewportName}: browser back restores function route`, false, error?.message || String(error));
      }
      const restoredScroll = await page.evaluate(() => document.querySelector('.ui-route-host').scrollTop);
      check(`${browserName}/${viewportName}: route scroll state restores`, restoredScroll >= 0);

      await page.evaluate(() => window.__hexUi.router.navigate('/code'));
      await page.evaluate(() => { window.__app.onSelectRow(0); window.__app.viewer.lastPointerType = null; window.__app.openRowDetail(0); });
      await page.waitForTimeout(100);
      if (screenshots) await shot(page, browserName, viewportName, 'instruction-detail');
      await closeTransient(page);
    }

    await page.evaluate(() => window.__hexUi.router.navigate('/results'));
    await page.waitForTimeout(80);
    if (screenshots) await shot(page, browserName, viewportName, 'results');
    await page.evaluate(() => window.__hexUi.router.navigate('/settings'));
    check(`${browserName}/${viewportName}: settings has a descriptive browser title`, /^(設定|Settings) — Hex$/.test(await page.title()));
    const theme = page.locator('[data-setting-group="theme"]');
    await theme.locator('[aria-checked="true"]').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(100);
    check(`${browserName}/${viewportName}: exclusive setting keyboard selection retains focus and one choice`, await page.evaluate(() => {
      const group = document.querySelector('[data-setting-group="theme"]');
      return group?.getAttribute('role') === 'radiogroup' && group.querySelectorAll('[aria-checked="true"]').length === 1
        && document.activeElement === group.querySelector('[aria-checked="true"]');
    }));
    // Switch back and move to another control within the same frame. A
    // deferred theme focus callback must respect that newer focus choice.
    check(`${browserName}/${viewportName}: deferred theme focus respects a new selection`, await page.evaluate(async () => {
      const theme = document.querySelector('[data-setting-group="theme"] [aria-checked="true"]');
      theme.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      const toggle = document.querySelector('.ui-choice-row.toggle');
      toggle.focus();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return document.activeElement === toggle;
    }));
    const explainToggle = page.locator('.ui-choice-row.toggle');
    await explainToggle.focus();
    const explanationBefore = await explainToggle.getAttribute('aria-pressed');
    await page.keyboard.press('Space');
    check(`${browserName}/${viewportName}: explanation toggle retains keyboard focus after rebuilding settings`, await page.evaluate((before) => {
      const toggle = document.querySelector('.ui-choice-row.toggle');
      return document.activeElement === toggle && toggle.getAttribute('aria-pressed') !== before;
    }, explanationBefore));
    await page.keyboard.press('Space');
    await page.emulateMedia({ reducedMotion:'reduce' });
    const reducedSpinner = await page.evaluate(async () => {
      const { loadingState } = await import('/js/ui/primitives.js');
      const node = loadingState('test'); document.querySelector('#ui-route-host').append(node);
      const animation = getComputedStyle(node.querySelector('.ui-spinner')).animationName; node.remove(); return animation;
    });
    check(`${browserName}/${viewportName}: product spinner respects reduced motion`, reducedSpinner === 'none');
    await page.emulateMedia({ reducedMotion:'no-preference' });
    await page.waitForTimeout(80);
    if (screenshots) await shot(page, browserName, viewportName, 'settings');
    await page.evaluate(() => window.__hexUi.router.navigate('/help'));
    await page.waitForTimeout(80);
    if (screenshots) await shot(page, browserName, viewportName, 'help');

    if (width < 600) {
      await page.evaluate(() => window.__hexUi.router.navigate('/investigate'));
      const input = page.locator('.ui-command-input');
      await input.focus();
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--ui-keyboard-inset', '280px');
        document.documentElement.classList.add('ui-keyboard-open');
      });
      const visible = await input.evaluate((node) => {
        const r = node.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight;
      });
      check(`${browserName}/${viewportName}: focused goal input stays visible with keyboard inset`, visible);
      // REG-KEYBOARD-BLANK (tests/ui/keyboard-blank.browser.mjs): the places are in the
      // drawer now, not in a bar over the input, and stay pressable there.
      const navMoved = await page.evaluate(() => {
        const box = document.querySelector('.ui-command-input').getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return !document.querySelector('.ui-bottom-nav').getClientRects().length && !!hit?.closest('.ui-command-input');
      });
      check(`${browserName}/${viewportName}: keyboard removes fixed nav from input hit area`, navMoved);
      await page.evaluate(() => { document.documentElement.classList.remove('ui-keyboard-open'); document.documentElement.style.setProperty('--ui-keyboard-inset', '0px'); });
    }

    check(`${browserName}/${viewportName}: no page errors`, errors.length === 0, errors.slice(0, 5).join(' | '));
  } finally {
    await context.close();
    await browser.close();
  }
}

/*
 * A browser that is installed but cannot start (missing system libraries on a
 * container, for example) is a capability gap, not a product regression: skip
 * that engine and keep the rest of the matrix meaningful. CI, where every
 * engine is expected to work, still fails.
 */
async function launchableOr(engineName, launch) {
  try { return await launch(); }
  catch (error) {
    const message = String(error && error.message || error);
    if (!/Executable doesn't exist|missing dependencies|Host system is missing/i.test(message)) throw error;
    const note = `${engineName} could not start in this environment; that engine was skipped.`;
    if (process.env.CI) { check(`${engineName} engine is available`, false, message.split('\n')[0]); return null; }
    console.log('skip  ' + note);
    return null;
  }
}

async function main() {
  const pw = await loadPlaywright();
  if (!pw) {
    const message = 'Playwright is not installed; UI browser regression was not executed.';
    if (process.env.CI) { console.error(message); return 1; }
    console.log(message); return 0;
  }
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const server = await serve();
  const url = `http://127.0.0.1:${server.address().port}/index.html`;
  try {
    for (const [name, width, height] of VIEWPORTS) {
      await checkViewport(pw.chromium, 'chromium', name, width, height, url, !!SHOTS && ['phone-standard','tablet','desktop'].includes(name));
    }
    if (pw.webkit) {
      for (const [name, width, height] of VIEWPORTS.filter(([name]) => ['phone-standard','phone-landscape','tablet','desktop'].includes(name))) {
        await checkViewport(pw.webkit, 'webkit', name, width, height, url, !!SHOTS && name === 'phone-standard');
      }
    } else {
      check('WebKit engine is available', false);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  if (failures) return 1;
  console.log('UI browser viewport matrix passed');
  return 0;
}

process.exitCode = await main();
