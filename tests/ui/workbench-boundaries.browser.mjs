// Exercise the browser's search decoration, the virtual listing and the real
// sample's direct calls through the same routes as the workbench.
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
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

async function editRow(page, { x, y, row }) {
  await page.mouse.click(x, y);
  assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), row);
  await page.locator('.nt-ins-action[data-action="patch"]').click();
  const input = page.locator('#rows .inline-patch-input');
  await input.waitFor();
  assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), row);
  assert.ok(await input.evaluate(el => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
  }), 'Patch input is hit-testable');
  assert.ok(await page.locator('#rows .inline-patch-hint').evaluate(el => {
    const hint = el.getBoundingClientRect();
    const vp = el.closest('#viewport').getBoundingClientRect();
    return hint.height > 0 && hint.top >= vp.top && hint.bottom <= vp.bottom;
  }), 'Patch hint fits inside the listing');
  assert.ok(await input.evaluate(el => document.activeElement === el), 'Patch receives focus');
  await input.fill('invalid_instruction');
  await page.keyboard.press('Enter');
  await settle(page);
  assert.ok(await input.evaluate(el => document.activeElement === el), 'invalid Patch retains focus');
  assert.equal(await page.locator('#rows .inline-patch-status.bad').textContent(), '✗');
  await input.fill('nop');
  assert.equal(await input.inputValue(), 'nop');
  await page.keyboard.press('Escape');
  await input.waitFor({ state: 'detached' });
  assert.ok(await page.locator('#viewport').evaluate(el => document.activeElement === el), 'Escape restores focus');
}

async function listing(page) {
  const viewport = page.locator('#viewport.mode-asm');
  await viewport.waitFor();
  // REG-MAP-TARGET: the tablet width fell between the phone and desktop
  // display rules. Test the hit area as well as the painted stripe.
  const map = await page.locator('.ui-file-map').evaluate(el => {
    const r = el.getBoundingClientRect();
    return {height:r.height, painted:el.querySelector('canvas').clientHeight,
      hit:el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + 1)), width:innerWidth};
  });
  assert.ok(map.hit && map.painted >= 24 && map.height >= 44, JSON.stringify(map));
  if (map.width <= 390) {
    const annotation = await viewport.locator('.rows > .row').first().evaluate(row => {
      const copy = row.cloneNode(true);
      copy.classList.add('has-comment');
      row.after(copy);
      const note = copy.querySelector('.c-note');
      note.textContent = '// ' + 'annotation'.repeat(15);
      const result = [note.clientWidth > 0, note.clientWidth < note.scrollWidth, getComputedStyle(note).textOverflow];
      copy.remove();
      return result;
    });
    assert.deepEqual(annotation, [true, true, 'ellipsis'], 'REG-ASM-NOTE');
  }
  // Exactly one CSS pixel short is still a partial row at normal scale.
  const beforeEnd = await viewport.evaluate(el => el.scrollHeight - el.clientHeight - 1);
  for (const offset of [0, 13, beforeEnd, Number.MAX_SAFE_INTEGER]) {
    await viewport.evaluate((el, top) => { el.scrollTop = top; }, offset);
    await settle(page);
    const result = await viewport.evaluate(el => {
      const bounds = el.getBoundingClientRect();
      const map = document.querySelector('.ui-file-map').getBoundingClientRect();
      const edge = map.height ? map.top : document.querySelector('.nt-inspector').getBoundingClientRect().top;
      const rows = [...el.querySelectorAll('#rows > .row')].map(row => row.getBoundingClientRect())
        .filter(r => r.height && r.top < bounds.bottom && r.bottom > bounds.top);
      const last = rows.filter(r => r.bottom <= bounds.bottom).at(-1);
      // REG-LISTING-DENSITY: the middle of the row is an operand now. In row 29 that is the
      // link loc_1000004C4, which rightly jumps away; the mnemonic only selects its line.
      const mnemonic = el.querySelector('#rows > .row .c-mn').getBoundingClientRect();
      const x = mnemonic.left + 8;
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
    if (offset === 13) await editRow(page, result);
    if (offset === Number.MAX_SAFE_INTEGER) {
      assert.equal(result.row, await page.evaluate(() => window.__app.viewer.totalRows - 1));
    }
  }
}

async function lastRow(viewport) {
  return viewport.evaluate(el => {
    const viewer = window.__app.viewer;
    const row = viewer.totalRows - 1;
    const box = viewer.pool.find(node => node._row === row).getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    const hit = document.elementFromPoint(x, y)?.closest('#rows > .row')?._row;
    return { row, x, y, hit, top: el.scrollTop, remaining: el.scrollHeight - el.clientHeight - el.scrollTop,
      over: box.bottom - el.getBoundingClientRect().bottom, clip: viewer.rowsEl.style.clipPath };
  });
}

// PR #10210: measure the browser's clamped scrollTop, then move back
// exactly one rendered pixel. Integer scrollHeight - clientHeight can be
// either side of the real maximum, even for two adjacent viewport heights.
async function checkScrollLimit(page, scale) {
  const viewport = page.locator('#viewport.mode-asm');
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await settle(page);
  const end = await lastRow(viewport);
  const label = `${page.viewportSize().height}px @ ${scale}: ${JSON.stringify(end)}`;
  assert.ok(Math.abs(end.remaining) <= 1, label);
  assert.equal(end.hit, end.row, 'last row ' + label);
  await viewport.evaluate((el, top) => { el.scrollTop = top; }, end.top - 1 / scale);
  await settle(page);
  const before = await lastRow(viewport);
  assert.ok(Math.abs((end.top - before.top) * scale - 1) < 0.001, label);
  assert.equal(before.hit, undefined, 'partial final row ' + label);
  await page.evaluate(row => {
    const viewer = window.__app.viewer;
    viewer.select(row);
    viewer.revealRow(row);
  }, end.row);
  await settle(page);
  const revealed = await lastRow(viewport);
  assert.equal(revealed.top, end.top, 'reveal reaches the physical end ' + label);
  assert.equal(revealed.hit, end.row, 'revealed last row ' + label);
  await page.evaluate(() => window.__app.viewer.deselect());
  await editRow(page, revealed);
}

// PR #10210: the app debounces resize before measuring the viewer. Wait
// for the resize event, its pending measurement and the resulting paint.
async function resizeListing(page, height) {
  await page.setViewportSize({ width: 1440, height });
  await settle(page);
  await page.waitForFunction(() => window.__app._resizeTimer === null && !window.__app.viewer.frame);
}

// PR #10210: the debounced measurement must not snap a partial top
// row into place after ResizeObserver has revealed the selected last row.
async function resizeSelection(page) {
  const viewport = page.locator('#viewport.mode-asm');
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await settle(page);
  const last = await lastRow(viewport);
  await page.mouse.click(last.x, last.y);
  assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), last.row);
  await resizeListing(page, 899);
  const resized = await lastRow(viewport);
  assert.equal(resized.hit, last.row, JSON.stringify(resized));
  assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), last.row);

  // Scrolling the selection out of sight must leave the reader's place
  // alone, including the partial row at the top.
  await viewport.evaluate(el => { el.scrollTop = 13; });
  await settle(page);
  await resizeListing(page, 898);
  assert.equal(await viewport.evaluate(el => el.scrollTop), 13);
  assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), last.row);
  await page.evaluate(() => window.__app.viewer.deselect());
  await resizeListing(page, 900);
}

async function fractionalListing(page) {
  const viewport = page.locator('#viewport.mode-asm');
  for (const zoom of [0.9, 1.1, 1.25, 1.5, 1.75]) {
    // Zoom the whole app at 90%. Above 100%, magnify the listing within
    // the shell so the inspector stays inside the browser viewport.
    const target = zoom < 1 ? page.locator('html') : viewport;
    await target.evaluate((el, scale) => { el.style.zoom = scale; }, zoom);
    await settle(page);
    await viewport.evaluate(el => { el.scrollTop = 13; });
    await settle(page);
    assert.ok(await viewport.evaluate(el => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const rowAt = y => document.elementFromPoint(x, y)?.closest('#rows > .row');
      const partial = [...el.querySelectorAll('#rows > .row')].map(row => row.getBoundingClientRect())
        .find(box => box.top < r.bottom && box.bottom > r.bottom);
      return partial && rowAt(partial.top - 2) && !rowAt((partial.top + r.bottom) / 2);
    }), `no partial row before the end at zoom ${zoom}`);

    await checkScrollLimit(page, zoom);
    if (zoom === 1.1) {
      // The editor must still close on a real one-device-pixel scroll.
      await page.locator('.nt-ins-action[data-action="patch"]').click();
      const input = page.locator('#rows .inline-patch-input');
      await input.waitFor();
      await viewport.evaluate((el, scale) => { el.scrollTop -= 1 / scale; }, zoom);
      await input.waitFor({ state: 'detached' });
    }
    if (zoom === 0.9) {
      await resizeListing(page, 901);
      await checkScrollLimit(page, zoom);
      await resizeListing(page, 900);
    }
    await target.evaluate(el => { el.style.zoom = ''; });
    await settle(page);
  }
}

async function selectListing(page, section, rowCount) {
  await page.evaluate(({ name, count }) => {
    const app = window.__app;
    const region = app.store.get('regions').find(r => r.section === name);
    // Reuse a prefix of the cached ARM64 instructions without changing the sample.
    app.selectRegion(count ? { ...region, size: BigInt(count * 4) } : region, { silent: true });
  }, { name: section, count: rowCount });
  await settle(page);
}

// PR #10210: a cache hit paints only once. Rows pooled from __text used
// to inflate the scroll range for that paint and hide the last stub.
async function cachedShortListing(page) {
  await selectListing(page, '__stubs');
  await page.waitForFunction(() => {
    const { backend, viewer } = window.__app;
    return viewer.region.section === '__stubs' && backend.peek(viewer.region.id, 0, true)?.mn;
  });
  for (const [offset, count] of [[13, 3], ['end', 3], ['end', 20]]) {
    await selectListing(page, '__text');
    await page.evaluate(value => {
      const el = window.__app.viewer.vp;
      el.scrollTop = value === 'end' ? el.scrollHeight : value;
    }, offset);
    await settle(page);
    assert.ok(await page.evaluate(() => window.__app.viewer.vp.scrollTop > 0));
    if (count === 3) await selectListing(page, '__stubs');
    else await selectListing(page, '__text', count);
    const result = await page.evaluate(() => {
      const { viewer } = window.__app;
      const last = viewer.pool[viewer.totalRows - 1];
      const box = last.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return { count: viewer.totalRows, height: box.height, hit: hit?.closest('.row')?._row,
        scrollable: viewer.vp.scrollHeight > viewer.vp.clientHeight, clip: viewer.rowsEl.style.clipPath };
    });
    assert.equal(result.count, count);
    assert.ok(result.height > 0 && !result.scrollable, JSON.stringify(result));
    assert.equal(result.clip, '', JSON.stringify(result));
    assert.equal(result.hit, count - 1, JSON.stringify(result));
  }
  await selectListing(page, '__text');
}

// PR #10210: integer heights match in every case. Only the first three
// have a half-pixel overhang and a single physical scroll step.
async function roundedViewportFit(page) {
  const viewport = page.locator('#viewport.mode-asm');
  for (const [height, zoom, count, steps] of [
    [793, 1.25, 21, 1], [947, 1.75, 19, 1], [298, 1.25, 3, 1],
    [766, 1.25, 20, 0], [986, 1.75, 20, 0],
  ]) {
    await viewport.evaluate((el, scale) => { el.style.zoom = scale; }, zoom);
    // Keep the same half-pixel fixture after enlarging the map hit area.
    const mapHeight = await page.locator('.ui-file-map').evaluate(el => el.getBoundingClientRect().height);
    await resizeListing(page, height + (mapHeight ? mapHeight - 8 : 0));
    if (count === 3) await selectListing(page, '__stubs');
    else await selectListing(page, '__text', count);
    const before = await lastRow(viewport);
    const label = `${height}px @ ${zoom}: ${JSON.stringify(before)}`;
    assert.equal(before.row, count - 1, label);
    assert.equal(before.top, 0, label);
    assert.equal(before.remaining, 0, label);
    assert.equal(before.over, steps * 0.5, label);
    assert.equal(before.hit, steps ? undefined : count - 1, label);
    await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await settle(page);
    const end = await lastRow(viewport);
    assert.ok(Math.abs(end.top * zoom - steps) < 0.001, label);
    assert.equal(end.clip, '', label);
    assert.equal(end.hit, count - 1, label);
    // Home requests offset zero even when the rounded limit is also zero.
    await viewport.press('Home');
    await settle(page);
    const home = await lastRow(viewport);
    assert.equal(home.top, 0, label);
    assert.equal(home.hit, before.hit, label);
    await selectListing(page, '__text');
  }
  await viewport.evaluate(el => { el.style.zoom = ''; });
  await resizeListing(page, 900);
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
  if (page.viewportSize().width === 820) {
    // PR #10210: tapping a Flow block navigates to Code. A hover title
    // alone cannot expose the missing suffix of a clipped call on touch.
    const list = page.locator('.ui-graph-text');
    await list.locator('summary').tap();
    const entry = list.locator('.ui-list-row').first();
    const text = await entry.innerText();
    assert.ok(text.includes('bl ' + longName), text);
    assert.ok(!text.includes('bl ' + symbol), 'short calls stay in the graph');
    assert.ok(await entry.evaluate(el => el.scrollWidth <= el.clientWidth), 'the full call wraps inside its row');
    await list.locator('summary').tap();
  }
  await calls.first().click();
  await page.waitForURL(new RegExp('/code/' + main + '$'));
}

// REG-EXPLORER-SIZE-DEDUPE: .nt-size renders column 3 in Explorer -> Functions
// on desktop/iPad; .ui-list-row-meta in the narrow star column must stay hidden
// so estimated sizes never duplicate as "~108 B  ~...".
async function explorerSizes(page) {
  await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
  const rows = page.locator('.ui-explorer-content .ui-index-function');
  await rows.first().waitFor();
  await settle(page);
  // REG-EXPLORER-CELLS: function names, addresses and sizes share a
  // fixed-height row. Word wrapping used to leave only the leading hyphen.
  const report = await page.evaluate(() => [...document.querySelectorAll('.ui-explorer-content .ui-index-function')].slice(0, 8).map(row => {
    const size = row.querySelector('.nt-size');
    const meta = row.querySelector('.ui-list-row-meta');
    const sizeRect = size?.getBoundingClientRect();
    const metaRect = meta?.getBoundingClientRect();
    return {
      lines: [...row.querySelectorAll('.ui-list-row-title, .ui-list-row-subtitle, .nt-size')].every(
        n => getComputedStyle(n).whiteSpace === 'nowrap' && n.scrollHeight <= n.clientHeight + 1),
      sizeText: size?.textContent?.trim() ?? '',
      sizeVisible: Boolean(sizeRect && sizeRect.width > 0 && sizeRect.height > 0),
      sizeFits: Boolean(size && size.scrollWidth <= size.clientWidth + 1),
      metaDisplay: meta ? getComputedStyle(meta).display : 'none',
      metaWidth: metaRect ? metaRect.width : 0,
    };
  }));
  assert.ok(report.length > 0 && report.some(r => r.sizeVisible), JSON.stringify(report));
  for (const r of report) {
    assert.ok(r.lines, JSON.stringify(r));
    if (r.sizeText) {
      assert.ok(r.sizeVisible && r.sizeFits, JSON.stringify(r));
    }
    assert.equal(r.metaDisplay, 'none', JSON.stringify(r));
    assert.equal(r.metaWidth, 0, JSON.stringify(r));
  }
  // REG-EXPLORER-PSEUDO: row selection follows the remembered Calls tab.
  // Its explicit Pseudo-C button must open that function directly instead.
  const target = rows.first();
  await page.evaluate(() => window.__app.setUiResume({ lastFunctionTab:'calls' }));
  await target.locator('.ui-list-row-title').click();
  await page.waitForURL(/\/function\/\d+\/calls$/);
  const address = page.url().split('/').at(-2);
  await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
  await target.getByRole('button', { name:/^(疑似Cで開く|Open in Pseudo-C)$/ }).click();
  await page.waitForURL('**/function/' + address + '/pseudocode');
  await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
  await rows.first().waitFor();
  assert.doesNotMatch(await page.locator('.ui-edited-filter-chip').innerText(), /[（(]0[）)]/);
  const total = page.locator('.ui-function-breakdown');
  await total.waitFor();
  const breakdown = await total.innerText();
  assert.match(breakdown, /ライブラリ以外|Non-library/);
  await page.evaluate(() => window.__hexUi.router.navigate('/results'));
  await page.waitForFunction(expected => document.querySelector('.auto-index .ui-function-breakdown')?.innerText === expected, breakdown);
  await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
  await rows.first().waitFor();
  const column = page.locator('.nt-column[data-column="size"]');
  for (const direction of ['descending', 'ascending', 'descending']) {
    await column.click();
    await page.locator(`.nt-column[data-column="size"][data-direction="${direction}"]`).waitFor();
    const sizes = await rows.locator('.nt-size').evaluateAll(nodes => nodes
      .map(n => Number(n.textContent.replace(/[^0-9]/g, ''))).filter(Boolean));
    assert.ok(sizes.length > 1 && sizes.every((n, i) => i === 0 ||
      (direction === 'ascending' ? sizes[i-1] <= n : sizes[i-1] >= n)), JSON.stringify(sizes));
  }
  const viewport = page.viewportSize();
  if (viewport.width === 820) {
    await page.setViewportSize({width:390, height:844});
    await settle(page);
    await rows.first().waitFor();
    const cells = await rows.first().evaluate(row => [...row.querySelectorAll('.ui-list-row-title, .ui-list-row-subtitle, .nt-size')]
      .map(n => getComputedStyle(n).whiteSpace === 'nowrap' && n.clientHeight > 0 && n.scrollHeight <= n.clientHeight + 1));
    assert.deepEqual(cells, [true,true,true]);
    for (const width of [320, 390]) {
      await page.setViewportSize({width, height:844});
      await settle(page);
      const fits = await rows.first().evaluate(row => {
        const rect = s => row.querySelector(s).getBoundingClientRect();
        const size = rect('.nt-size'), open = rect('.ui-row-pseudocode'), star = rect('.ui-row-star');
        return size.right <= open.left && open.right <= star.left && star.right <= row.getBoundingClientRect().right;
      });
      assert.ok(fits, 'size, Pseudo-C and bookmark must have separate hit areas at ' + width);
    }
    assert.ok(await rows.first().locator('.ui-row-pseudocode').isVisible());
    assert.equal(await rows.first().locator('.ui-list-row-meta').isVisible(), false);
    await rows.first().locator('.ui-row-pseudocode').click();
    await page.locator('.nt-inspector .nt-ins-action:visible').first().waitFor();
    const clearance = await page.evaluate(async () => {
      const {store} = window.__app, before = store.get('deltaRestored');
      try {
        store.set({deltaRestored:{deltaKey:'narrow-pseudocode-notice', savedCount:5, updatedAt:42}});
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
        const strip = document.querySelector('.ui-delta-strip').getBoundingClientRect();
        const ins = document.querySelector('.nt-inspector').getBoundingClientRect();
        return strip.height > 0 && ins.height > 0 && ins.bottom <= strip.top + 0.5;
      } finally { store.set({deltaRestored:before}); }
    });
    assert.ok(clearance, 'restore notice must not occlude any part of function actions');
    await page.setViewportSize(viewport);
    await settle(page);
  }
  for (const scope of ['functions', 'strings']) {
    await page.evaluate(scope => window.__hexUi.router.navigate('/explorer/' + scope + '?q=example'), scope);
    assert.equal(await page.locator('.ui-search-field').inputValue(), 'example');
    // REG-SOURCE-LIST-ONE-SELECTION (tests/ui/source-list.browser.mjs): with the
    // sidebar shown the categories stand there, and the tabs are not repeated.
    await page.locator('.nt-source [data-scope="data"]').click();
    assert.equal(await page.locator('.ui-search-field').inputValue(), '');
  }
  await page.evaluate(() => {
    const slice = window.__app.currentSlice();
    const platform = window.__app.backend.platformInfo;
    const source = platform.normalizedDyldTruth ? platform.productDescriptor : slice.info;
    source.imports = [{name:'_sampleImport',library:'/sample/System'}, {name:'_unrelated',library:'/sample/Other'}];
    window.__hexUi.router.navigate('/explorer/external');
  });
  const lib = page.locator('.ui-explorer-content .ui-list-row-title').filter({hasText:'/sample/System'});
  await lib.click();
  await page.locator('.ui-import-library').waitFor();
  assert.deepEqual(await page.locator('.ui-explorer-content .ui-list-row-title').allTextContents(), ['_sampleImport']);
  await page.locator('.ui-import-library button').click();
  await lib.waitFor();
}

// REG-DESKTOP-TOAST-HUD: on wide/tablet layouts .auto-hud sits in the sidebar,
// so a recovery toast while .auto-hud is visible must stay in the lower dock
// below #viewport.mode-asm rather than overlapping the bottom assembly rows.
async function toastClearance(page, main) {
  await page.evaluate(addr => window.__hexUi.router.navigate('/code/' + addr), main);
  await page.locator('#viewport.mode-asm').waitFor();
  await settle(page);
  const metrics = await page.evaluate(async () => {
    const hud = document.querySelector('.auto-hud');
    const wasHidden = hud ? hud.hidden : true;
    if (hud) hud.hidden = false;
    const { toast } = await import('/js/ui.js');
    const { store } = window.__app;
    const beforeRestore = store.get('deltaRestored');
    store.set({ deltaRestored: { deltaKey: 'browser-toast-test', savedCount: 32, updatedAt: 123 } });
    const strip = document.querySelector('.ui-delta-strip');
    const dismiss = strip.querySelector('.ui-delta-dismiss');
    dismiss.focus({ preventScroll: true });
    toast('3230 個のクラスから、関数名 120 件とフィールド名 40 件を復元しました。');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const toastEl = document.querySelector('#overlays .toast');
    const vpRect = document.querySelector('#viewport.mode-asm').getBoundingClientRect();
    const toastRect = toastEl.getBoundingClientRect();
    const hudRect = hud ? hud.getBoundingClientRect() : null;
    const stripRect = strip.getBoundingClientRect();
    const focusRetained = document.activeElement === dismiss;
    const dismissRect = dismiss.getBoundingClientRect();
    // #10247: at the first tablet width with all four actions, preserve the
    // touch targets without wrapping the dismiss button over the code.
    const tabletActions = innerWidth === 820 ? [...strip.querySelectorAll('button')]
      .map(button => button.getBoundingClientRect())
      .map(rect => ({top:rect.top, width:rect.width, height:rect.height})) : null;
    const dismissHit = document.elementFromPoint((dismissRect.left + dismissRect.right) / 2,
      (dismissRect.top + dismissRect.bottom) / 2);
    // REG-RESTORE-NOTICE-ACTIONS: the notice must not cover the row's buttons.
    const actions = [...document.querySelectorAll('.nt-inspector .nt-ins-action')].map(node => node.getBoundingClientRect())
      .filter(rect => rect.width > 0);
    const actionsCovered = actions.filter(rect => rect.left < stripRect.right && stripRect.left < rect.right &&
      rect.top < stripRect.bottom && stripRect.top < rect.bottom).length;
    const noticesOverlap = toastRect.left < stripRect.right && stripRect.left < toastRect.right &&
      toastRect.top < stripRect.bottom && stripRect.top < toastRect.bottom;
    dismiss.click();
    await new Promise(resolve => requestAnimationFrame(resolve));
    const aloneRect = toastEl.getBoundingClientRect();
    toastEl.remove();
    store.set({ deltaRestored: beforeRestore });
    if (hud) hud.hidden = wasHidden;
    return {
      tabletActions,
      stripVisible: stripRect.width > 0 && stripRect.height > 0,
      stripDismissUsable: dismissHit === dismiss || dismiss.contains(dismissHit),
      focusRetained,
      noticesOverlap,
      actionsShown: actions.length,
      actionsCovered,
      aloneMovedToCenter: aloneRect.left < toastRect.left && strip.hidden,
      stripInDock: stripRect.top >= vpRect.bottom - 1,
      vpBottom: vpRect.bottom,
      toastTop: toastRect.top,
      toastLeft: toastRect.left,
      hudRight: hudRect ? hudRect.right : 0,
    };
  });
  assert.ok(metrics.toastTop >= metrics.vpBottom - 1, `toast overlapped assembly bottom: ${JSON.stringify(metrics)}`);
  assert.ok(metrics.toastLeft >= metrics.hudRight - 1, `toast overlapped sidebar auto-hud: ${JSON.stringify(metrics)}`);
  assert.ok(metrics.stripVisible && metrics.stripDismissUsable && metrics.focusRetained, JSON.stringify(metrics));
  assert.equal(metrics.noticesOverlap, false, JSON.stringify(metrics));
  assert.equal(metrics.actionsCovered, 0, JSON.stringify(metrics));
  if (metrics.tabletActions) {
    assert.equal(metrics.tabletActions.length, 4);
    for (const rect of metrics.tabletActions) {
      assert.ok(rect.width >= 44 && rect.height >= 44, JSON.stringify(metrics));
      assert.ok(Math.abs(rect.top - metrics.tabletActions[0].top) < 1, JSON.stringify(metrics));
    }
  }
  assert.ok(metrics.aloneMovedToCenter && metrics.stripInDock, JSON.stringify(metrics));
}

// REG-NARROW-TOOLS: exercise the shipped cascade, overlay stack and keyboard
// routing. Examples are selected only; their code is never run.
// REG-SEARCH-RECEIPTS: a narrow screen must still show the decimal syntax,
// the file that was saved and the distinction between scanned and shown.
async function searchReceipts(page) {
  const input = page.locator('.ui-command-center > .ui-global-command');
  // REG-PHONE-SEARCH-HIT: fill() alone missed the adjacent menu stealing a click.
  const bounds = await input.boundingBox();
  assert.ok(bounds, 'the compact search field must be visible');
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  assert.ok(await input.evaluate(node => node === document.activeElement));
  const digits = '4294968384';
  await input.fill(digits);
  const row = page.locator('.ui-command-result').filter({hasText:'#' + digits});
  await row.waitFor({timeout:5000});
  assert.ok(await row.evaluate(el => [el, ...el.querySelectorAll('span')].every(node => {
    const box = node.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && node.scrollWidth <= node.clientWidth + 1;
  })), 'the number and decimal jump syntax fit');
  await input.press('Escape');
  for (const command of ['export', 'markdown', 'export changes']) {
    await input.fill('> ' + command);
    const [download] = await Promise.all([page.waitForEvent('download', {timeout:8000}), input.press('Enter')]);
    const name = download.suggestedFilename();
    const {size} = await stat(await download.path());
    const sizeText = await page.evaluate(async n => (await import('/js/format.js')).sizeText(n), size);
    const toast = page.locator('.toast').filter({hasText:name});
    await toast.waitFor({timeout:5000});
    assert.ok((await toast.innerText()).includes(sizeText));
    assert.ok(await toast.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  // REG-DEMANGLED-JUMP: the dedicated jump sheet has its own submit path.
  const target = await page.evaluate(async () => {
    const app = window.__app, symbols = app.symbols;
    const addr = symbols.funcs[0];
    const i = Array.from(symbols.addrs).findIndex(value => value === addr);
    if (i < 0) throw new Error('missing fixture symbol');
    symbols.names[i] = '_ZN6Widget4tickEv';
    symbols.gen++;
    const {showJump} = await import('/js/ui/panels/navigation.js');
    showJump(app);
    return String(addr);
  });
  const jump = page.locator('.sheet:not(.parked) .field input').last();
  await jump.fill('Widget::tick()');
  await jump.press('Enter');
  await jump.waitFor({state:'hidden',timeout:5000});
  assert.equal(await page.evaluate(() => {
    const a = window.__app;
    return String(a.viewer.rowAddress(a.store.get('selectedRow')));
  }), target);
  // REG-MOV-ALIAS: paste the displayed numeric result back into instruction search.
  const search = async (kind, query) => page.evaluate(async args => {
    (await import('/js/ui.js')).closeAllSheets();
    (await import('/js/panels.js')).showSearch(window.__app,{...args,autorun:true});
  }, {kind, query});
  await search('num','1');
  const active = page.locator('.sheet:not(.parked)').last();
  await active.getByText(/MOVZ W1, #0x1 \(1\)/).first().waitFor({timeout:10000});
  const literal = (await active.innerText()).match(/MOVZ W1, #0x1 \(1\)/)[0];
  await search('asm',literal);
  await active.getByText(/mov w1, #1/i).first().waitFor({timeout:10000});
  assert.match(await active.innerText(), /100000454/);
  await page.evaluate(async () => {
    (await import('/js/ui.js')).closeAllSheets();
    const {classifyFeaturesAndEngineAsync} = await import('/js/features.js');
    const strings = Array.from({length:260}, (_, i) => ({text:'user_login_token_reward_' + i}));
    const index = await classifyFeaturesAndEngineAsync(strings);
    (await import('/js/panels-base.js')).showFeatures({
      store:window.__app.store, backend:{}, stringIndex:strings, featureIndex:{...index,source:strings,engine:{id:'unity',note:'Unity (cached guess)'}},
    });
  });
  const sheet = page.locator('.sheet:not(.parked)').last();
  await sheet.getByText(/260 strings scanned.*Groups can overlap/).waitFor({timeout:5000});
  assert.ok(await sheet.getByText('200 shown / 260 matched', {exact:true}).count() >= 2);
  assert.doesNotMatch(await sheet.innerText(), /Unity/);
  assert.match(await sheet.locator('.feature-totals').innerText(), /260 total = 260 classified \+ 0 unclassified \+ 0 metadata/);
}

async function narrowToolSheets(page, main) {
  await page.evaluate(async () => {
    (await import('/js/i18n.js')).setLang('en');
    (await import('/js/tools-base.js')).showScript(window.__app);
  });
  await page.getByRole('button', { name:'Examples', exact:true }).click();
  const current = page.locator('.sheet:not(.parked)');
  assert.equal(await current.locator('.sheet-title').textContent(), 'Examples');
  const sample = current.getByRole('button', {name:/Search functions by name/});
  assert.ok(await sample.isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await current.locator('.sheet-title').textContent(), 'Script');
  await page.getByRole('button', { name:'Examples', exact:true }).click();
  await sample.click();
  assert.equal(await current.locator('.sheet-title').textContent(), 'Script');
  assert.match(await current.locator('textarea').inputValue(), /const word = 'init'/);
  assert.equal(await current.locator('.script-result').textContent(), '');
  await page.evaluate(async () => {
    (await import('/js/ui.js')).closeAllSheets();
    const {showTypes} = await import('/js/tools-base.js');
    await showTypes({store:{get:key=>key==='currentRegion'?{}:null},
      analyzeFunctionAt:async()=>({model:{instructions:[]}}),
      notes:{typeOf:(_a,k)=>k==='ret'?('CUSTOM_T'.repeat(12)+' *'):null}}, 1n);
  });
  const customReturn = current.getByRole('button',{name:/CUSTOM_T/});
  assert.match(await customReturn.innerText(), /Custom type/);
  assert.doesNotMatch(await customReturn.innerText(), /\b(?:High|Medium|Low)\b/);
  assert.doesNotMatch(await current.innerText(), /Confidence for all inferred types/);
  assert.equal(await current.locator('details.type-evidence').count(), 0);
  await customReturn.click();
  const checked=page.getByRole('menuitemcheckbox',{checked:true,name:'CUSTOM_T'.repeat(12)+' *',exact:true});
  await checked.waitFor();
  const picker=await page.locator('.menu').boundingBox();
  assert.ok(picker.x>=0 && picker.x+picker.width<=page.viewportSize().width,JSON.stringify(picker));
  await page.keyboard.press('Escape');
  assert.equal(await current.locator('.sheet-title').textContent(), 'Arguments, Return & Variables');
  assert.equal(await page.locator('.menu').count(),0);
  // REG-TYPE-OVERRIDE: the method encoding is shared by all declared rows.
  for (const allCustom of [false, true]) {
    await page.evaluate(async all => {
      (await import('/js/ui.js')).closeAllSheets();
      const {showTypes} = await import('/js/tools-base.js');
      const method = {imp:1n, raw:{implementationProven:true}, selector:'take:', types:'v24@0:8@16'};
      await showTypes({
        store:{get:key=>({architecture:'arm64',currentRegion:{}})[key]},
        objcRuntime:{methodsByIMP:new Map([['1',[method]]])},
        analyzeFunctionAt:async()=>({model:{startAddress:1n,instructions:[]}}),
        notes:{typeOf:(_a,k)=>all || k==='ret' ? 'CUSTOM_T' : null},
      }, 1n);
    }, allCustom);
    const evidence = current.locator('details.type-evidence');
    assert.equal(await current.getByRole('button',{name:/Custom type/}).count(), allCustom ? 4 : 1);
    if (allCustom) assert.equal(await evidence.count(), 0);
    else {
      assert.equal(await evidence.locator('p').count(), 1);
      assert.match(await evidence.textContent(), /Method encoding.*v24@0:8@16/);
    }
  }
  await page.evaluate(async () => {
    (await import('/js/ui.js')).closeAllSheets();
    (await import('/js/ui/panels/search.js')).showSearch(window.__app,{kind:'hex'});
  });
  const bounds=await current.locator('.search-kind-controls .chips button').evaluateAll(bs=>bs.map(b=>{
    const rect=b.getBoundingClientRect(),host=b.closest('.sheet-body').getBoundingClientRect();
    return {x:rect.x,right:rect.right,y:rect.y,bottom:rect.bottom,hostX:host.x,hostRight:host.right};
  }));
  assert.equal(bounds.length,6);
  for(const r of bounds) assert.ok(r.x>=r.hostX && r.right<=r.hostRight && r.bottom>r.y,JSON.stringify(r));
  assert.ok(bounds[3].y>=bounds[0].bottom,'the last three modes occupy a second row');
  await page.evaluate(async a=>{
    (await import('/js/ui.js')).closeAllSheets();
    window.__hexUi.router.navigate('/function/'+a+'/flow');
  },main);
  const panel=page.locator('[data-screen="function"]');
  const flowTab=panel.locator('[role="tab"][aria-selected="true"]');
  await flowTab.focus();
  const was=await page.evaluate(a=>window.__app.bookmarks.has(BigInt(a)),main);
  await page.keyboard.press('b');
  assert.equal(await page.evaluate(a=>window.__app.bookmarks.has(BigInt(a)),main),!was);
  await page.keyboard.press('b');
  assert.equal(await page.evaluate(a=>window.__app.bookmarks.has(BigInt(a)),main),was);
  await page.evaluate(async a=>(await import('/js/tools-base.js')).showCfg(window.__app,BigInt(a)),main);
  await current.getByRole('button',{name:'How to read this graph'}).click();
  const red=current.locator('li').filter({hasText:'Red edge'});
  assert.match(await red.innerText(),/Path when the condition is false/);
  assert.doesNotMatch(await current.innerText(),/[ぁ-んァ-ン一-龯]/);
}

async function samplePage(browser, server, locale, width, height, check) {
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
    await check(page, main);
    assert.deepEqual(errors, []);
    console.log(`ok  ${locale} ${width}×${height} workbench boundaries`);
  } finally { await page.close(); }
}

const browser = await chromium.launch();
const server = await serve();
try {
  await samplePage(browser, server, 'en', 320, 740, searchReceipts);
  await samplePage(browser, server, 'en', 360, 740, narrowToolSheets);
  for (const locale of ['ja-JP', 'en']) {
    for (const [width, height] of [[1440, 900], [820, 1180]]) {
      await samplePage(browser, server, locale, width, height, async (page, main) => {
        await omnibox(page);
        await listing(page);
        if (locale === 'ja-JP' && width === 1440) {
          await resizeSelection(page);
          await cachedShortListing(page);
          await fractionalListing(page);
          await roundedViewportFit(page);
        }
        await flow(page, main);
        await toastClearance(page, main);
        await explorerSizes(page);
        if (width === 820) {
          await page.setViewportSize({ width: 393, height: 852 });
          await omnibox(page);
        }
      });
    }
  }
  await samplePage(browser, server, 'en', 1024, 494, async (page, main) => {
    const square = await page.evaluate(() => {
      const app = window.__app;
      return app.symbols.functionList(app.codeRegion(), 50).find(f => f.name === '_square').addr.toString();
    });
    for (const tab of ['pseudocode', 'runtime']) {
      await page.evaluate(async ({square, tab}) => {
        const ui = window.__hexUi;
        ui.router.navigate('/function/' + square + '/' + tab);
        (await ui.assistantReady).open({focus:false});
      }, {square,tab});
      await settle(page);
      const state = await page.evaluate(() => {
        const ai = window.__hexUi.assistant;
        return [ai.contextFor().function.addressValue.toString(), ai.engine.localContext.currentAddress.toString(),
          ai.contextFor().selection, document.querySelector('.ai-context-chip').textContent,
          document.querySelector('.ai-empty-suggestions .ai-chip').textContent];
      });
      assert.deepEqual(state.slice(0,3),[square,square,null]);
      assert.ok(state.slice(3).every(text => text.includes('_square')), JSON.stringify(state));
    }
    await page.evaluate(() => window.__hexUi.router.navigate('/function/99999999999/runtime'));
    await settle(page);
    assert.match(await page.locator('#ui-route-host').innerText(), /could not be verified/i);
    const invalid = await page.evaluate(() => {
      const ai = window.__hexUi.assistant;
      return [ai.contextFor().function, ai.engine.localContext.currentAddress, ai.engine.localContext.selection];
    });
    assert.deepEqual(invalid,[null,null,null]);
    await page.evaluate(() => window.__hexUi.router.back());
    await page.waitForFunction(a => window.__hexUi.assistant.contextFor().function?.addressValue?.toString() === a, square);
    await page.evaluate(main => {
      window.__hexUi.assistant.close();
      window.__hexUi.router.navigate('/code/' + main);
    }, main);
    // REG-LISTING-DENSITY (css/ux.css) uses 30px rows at 507px and 678px;
    // #10239 had made them 44px, which left an iPad 13 instructions on
    // screen. Waiting for another size would keep the anchor checks below
    // from running. Check both the rendered and virtual row height.
    const narrowHeight = 30;
    const changeWidth = async (width, expectedHeight) => {
      await page.setViewportSize({width, height:494});
      await page.waitForFunction(h => window.__app.viewer.rowH === h, expectedHeight);
      // REG-VIEWER-RESIZE-PAINT: measure() updates viewer.rowH synchronously
      // and schedules the pool repaint on rAF. Wait for resize debounce and
      // frame paint before reading the painted row's bounding rect (which can
      // still be display:none / height 0 immediately after narrowing->widening
      // from a scrolled-to-end 30px viewport).
      await settle(page);
      await page.waitForFunction(() => window.__app._resizeTimer === null && !window.__app.viewer.frame);
      assert.equal(await page.locator('#viewport .row').first().evaluate(row => row.getBoundingClientRect().height), expectedHeight);
    };
    const position = () => page.evaluate(() => {
      const v = window.__app.viewer;
      return [v.topAddress().toString(), v.vp.scrollTop % v.rowH, v.rowAddress(v.selectedRow).toString()];
    });
    for (const [wide, narrow] of [[1024,507],[1366,678]]) {
      await changeWidth(wide, 22);
      for (const [row, inset] of [[0,0],[7,13],[19,5],[26,11],[45,10]]) {
        await page.evaluate(([row, inset]) => {
          const v = window.__app.viewer;
          v.goToRow(row,'top',inset);
        }, [row,inset]);
        await settle(page);
        const before = await position();
        assert.equal(before[1], inset);
        await changeWidth(narrow, narrowHeight);
        assert.deepEqual(await position(), before);
        await changeWidth(wide, 22);
        assert.deepEqual(await position(), before);
      }
    }

    // Near the end, the narrow viewport can fit the old logical row even
    // though its old pixel offset exceeded the old-height canvas's limit.
    // At row 46 this may also hit the genuine new-height canvas limit:
    // only that final physical clamp is allowed.
    await page.evaluate(() => window.__app.viewer.goToRow(46, 'top', 10));
    await changeWidth(678, narrowHeight);
    const [actualNearEnd, expectedNearEnd] = await page.evaluate(() => {
      const v = window.__app.viewer;
      return [v.vp.scrollTop, Math.min(46 * v.rowH + 10, v.vp.scrollHeight - v.vp.clientHeight)];
    });
    assert.equal(actualNearEnd, expectedNearEnd);
    await changeWidth(1366, 22);

    // #10239: 30px touch rows fit fewer lines than 22px desktop rows. In both
    // directions the row on top stays, up to the scroll limit of the new height.
    const scrollToEnd = () => page.evaluate(() => {
      const v = window.__app.viewer;
      v.goToRow(v.totalRows - 1, 'top');
    });
    await scrollToEnd();
    const wideEnd = await page.evaluate(() => { const v = window.__app.viewer; return [Number(v.topRow()), v.vp.scrollTop % v.rowH]; });
    const wideSelection = (await position())[2];
    await changeWidth(678, narrowHeight);
    // REG-LISTING-DENSITY: at 30px a line (44px before) the narrow page is 2px
    // too short to keep that row on top. As above, only the physical limit of
    // the new height may move it.
    const [actualEnd, expectedEnd] = await page.evaluate(([row, inset]) => {
      const v = window.__app.viewer;
      return [v.vp.scrollTop, Math.min(row * v.rowH + inset, v.vp.scrollHeight - v.vp.clientHeight)];
    }, wideEnd);
    assert.equal(actualEnd, expectedEnd);
    assert.equal((await position())[2], wideSelection);
    await scrollToEnd();
    const narrowEnd = await page.evaluate(() => { const v = window.__app.viewer; return [Number(v.topRow()), v.vp.scrollTop % v.rowH]; });
    const selectedAtEnd = (await position())[2];
    await changeWidth(1366, 22);
    const [actualWide, expectedWide] = await page.evaluate(([row, inset]) => {
      const v = window.__app.viewer;
      return [v.vp.scrollTop, Math.min(row * v.rowH + Math.min(inset, v.rowH - 1), v.vp.scrollHeight - v.vp.clientHeight)];
    }, narrowEnd);
    assert.ok(Math.abs(actualWide - expectedWide) <= 1, JSON.stringify([actualWide, expectedWide]));
    assert.equal((await position())[2],selectedAtEnd);
  });
  await samplePage(browser, server, 'ja-JP', 820, 1180, async page => {
    await page.evaluate(() => {
      const v = window.__app.viewer;
      v.select(4);
      v.goToRow(2, 'top', 3);
    });
    const position = () => page.evaluate(() => {
      const v = window.__app.viewer;
      return [v.topAddress().toString(), v.vp.scrollTop % v.rowH, v.rowAddress(v.selectedRow).toString()];
    });
    const initial = await position();
    assert.equal(initial[1],3);
    for (const [width,height] of [[1180,820],[390,844],[820,1180]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(() => window.dispatchEvent(new Event('orientationchange')));
      await settle(page);
      await page.waitForFunction(() => window.__app._resizeTimer === null && !window.__app.viewer.frame);
      assert.deepEqual(await position(),initial);
    }
  });
  const scaled = await chromium.launch({ args: ['--force-device-scale-factor=0.9'] });
  try {
    await samplePage(scaled, server, 'ja-JP', 1440, 901, page => checkScrollLimit(page, 0.9));
  } finally { await scaled.close(); }
} finally { await browser.close(); server.close(); }
