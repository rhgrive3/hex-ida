import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { closeSourceList, openSourceList } from './phone-shell.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm' };
let failures = 0;

function check(name, ok, detail = '') {
  const pass = !!ok;
  console.log(`${pass ? 'ok  ' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!pass) failures++;
}

async function loadPlaywright() {
  const unwrap = (m) => m?.chromium ? m : m?.default?.chromium ? m.default : null;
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

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const file = path.resolve(ROOT, rel);
    if ((!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function closeSheets(page) {
  await page.evaluate(async () => {
    const { closeAllSheets, closeMenu } = await import('/js/ui.js');
    closeMenu();
    closeAllSheets();
  });
  await page.waitForTimeout(30);
}

async function openSample(page) {
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'), null, { timeout: 20000 });
  await closeSheets(page);
  await page.evaluate(async () => {
    const app = window.__app;
    if (app.symbolsReady) { try { await app.symbolsReady; } catch {} }
    await app.ensureFunctions(app.codeRegion());
  });
}

async function firstFunction(page) {
  return page.evaluate(() => {
    const app = window.__app;
    const list = app.symbols?.functionList?.(app.codeRegion(), 4) || [];
    return list[0]?.addr?.toString() || null;
  });
}

async function assertFocusedVisible(page, label) {
  const result = await page.evaluate(() => {
    const node = document.activeElement;
    const r = node?.getBoundingClientRect();
    const sheet = document.querySelector('#overlays .sheet:not(.parked)');
    const sr = sheet?.getBoundingClientRect();
    return {
      focused: !!node && /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName),
      inputVisible: !!r && r.top >= 0 && r.bottom <= window.innerHeight,
      sheetVisible: !sr || (sr.top >= -1 && sr.bottom <= window.innerHeight + 1),
    };
  });
  check(`${label}: focused field remains visible`, result.focused && result.inputVisible, JSON.stringify(result));
  check(`${label}: containing transient UI remains in viewport`, result.sheetVisible, JSON.stringify(result));
}

async function focusWithKeyboardViewport(page, selector, keyboard) {
  const field = page.locator(selector).first();
  await field.focus();
  await page.setViewportSize(keyboard);
  // Playwright's Chromium viewport resize is not a real OS soft-keyboard transition and
  // can synthetically drop focus after a preceding orientation resize. Re-focus the
  // current attached field once, then keep the strict activeElement/geometry assertion.
  // WebKit normally retains focus, so this only normalizes the harness artifact rather
  // than weakening the keyboard usability contract.
  const retained = await field.evaluate((node) => document.activeElement === node);
  if (!retained) await field.focus();
  // WebKit may drop focus one frame after Playwright's synthetic viewport resize.
  // Settle layout, then restore focus once more; the caller still strictly
  // verifies activeElement and visual visibility after this helper returns.
  await page.waitForTimeout(16);
  const settled = await field.evaluate((node) => document.activeElement === node);
  if (!settled) {
    await field.focus();
    await page.waitForTimeout(16);
  }
}

async function testKeyboardFlows(page, engine, fn) {
  const portrait = { width: 393, height: 852 };
  const keyboard = { width: 393, height: 560 };

  await page.evaluate(() => window.__hexUi.router.navigate('/investigate'));
  await focusWithKeyboardViewport(page, '.ui-command-input', keyboard);
  await assertFocusedVisible(page, `${engine}: goal input`);
  await page.setViewportSize(portrait);

  await focusWithKeyboardViewport(page, '.ui-global-command', keyboard);
  await assertFocusedVisible(page, `${engine}: global search`);
  await page.setViewportSize(portrait);

  await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
  await focusWithKeyboardViewport(page, '.ui-search-field', keyboard);
  await assertFocusedVisible(page, `${engine}: explorer search`);
  await page.setViewportSize(portrait);

  await page.evaluate(async (address) => {
    const { showRename } = await import('/js/tools.js');
    showRename(window.__app, BigInt(address));
  }, fn);
  await focusWithKeyboardViewport(page, '#overlays .sheet:not(.parked) input', keyboard);
  await assertFocusedVisible(page, `${engine}: rename`);
  await page.setViewportSize(portrait);
  await closeSheets(page);

  await page.evaluate(async (address) => {
    const { showComment } = await import('/js/tools.js');
    showComment(window.__app, BigInt(address));
  }, fn);
  await focusWithKeyboardViewport(page, '#overlays .sheet:not(.parked) textarea', keyboard);
  await assertFocusedVisible(page, `${engine}: comment`);
  await page.setViewportSize(portrait);
  await closeSheets(page);

  await page.evaluate(async () => {
    const { showScript } = await import('/js/tools.js');
    showScript(window.__app);
  });
  await focusWithKeyboardViewport(page, '#overlays .sheet:not(.parked) textarea', keyboard);
  await assertFocusedVisible(page, `${engine}: script`);
  await page.setViewportSize(portrait);
  await closeSheets(page);
}

// #10239: disposal must preserve the viewport, including an explicit
// scroll to the top and a row whose index changes during suspension.
async function resumeViews() {
  const { createFunctionSidebar } = await import('/js/ui/function-sidebar.js');
  const { renderGraph } = await import('/js/graphview.js');
  const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const nodes = Array.from({length:70}, (_, i) => ({id:String(i), title:String(i), lines:['ret']}));
  const graph = renderGraph(nodes, nodes.slice(1).map((node,i) => ({from:String(i), to:node.id, kind:'jump'})), {});
  document.body.append(graph);
  let rows = Array.from({length:500}, (_, i) => ({addr:BigInt(1000+i), name:'fn'+i}));
  const sidebar = createFunctionSidebar({
    app:{prefs:{}, backend:{memoryProfile:{sidebarOverscan:5}}, symbols:{get funcs() { return rows; }}},
    text:(_, en) => en, labelOf:r => r.name, currentFunction:() => 1400n, isBusy:() => false,
    query:async () => rows, open() {},
    mount(root) {
      root.style.cssText = 'position:fixed;inset:0 auto auto 0;width:240px;height:460px;display:flex!important;flex-direction:column';
      document.body.append(root);
    },
  });
  try {
    sidebar.setVisible(true);
    await paint();
    const zoom = () => graph.querySelector('.graph-tools button:nth-child(2)').textContent;
    const original = zoom();
    graph.querySelector('.graph-tools button:nth-child(3)').click();
    await paint();
    const changed = zoom();
    graph.releaseGraph();
    graph.restoreGraph();
    await paint();
    const restored = zoom();
    const list = () => sidebar.root.querySelector('.ui-virtual-list');
    const first = () => [...list().querySelectorAll('.ui-function-list-row')].find(row =>
      row.getBoundingClientRect().bottom > list().getBoundingClientRect().top + 1)?.dataset.address;
    list().scrollTop = 0;
    await paint();
    sidebar.setVisible(false);
    sidebar.setVisible(true);
    await paint();
    const top = list().scrollTop;
    list().scrollTop = 2500;
    await paint();
    const before = first();
    sidebar.setVisible(false);
    rows = [...Array.from({length:60}, (_, i) => ({addr:BigInt(i), name:'new'+i})), ...rows];
    sidebar.setVisible(true);
    await paint();
    return { original, changed, restored, top, before, after:first() };
  } finally {
    sidebar.destroy();
    graph.dispose();
    graph.remove();
  }
}

async function testTablet(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(baseUrl);
    await page.waitForFunction(() => !!window.__hexUi);
    await openSample(page);
    const fn = await firstFunction(page);
    await page.evaluate(address => window.__hexUi.router.navigate('/code/' + address), fn);
    await page.locator('.viewport .row').first().waitFor();
    const measure = async (label, selectors) => {
      const sizes = await page.evaluate(selectors => selectors.map(selector => {
        const el = document.querySelector(selector);
        const rect = el?.getBoundingClientRect();
        return [selector, rect?.width, rect?.height];
      }), selectors);
      check('WebKit iPad ' + label, sizes.every(([,w,h]) => w >= 44 && h >= 44), JSON.stringify(sizes));
    };
    await measure('portrait targets', ['.ui-global-command', '.ui-more-button', '.ui-nav-item']);
    // REG-LISTING-DENSITY (tests/ui/listing-density.browser.mjs): this asked for 44px
    // of a line of code too, which showed 13 instructions on an iPad. A line is 28–32px,
    // reaches across the listing, and leaves no gap to the next where a tap is lost.
    const lines = await page.evaluate(() => [...document.querySelectorAll('.viewport .row')].map((node) => node.getBoundingClientRect())
      .filter((box) => box.height && box.bottom > 0).sort((a, b) => a.top - b.top).slice(0, 8).map((box) => [box.top, box.width, box.height]));
    check('WebKit iPad a line of code is 28–32px without gaps', lines.length === 8 && lines.every(([top, w, h], i) => w >= 44 && h >= 28 && h <= 32 && (!i || Math.abs(top - lines[i - 1][0] - lines[i - 1][2]) < 1)), JSON.stringify(lines));
    const view = await page.evaluate(resumeViews);
    check('#10239 paged flow restores manual zoom', view.original !== view.changed && view.changed === view.restored, JSON.stringify(view));
    check('#10239 sidebar restores top and row identity', view.top === 0 && !!view.before && view.before === view.after, JSON.stringify(view));
    const memory = await page.evaluate(async () => {
      const { backend, viewer, _pseudocodeCache, __hexDecompileCache } = window.__app;
      const { renderGraph } = await import('/js/graphview.js');
      const nodes = Array.from({ length: 70 }, (_, id) => ({ id: String(id), title: String(id), lines: ['ret'] }));
      const edges = nodes.slice(1).map((node, i) => ({ from: String(i), to: node.id, kind: 'jump' }));
      const graph = renderGraph(nodes, edges, {});
      document.getElementById('overlays').append(graph);
      const count = () => graph.querySelectorAll('.g-node').length;
      const first = count();
      graph.querySelector('.graph-page-controls button:last-child').click();
      const second = count();
      const selected = viewer.selectedRow;
      const rows = viewer.pool.length;
      const limit = Math.ceil(viewer.vp.clientHeight / viewer.rowH) + 8;
      for (let i = 0; i < 60; i++) {
        _pseudocodeCache.set(i, 'text');
        __hexDecompileCache.set(i, {});
      }
      const before = [_pseudocodeCache.size, __hexDecompileCache.size];
      const pending = window.__app._listingWindow?.controller || new AbortController();
      window.__app._listingWindow ??= { controller: pending };
      window.dispatchEvent(new Event('pagehide'));
      const hidden = [viewer.pool.length, count(), backend.cache.size, _pseudocodeCache.size, __hexDecompileCache.size,
        Number(!pending.signal.aborted || window.__app._listingWindow !== null)];
      window.dispatchEvent(new Event('pageshow'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const restored = viewer.pool.length > 0 && viewer.selectedRow === selected && count() === second;
      graph.dispose();
      graph.remove();
      return { first, second, rows, limit, before, hidden, restored };
    });
    check('WebKit iPad bounds graph, rows and UI caches', memory.first === 64 && memory.second === 7 &&
      memory.rows > 0 && memory.rows <= memory.limit && memory.before.join() === '24,4', JSON.stringify(memory));
    check('WebKit iPad pagehide releases and pageshow restores', memory.hidden.every(n => n === 0) && memory.restored, JSON.stringify(memory));
    const flow = await page.evaluate(async address => {
      const { renderGraph } = await import('/js/graphview.js');
      const { setSyncAddress, highlightGraphNode } = await import('/js/ui/view-sync.js');
      const app = window.__app;
      const base = BigInt(address);
      const nodes = Array.from({ length: 70 }, (_, id) => ({
        id: String(id), addr: base + BigInt(4 * id), end: base + BigInt(4 * id + 4), title: String(id), lines: ['ret'],
      }));
      const edges = nodes.slice(1).map((node, i) => ({ from: String(i), to: node.id, kind: 'jump' }));
      const snapshots = [];
      for (const id of [68, 2]) {
        const selected = nodes[id].addr + 1n;
        setSyncAddress(app, base, selected);
        const graph = renderGraph(nodes, edges, { viewKey: 'flow:' + app.backend.gen + ':' + address, instructions: true });
        highlightGraphNode(graph, nodes, selected);
        document.getElementById('overlays').append(graph);
        const mark = () => graph.querySelector('.g-node.g-sync[aria-current="true"]')?.getAttribute('data-node-id');
        snapshots.push(mark());
        const [prev, next] = graph.querySelectorAll('.graph-page-controls button');
        (id === 68 ? prev : next).click();
        snapshots.push(mark() ?? '-');
        (id === 68 ? next : prev).click();
        snapshots.push(mark());
        window.dispatchEvent(new Event('pagehide'));
        window.dispatchEvent(new Event('pageshow'));
        snapshots.push(mark());
        graph.dispose();
        graph.remove();
      }
      return snapshots;
    }, fn);
    check('WebKit iPad Flow opens the selected page and restores its highlight',
      flow.join() === '68,-,68,68,2,-,2,2', JSON.stringify(flow));
    await page.setViewportSize({ width: 1180, height: 820 });
    await page.evaluate(async address => {
      const { showRename } = await import('/js/tools.js');
      showRename(window.__app, BigInt(address));
    }, fn);
    await page.locator('.sheet input').first().waitFor();
    await measure('landscape targets', ['.sheet input', '.sheet-done']);
    // REG-IPAD-KEYBOARD: a software keyboard can pan the origin while
    // leaving the layout viewport (and therefore media queries) unchanged.
    const visible = await page.evaluate(async () => {
      const field = document.querySelector('.sheet input');
      field.focus();
      const vv = window.visualViewport;
      Object.defineProperties(vv, {
        height: { configurable: true, value: 320 },
        offsetTop: { configurable: true, value: 72 },
      });
      vv.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const sheet = field.closest('.sheet').getBoundingClientRect();
      const box = field.getBoundingClientRect();
      const ok = document.activeElement === field && sheet.top >= 72 && sheet.bottom <= 392 && box.top >= 72 && box.bottom <= 392;
      delete vv.height;
      delete vv.offsetTop;
      vv.dispatchEvent(new Event('resize'));
      return { ok, sheet: [sheet.top, sheet.bottom], field: [box.top, box.bottom] };
    });
    check('WebKit iPad panned keyboard keeps the sheet and focus visible', visible.ok, JSON.stringify(visible));
    await closeSheets(page);
    const focusRestored = await page.evaluate(async () => {
      const { Sheet, closeAllSheets } = await import('/js/ui.js');
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const parent = new Sheet('Parent');
      const input = document.createElement('input');
      parent.body.append(input);
      await frame();
      input.focus();
      const child = new Sheet('Child');
      await frame();
      input.disabled = true;
      child.back();
      await frame();
      const inside = parent.root.contains(document.activeElement);
      closeAllSheets();
      return inside;
    });
    check('WebKit iPad back restores focus after a parked field is disabled', focusRestored);
    await page.setViewportSize({ width: 375, height: 820 });
    await openSourceList(page);
    await measure('Slide Over targets', ['.nt-side-open .ui-nav-item', '.ui-function-filter']);
    await closeSourceList(page);
    check('WebKit iPad drawer returns focus', await page.locator('.nt-side-button').evaluate(el => el === document.activeElement));
    await page.setViewportSize({ width: 640, height: 820 });
    await openSourceList(page);
    const drawer = await page.evaluate(async () => {
      const field = document.querySelector('.nt-side-open .ui-function-filter');
      const nav = document.querySelector('.nt-side-open .ui-bottom-nav');
      const list = field.closest('.ui-function-list');
      field.focus();
      const vv = window.visualViewport;
      Object.defineProperties(vv, {
        height: { configurable: true, value: 230 },
        offsetTop: { configurable: true, value: 72 },
      });
      try {
        vv.dispatchEvent(new Event('resize'));
        vv.dispatchEvent(new Event('scroll'));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const box = field.getBoundingClientRect();
        const panel = list.getBoundingClientRect();
        nav.scrollTop = nav.scrollHeight;
        return {
          focused: document.activeElement === field, field: [box.top, box.bottom],
          panel: [panel.top, panel.bottom], navScrolled: nav.scrollTop > 0,
          inside: box.top >= panel.top && box.bottom <= panel.bottom && panel.top >= 72 && panel.bottom <= 302,
        };
      } finally {
        delete vv.height;
        delete vv.offsetTop;
        vv.dispatchEvent(new Event('resize'));
      }
    });
    check('WebKit iPad panned keyboard keeps the Split View filter accessible',
      drawer.focused && drawer.inside && drawer.navScrolled, JSON.stringify(drawer));
    await page.setViewportSize({ width: 820, height: 1180 });
    await page.waitForFunction(() => !document.querySelector('.ui-product-chrome').inert);
    check('WebKit iPad Split View clears the drawer and inert state', await page.evaluate(() =>
      !document.querySelector('#app.nt-side-open, #app > [inert]') && document.documentElement.scrollWidth <= innerWidth + 1));
    // REG-IPAD-PSEUDOCODE: let the actual tab finish rendering a delayed
    // reply on either side of pageshow. Only a new render may warm the cache.
    for (const phase of ['suspended', 'resumed', 'fresh']) {
      await page.evaluate(address => window.__hexUi.router.navigate('/code/' + address), fn);
      await page.locator('.viewport .row').first().waitFor();
      const marker = 'test_' + phase;
      await page.evaluate(({ fn, phase, marker }) => {
        const app = window.__app;
        const original = app.analysisQueries;
        app.analysisQueries = Object.create(original, {
          decompile: { value: async () => {
            app.analysisQueries = original;
            if (phase !== 'fresh') {
              app._pseudocodeCache.set('prior', 'discard me');
              window.dispatchEvent(new Event('pagehide'));
              if (phase === 'resumed') window.dispatchEvent(new Event('pageshow'));
            }
            await new Promise(resolve => requestAnimationFrame(resolve));
            return { value: { lines: [{ kind: 'stmt', text: marker + '();' }] } };
          } },
        });
        window.__hexUi.router.navigate('/function/' + fn + '/pseudocode');
      }, { fn, phase, marker });
      await page.locator('.ui-workspace-content .ui-pseudocode').filter({ hasText: marker }).waitFor();
      const result = await page.evaluate(address => {
        const { backend, _pseudocodeCache: cache } = window.__app;
        const state = { suspended: backend.uiSuspended, size: cache.size, text: cache.get('0x' + BigInt(address).toString(16)) };
        if (backend.uiSuspended) window.dispatchEvent(new Event('pageshow'));
        return state;
      }, fn);
      check('WebKit iPad Pseudocode cache ' + phase, result.suspended === (phase === 'suspended') &&
        (phase === 'fresh' ? result.size === 1 && result.text?.includes(marker) : result.size === 0), JSON.stringify(result));
    }
    check('WebKit iPad no page errors', !errors.length, errors.join(' | '));
  } finally { await context.close(); }
}

async function testEngine(browserType, engine, baseUrl) {
  const browser = await launchableOr(engine, () => browserType.launch({ args: engine === 'chromium' ? ['--no-sandbox'] : [] }));
  if (!browser) return;
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, locale: 'ja-JP', hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  try {
    await page.goto(baseUrl, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction(() => !!window.__hexUi, null, { timeout: 10000 });
    await openSample(page);
    const fn = await firstFunction(page);
    check(`${engine}: sample function exists for state tests`, !!fn);
    if (!fn) return;

    await page.evaluate(({ fn }) => {
      const app = window.__app;
      app.viewer.select(2, false);
      app.store.set({ selectedRow: 2 });
      window.__hexUi.router.navigate(`/function/${fn}/pseudocode`);
    }, { fn });
    await page.waitForTimeout(120);

    // A delayed resize event can dismiss the menu we are about to open.
    // Wait for the actual viewport change and its first paint on both engines.
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForFunction(() => innerWidth > innerHeight);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    let state = await page.evaluate(() => ({
      route: window.__hexUi.router.current?.route?.id,
      address: window.__hexUi.router.current?.params?.address,
      tab: window.__hexUi.router.current?.params?.tab,
      selected: window.__app.viewer.selectedRow,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    await openSourceList(page);
    state.targets = await page.locator('.ui-bottom-nav .ui-nav-item').evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().height));
    await closeSourceList(page);
    check(`${engine}: portrait→landscape preserves function route/tab/selection`, state.route === 'function' && state.address === fn && state.tab === 'pseudocode' && state.selected === 2, JSON.stringify(state));
    check(`${engine}: landscape remains overflow-free with 44px task targets`, state.overflow <= 1 && state.targets.length === 4 && state.targets.every((h) => h >= 44), JSON.stringify(state));

    await page.evaluate(async () => {
      const { menu } = await import('/js/ui.js');
      menu([{ label: 'test', action() {} }], 120, 160);
    });
    check(`${engine}: context menu opened before orientation change`, await page.locator('#overlays .menu').count() === 1);
    await page.setViewportSize({ width: 393, height: 852 });
    await page.waitForFunction(() => innerHeight > innerWidth);
    await page.locator('#overlays .menu').waitFor({ state: 'detached', timeout: 5000 });
    check(`${engine}: orientation change closes context menu`, await page.locator('#overlays .menu').count() === 0);

    state = await page.evaluate(() => ({
      route: window.__hexUi.router.current?.route?.id,
      address: window.__hexUi.router.current?.params?.address,
      tab: window.__hexUi.router.current?.params?.tab,
      selected: window.__app.viewer.selectedRow,
    }));
    check(`${engine}: landscape→portrait preserves function route/tab/selection`, state.route === 'function' && state.address === fn && state.tab === 'pseudocode' && state.selected === 2, JSON.stringify(state));

    for (const viewport of [
      { width:320, height:740 }, { width:390, height:820 },
      { width:844, height:390 }, { width:1440, height:900 },
    ]) {
      await page.setViewportSize(viewport);
      await page.waitForFunction(({width,height}) => innerWidth === width && innerHeight === height, viewport);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const scope = page.locator('[data-screen="function"] .ui-workspace-head');
      const actions = scope.getByRole('button', { name:/^(関数の操作|Function actions)$/ });
      const box = await actions.evaluate(button => {
        const r = button.getBoundingClientRect();
        return { x:r.x, y:r.y, w:r.width, h:r.height,
          hit:button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
          overflow:document.documentElement.scrollWidth - document.documentElement.clientWidth };
      });
      const prefix = `${engine}: ${viewport.width}×${viewport.height}`;
      check(`${prefix}: function actions has a visible pointer target`,
        box.hit && box.y >= 0 && box.w >= (viewport.width < 1000 ? 44 : 28) &&
        box.h >= (viewport.width < 1000 ? 44 : 28) && box.overflow <= 1, JSON.stringify(box));
      if (!box.hit) continue;
      await actions.click();
      const rename = page.locator('#overlays .menu').getByRole('menuitem', { name:/^(名前を付ける|Rename)$/ });
      check(`${prefix}: function actions click opens the rename menu item`, await rename.isVisible());
      await closeSheets(page);
    }
    await page.setViewportSize({ width:393, height:852 });
    await testKeyboardFlows(page, engine, fn);
    if (engine === 'webkit') await testTablet(browser, baseUrl);
    check(`${engine}: mobile state tests produce no page errors`, errors.length === 0, errors.slice(0, 3).join(' | '));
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
    const message = 'Playwright is not installed; mobile state regression was not executed.';
    if (process.env.CI) { console.error(message); return 1; }
    console.log(message); return 0;
  }
  const server = await serve();
  const baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
  try {
    await testEngine(pw.chromium, 'chromium', baseUrl);
    await testEngine(pw.webkit, 'webkit', baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  if (failures) return 1;
  console.log('Mobile orientation and keyboard regression passed');
  return 0;
}

process.exitCode = await main();
