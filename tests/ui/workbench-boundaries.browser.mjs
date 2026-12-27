// Exercise the browser's search decoration, the virtual listing and the real
// sample's direct calls through the same routes as the workbench.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serve } from '../ai-ui-support.mjs';

const symbol = '_NSSearchPathForDirectoriesInDomains';
const longName = '_long_function_とても長い関数名の表示確認と省略記号_suffix';
const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// Chromium keeps the actual editable area and × in its user-agent shadow
// tree. Measuring the input's border box would include both of them.
async function searchBoxes(page) {
  const session = await page.context().newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.ui-command-center > .ui-global-command' });
    const { node } = await session.send('DOM.describeNode', { nodeId, depth: -1, pierce: true });
    const parts = node.shadowRoots[0].children.flatMap(child => child.children || []);
    const box = async id => {
      const part = parts.find(child => child.attributes?.includes(id));
      assert.ok(part, `missing native search part ${id}`);
      const { model } = await session.send('DOM.getBoxModel', { backendNodeId: part.backendNodeId });
      const [left, top, right, , , bottom] = model.border;
      assert.ok(right > left && bottom > top, `empty ${id}`);
      return { left, right, top, bottom };
    };
    return [await box('editing-view-port'), await box('search-clear')];
  } finally { await session.detach(); }
}

async function omnibox(page) {
  const input = page.locator('.ui-command-center > .ui-global-command');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await input.fill(theme === 'light' ? 'UIApplicationMain' : 'UIApplicationMain'.repeat(5));
    await input.press('End');
    await settle(page);
    const [editor, clear] = await searchBoxes(page);
    assert.ok(clear.left - editor.right >= 6, `${theme} caret gap ${clear.left - editor.right}px`);
    await page.mouse.click((clear.left + clear.right) / 2, (clear.top + clear.bottom) / 2);
    assert.equal(await input.inputValue(), '');
    await input.blur();
  }
}

async function listing(page) {
  const viewport = page.locator('#viewport.mode-asm');
  await viewport.waitFor();
  for (const offset of [0, 13, Number.MAX_SAFE_INTEGER]) {
    await viewport.evaluate((el, top) => { el.scrollTop = top; }, offset);
    await settle(page);
    const result = await viewport.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const map = document.querySelector('.ui-file-map').getBoundingClientRect();
      const edge = map.height ? map.top : document.querySelector('.nt-inspector').getBoundingClientRect().top;
      const rows = [...el.querySelectorAll('#rows > .row')].map(row => row.getBoundingClientRect())
        .filter(r => r.height && r.top < bounds.bottom && r.bottom > bounds.top);
      const last = rows.filter(r => r.bottom <= bounds.bottom).at(-1);
      const x = bounds.left + bounds.width / 2;
      const rowAt = y => document.elementFromPoint(x, y)?.closest('#rows > .row');
      const row = rowAt(last.bottom - 1);
      const peek = Array.from({ length: Math.floor(bounds.bottom - last.bottom) },
        (_, i) => !!rowAt(last.bottom + i + 0.5)).some(Boolean);
      return { edge, bottom: bounds.bottom, last: last.bottom, height: last.height,
        row: row?._row, x, y: last.top + last.height / 2, peek,
        scroll: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    });
    assert.ok(result.bottom <= result.edge, JSON.stringify(result));
    assert.ok(result.row != null && result.bottom - result.last < result.height, JSON.stringify(result));
    assert.equal(result.peek, false, JSON.stringify(result));
    assert.equal(result.scroll, Math.min(offset, result.max));
    assert.ok(result.max > 13);
    if (offset === 13) {
      await page.mouse.click(result.x, result.y);
      assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), result.row);
      await page.locator('.nt-ins-action[data-action="patch"]').click();
      const input = page.locator('#rows .inline-patch-input');
      await input.waitFor();
      assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), result.row);
      await page.keyboard.press('Escape');
      await input.waitFor({ state: 'detached' });
    }
  }
}

async function flow(page, main) {
  await page.evaluate(({ symbol, longName }) => {
    const app = window.__app;
    const functions = app.symbols.functionList(app.codeRegion(), 50);
    for (const [name, replacement] of [['_add', symbol], ['_sum_to', longName]]) {
      app.symbols.rename(functions.find(f => f.name === name).addr, replacement);
    }
  }, { symbol, longName });
  if (page.viewportSize().width >= 1440) {
    await page.evaluate(addr => window.__hexUi.router.navigate('/function/' + addr + '/pseudocode'), main);
    await page.locator('.ui-asm-pane .asm-target').filter({ hasText: symbol }).waitFor();
  }
  await page.evaluate(addr => window.__hexUi.router.navigate('/function/' + addr + '/flow'), main);
  const calls = page.locator('.ui-graph-host .g-node.entry .g-line').filter({ hasText: /^bl / });
  await calls.first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  const lines = await calls.evaluateAll(nodes => nodes.map(node => {
    const box = node.closest('.g-node').querySelector('.g-box').getBoundingClientRect();
    const copy = node.cloneNode(true);
    copy.querySelector('title')?.remove();
    return { text: copy.textContent, title: node.querySelector('title')?.textContent, fits: node.getBoundingClientRect().right <= box.right };
  }));
  assert.equal(lines[0].text, 'bl ' + symbol);
  assert.match(lines[1].text, /^bl _long_function.*…$/);
  assert.ok(lines[1].title?.includes(longName));
  assert.equal(lines[2].text, 'bl _greet');
  assert.ok(lines.every(line => line.fits), JSON.stringify(lines));
  await calls.first().click();
  await page.waitForURL(new RegExp('/code/' + main + '$'));
}

const browser = await chromium.launch();
const server = await serve();
try {
  for (const locale of ['ja-JP', 'en']) {
    for (const [width, height] of [[1440, 900], [820, 1180]]) {
      const page = await browser.newPage({ viewport: { width, height }, locale, hasTouch: width < 900 });
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
      try {
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await page.waitForFunction(() => !!window.__hexUi);
        const main = await page.evaluate(async () => {
          const app = window.__app;
          await app.openSample();
          await app.symbolsReady;
          await app.ensureFunctions(app.codeRegion());
          const addr = app.symbols.functionList(app.codeRegion(), 50).find(f => f.name === '_main').addr.toString();
          window.__hexUi.router.navigate('/code/' + addr);
          return addr;
        });
        await page.locator('#viewport.mode-asm').waitFor();
        await omnibox(page);
        await listing(page);
        await flow(page, main);
        if (width === 820) {
          await page.setViewportSize({ width: 393, height: 852 });
          await omnibox(page);
        }
        assert.deepEqual(errors, []);
        console.log(`ok  ${locale} ${width}×${height} workbench boundaries`);
      } finally { await page.close(); }
    }
  }
} finally { await browser.close(); server.close(); }
