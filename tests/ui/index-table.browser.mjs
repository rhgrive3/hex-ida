/*
 * The index, its 「表示」 panel, Settings and 高度な機能 in a real browser.
 * REG-INDEX-COLUMNS: every cell stands under its own title.
 * REG-INDEX-FOOT: counts, the library switch and the pages share one line that
 *   the lower edge of the window does not cut.
 * REG-INDEX-VIEW: columns, order and row height are the reader's.
 * REG-SETTINGS-ROWS: a label on the left, its control at the right edge, and no
 *   control wider than its row; what deletes is alone in its own group.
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
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 3).join(' ')}`); }
}

for (const [name, width, height, touch] of [['iPad', 1180, 820, true], ['iPad upright', 820, 1180, true], ['phone', 393, 852, true], ['Mac', 1440, 900, false]]) {
  const phone = width < 744;
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: touch, isMobile: touch });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo') && window.__app.store.get('symbolsReady') !== false);
  const go = async (route, ready) => { await page.evaluate((r) => window.__hexUi.router.navigate(r), route); await page.locator(ready).first().waitFor(); };
  const row = '.ui-explorer-content .ui-virtual-row > .ui-list-row';
  const openView = async () => {
    const button = page.locator('.ui-index-view-button');
    if (!await button.isVisible()) await page.locator('.ui-filter-toggle').click();
    await button.click();
    await page.locator('.ui-view-panel').waitFor();
  };
  const closeView = async () => { await page.keyboard.press('Escape'); await page.locator('.ui-view-panel').waitFor({ state: 'detached' }); };

  if (!touch) await check('REG-INDEX-STRIPES: colours follow logical rows and pseudocode is visible at rest', async () => {
    await go('/explorer/functions', row);
    await page.mouse.move(0, 0);
    // #10302: routes and theme changes can replace rows between locator
    // resolution and style reads. Sample the live DOM in a single frame.
    await page.locator(row + ' button.ui-row-pseudocode').first().waitFor();
    for (const colorScheme of ['dark', 'light']) {
      await page.emulateMedia({ colorScheme });
      const frame = await page.waitForFunction(selector => {
        const nodes = [...document.querySelectorAll(selector)];
        const buttons = nodes.flatMap(el => [...el.querySelectorAll('button.ui-row-pseudocode')]);
        if (nodes.length < 4 || !buttons.length) return false;
        const opacity = buttons.map(el => getComputedStyle(el).opacity);
        if (!opacity.every(value => value === '1')) return false;
        return {
          opacity,
          backgrounds: nodes.slice(0, 4).map(el => getComputedStyle(el).backgroundColor),
          line: getComputedStyle(nodes[0].parentElement, '::after').content,
        };
      }, row);
      const table = await frame.jsonValue();
      await frame.dispose();
      assert.ok(table.opacity.length > 0 && table.opacity.every(value => value === '1'));
      const [plain, stripe] = table.backgrounds;
      assert.notEqual(plain, stripe);
      assert.deepEqual(table.backgrounds, [plain, stripe, plain, stripe]);
      assert.equal(table.line, 'none');
      // Exercise a window starting at an odd zero-based index, with the same
      // row at two different DOM positions.
      const recycled = await page.evaluate(async selector => {
        const { VirtualList } = await import('/js/ui/primitives.js');
        const el = document.querySelector(selector);
        const list = new VirtualList({ items: Array.from({ length: 100 }, (_, i) => i),
          overscan: 0, rowHeight: 44, renderRow: () => el.cloneNode(false) });
        list.root.style.cssText = 'position:absolute; height:132px; width:320px; overflow:auto';
        el.closest('.ui-explorer-content').append(list.root);
        try {
          const read = () => getComputedStyle(list.window.querySelector('[data-virtual-index="1"] > .ui-index-row')).backgroundColor;
          list.render();
          const before = read();
          list.root.scrollTop = 44;
          list.render();
          return [before, list.window.firstElementChild.dataset.virtualIndex, read()];
        } finally { list.dispose(); list.root.remove(); }
      }, row);
      assert.deepEqual(recycled, [stripe, '1', stripe]);
    }
  });

  if (!touch) await check('REG-INDEX-RESIZE: a narrow viewport has room for both lines and restores desktop density', async () => {
    for (const scope of ['strings', 'functions']) {
      await go('/explorer/' + scope, row);
      const first = page.locator(row).first();
      const before = await first.evaluate(el => el.parentElement.offsetHeight);
      try {
        await page.setViewportSize({ width: 412, height });
        await page.waitForFunction(selector => document.querySelector(selector)?.parentElement.offsetHeight >= 44, row);
        const rows = await page.locator(row).evaluateAll(nodes => nodes.map(el => {
          const box = el.parentElement.getBoundingClientRect();
          const addr = el.querySelector('[data-cell="address"]').getBoundingClientRect();
          return addr.bottom <= box.bottom + 1 && addr.top >= box.top - 1;
        }));
        assert.ok(rows.length && rows.every(Boolean));
      } finally { await page.setViewportSize({ width, height }); }
      await page.waitForFunction(([selector, h]) => document.querySelector(selector)?.parentElement.offsetHeight === h, [row, before]);
    }
  });
  if (phone) await check('REG-PHONE-INDEX-NAME: share only adjacent columns, including after reorder', async () => {
    await page.setViewportSize({ width: 412, height });
    try {
      await go('/explorer/strings', row);
      for (const order of [['address','section','refs','star'], ['star','address','section','refs'], ['address','refs','section','star']]) {
        await page.evaluate(async order => (await import('/js/ui/index-view.js')).saveScopeColumns('strings', { order, hidden:[] }), order);
        const visible = order.filter(id => id !== 'address');
        await page.waitForFunction(cols => document.querySelector('.ui-screen[data-stacked]')?.dataset.columns === cols, ['name', ...visible].join(' '));
        const bad = await page.locator(row).evaluateAll((nodes, adjacent) => nodes.filter(item => {
          const box = id => item.querySelector('[data-cell="' + id + '"]').getBoundingClientRect();
          const name = box('name'), addr = box('address'), section = box('section');
          const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
          return (adjacent && (name.right < box('refs').left - 1 || section.top < name.bottom - 1)) ||
            overlap(addr, section) || ['star', 'refs'].some(key => [name, section, addr].some(cell => overlap(cell, box(key))));
        }).length, visible[0] === 'section');
        assert.equal(bad, 0, order.join(','));
      }
    } finally {
      await page.evaluate(() => localStorage.removeItem('hexviewer.index-view.v1'));
      await page.setViewportSize({ width, height });
    }
  });

  if (!phone) await check(`${name}: REG-INDEX-COLUMNS: titles stand over their cells`, async () => {
    for (const scope of ['functions', 'strings', 'external', 'sections']) {
      await go('/explorer/' + scope, row);
      const table = await page.evaluate((selector) => {
        const box = node => { const { left, right } = node.getBoundingClientRect(); return [left, right]; };
        const titles = new Map([...document.querySelectorAll('.nt-columns > [data-cell]')].filter(n => n.checkVisibility()).map(n => [n.dataset.cell, box(n)]));
        const wrong = [];
        let cells = 0;
        for (const item of document.querySelectorAll(selector)) for (const cell of item.querySelectorAll('[data-cell]')) {
          if (!cell.checkVisibility()) continue;
          cells++;
          const title = titles.get(cell.dataset.cell), own = box(cell);
          if (!title || Math.abs(title[0] - own[0]) > 1 || Math.abs(title[1] - own[1]) > 1) wrong.push([cell.dataset.cell, title, own]);
        }
        return { titles: [...titles.keys()], cells, wrong };
      }, row);
      assert.ok(table.titles.length >= 3 && table.cells >= 3, scope + JSON.stringify(table));
      assert.deepEqual(table.wrong, [], scope);
    }
  });

  await check(`${name}: REG-INDEX-FOOT: one choice of list, and the library switch only where it applies`, async () => {
    await go('/explorer/functions', row);
    if (phone) await page.locator('.ui-filter-toggle').click();
    const group = page.locator('.ui-index-filter');
    assert.equal(await group.getAttribute('role'), 'group');
    const pressed = () => group.locator('button[aria-pressed="true"]').allInnerTexts();
    assert.deepEqual(await pressed(), ['すべて']);
    // A library function of a known vendor, so that there is something to hide.
    await page.evaluate(async () => {
      const app = window.__app;
      const { FieldIndex } = await import('/js/fields.js');
      const first = app.symbols.functionList(app.codeRegion(), 5)[1];
      app.fields = new FieldIndex({ classes: [{ name: 'GADBannerView', methods: [{ addr: first.addr, sel: 'draw' }] }] });
      window.__hexUi.router.navigate('/code');
    });
    await go('/explorer/functions', row);
    if (phone && !await group.isVisible()) await page.locator('.ui-filter-toggle').click();
    const chip = page.locator('.ui-index-foot .ui-library-filter-chip');
    const hidden = await page.evaluate(async () => {
      const { libraryIndexFor } = await import('/js/analysis/library-code.js');
      return (await libraryIndexFor(window.__app)).folded.size;
    });
    assert.ok(hidden > 0, 'the fixture has a library function');
    await chip.waitFor();
    const all = await page.locator(row).count();
    const words = await chip.innerText();
    await chip.click();
    await page.waitForFunction(([selector, before]) => document.querySelectorAll(selector).length !== before, [row, all]);
    assert.notEqual(await chip.innerText(), words, 'the words say what the next press does');
    await chip.click();
    await group.locator('.ui-saved-filter-chip').click();
    await page.waitForFunction(() => document.querySelector('.ui-saved-filter-chip')?.getAttribute('aria-pressed') === 'true');
    assert.equal((await pressed()).length, 1, 'one choice at a time');
    assert.equal(await page.locator('.ui-library-filter-chip').count(), 0);
    await group.locator('button').first().click();
    const foot = await page.locator('.ui-index-foot').boundingBox();
    assert.ok(foot.y + foot.height <= height, JSON.stringify(foot));
  });

  await check(`${name}: REG-INDEX-VIEW: columns, their order and the row height are kept`, async () => {
    await go('/explorer/functions', row);
    await openView();
    const panel = page.locator('.ui-view-panel');
    const box = await panel.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, JSON.stringify(box));
    const lineHeight = () => page.locator('.ui-explorer-content .ui-virtual-row').first().evaluate(n => n.getBoundingClientRect().height);
    const standard = await lineHeight();
    if (touch) assert.ok(standard >= 44, 'a finger gets 44px unless the reader asks for less');
    await panel.getByRole('radio', { name: '詰める' }).click();
    await page.waitForFunction((before) => document.querySelector('.ui-explorer-content .ui-virtual-row').getBoundingClientRect().height < before, standard);
    if (touch) assert.ok(await lineHeight() >= 36);
    await panel.locator('[data-column-id="pseudocode"]').getByRole('switch').click();
    await page.waitForFunction((selector) => !document.querySelector(selector + ' [data-cell="pseudocode"]')?.checkVisibility(), row);
    // The keyboard moves a column as the grip does.
    const star = panel.locator('[data-column-id="star"] .ui-column-grip');
    for (let i = 0; i < 4; i++) await star.press('ArrowUp');
    assert.equal(await panel.locator('.ui-column-row').first().getAttribute('data-column-id'), 'star');
    await closeView();
    const order = () => page.evaluate((selector) => {
      const x = id => document.querySelector(`${selector} [data-cell="${id}"]`).getBoundingClientRect().left;
      return x('star') < x('size');
    }, row);
    assert.equal(await order(), true);
    await page.reload();
    await page.waitForFunction(() => !!window.__hexUi);
    await page.evaluate(() => window.__app.openSample());
    await page.waitForFunction(() => !!window.__app.store.get('fileInfo') && window.__app.store.get('symbolsReady') !== false);
    await go('/explorer/functions', row);
    assert.equal(await order(), true, 'after a reload');
    assert.ok(await lineHeight() < standard);
    await openView();
    await page.locator('.ui-view-reset').click();
    await page.waitForFunction((before) => document.querySelector('.ui-explorer-content .ui-virtual-row').getBoundingClientRect().height === before, standard);
    await closeView();
    assert.equal(await order(), false);
  });

  await check(`${name}: REG-INDEX-FOOT: the page number and its two arrows stand on one line`, async () => {
    // Failed on the first version of this pager: a grid of css/mobile.css for the
    // four controls of the old one put the arrows above and below the number.
    await page.evaluate(() => {
      const app = window.__app, queries = app.analysisQueries, funcs = app.symbols.funcs;
      app.symbols.funcs = null; // no short cut past the query below
      app.analysisQueries = {
        async snapshot() { return {}; },
        async functions(_snapshot, _filter, { offset, limit }) {
          const end = Math.min(601, offset + limit);
          const value = Array.from({ length: Math.max(0, end - offset) }, (_, i) => ({ address: 0x100004000n + BigInt(offset + i) * 4n, name: 'many-' + (offset + i), size: 4n }));
          return { value, completeness: 'complete', page: { offset, limit, returned: value.length, total: 601, next: end < 601 ? end : null } };
        },
      };
      window.__restore = () => { app.analysisQueries = queries; app.symbols.funcs = funcs; };
      window.__hexUi.router.navigate('/explorer/functions?q=many');
    });
    try {
      const pager = page.locator('.ui-explorer-pagination');
      await pager.waitFor();
      const boxes = await pager.locator('button, input').evaluateAll(nodes => nodes.map(n => { const b = n.getBoundingClientRect(); return { middle: b.top + b.height / 2, left: b.left, right: b.right, bottom: b.bottom }; }));
      assert.equal(boxes.length, 3);
      for (const [i, box] of boxes.entries()) {
        assert.ok(Math.abs(box.middle - boxes[0].middle) <= 1 && box.right <= width && box.bottom <= height && (!i || box.left >= boxes[i - 1].right), JSON.stringify(boxes));
      }
      await page.getByRole('button', { name: '次のページ' }).click();
      await page.waitForFunction(() => document.querySelector('.ui-explorer-page')?.value === '2');
    } finally { await page.evaluate(() => window.__restore()); }
  });

  if (!phone) await check(`${name}: dragging a grip moves its column`, async () => {
    await go('/explorer/functions', row);
    await openView();
    const from = await page.locator('[data-column-id="star"] .ui-column-grip').boundingBox();
    const to = await page.locator('[data-column-id="address"]').boundingBox();
    await page.mouse.move(from.x + 20, from.y + 20);
    await page.mouse.down();
    await page.mouse.move(from.x + 20, to.y + to.height / 2 + 40, { steps: 6 });
    await page.mouse.move(from.x + 20, to.y + 3, { steps: 6 });
    await page.mouse.up();
    assert.equal(await page.locator('.ui-column-row').first().getAttribute('data-column-id'), 'star');
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('hexviewer.index-view.v1')).view.columns.functions.order[0]), 'star');
    await page.locator('.ui-view-reset').click();
    await closeView();
  });

  await check(`${name}: REG-INDEX-DRAG: only the owner can move or end a drag`, async () => {
    await go('/explorer/functions', row);
    await openView();
    try {
      const result = await page.evaluate(() => {
        const rows = document.querySelector('.ui-view-panel .ui-column-rows');
        const moving = rows.querySelector('[data-column-id="star"]');
        const grip = moving.querySelector('.ui-column-grip');
        const originalCapture = grip.setPointerCapture;
        const order = () => [...rows.children].map(item => item.dataset.columnId).join(',');
        const send = (type, pointerId, options = {}) => grip.dispatchEvent(new PointerEvent(type, { pointerId, pointerType: 'mouse', button: 0, bubbles: true, ...options }));
        grip.setPointerCapture = () => {};
        try {
          const before = order();
          const top = { clientY: rows.firstElementChild.getBoundingClientRect().top + 1 };
          send('pointerdown', 7);
          const started = moving.classList.contains('is-moving');
          send('pointermove', 8, top);
          send('lostpointercapture', 8);
          const ignoredOther = moving.classList.contains('is-moving') && order() === before;
          send('pointermove', 7, top);
          const moved = order() !== before;
          send('lostpointercapture', 7);
          const ended = !moving.classList.contains('is-moving');
          send('pointermove', 7, top);
          return { started, ignoredOther, moved, ended, restored: order() === before };
        } finally {
          send('pointercancel', 7);
          grip.setPointerCapture = originalCapture;
        }
      });
      assert.deepEqual(result, { started: true, ignoredOther: true, moved: true, ended: true, restored: true });
    } finally { await page.locator('.ui-view-reset').click(); await closeView(); }
  });

  await check(`${name}: REG-INDEX-VIEW: unreadable data is reported and left alone`, async () => {
    await page.evaluate(() => localStorage.setItem('hexviewer.index-view.v1', '{"version":9}'));
    await go('/explorer/functions', row);
    await openView();
    await page.locator('.ui-view-panel').getByRole('radio', { name: 'ゆったり' }).click();
    assert.match(await page.locator('.ui-view-status').innerText(), /変更していません/);
    assert.equal(await page.evaluate(() => localStorage.getItem('hexviewer.index-view.v1')), '{"version":9}');
    const columns = page.locator('.ui-view-panel .ui-column-row');
    const order = () => columns.evaluateAll(nodes => nodes.map(node => node.dataset.columnId));
    const before = await order();
    await columns.nth(1).locator('.ui-column-grip').press('ArrowUp');
    assert.deepEqual(await order(), before, 'a rejected move must roll back');
    await page.evaluate(() => localStorage.removeItem('hexviewer.index-view.v1'));
    await columns.first().getByRole('switch').click();
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('hexviewer.index-view.v1')).view.columns.functions.order), before);
    await page.evaluate(() => localStorage.setItem('hexviewer.index-view.v1', '{"version":9}'));
    await page.locator('.ui-view-reset').click();
    assert.equal(await page.evaluate(() => localStorage.getItem('hexviewer.index-view.v1.unreadable')), '{"version":9}');
    await closeView();
  });

  await check(`${name}: REG-SETTINGS-ROWS: controls end at one edge inside a readable column`, async () => {
    for (const route of ['/settings', '/advanced']) {
      await go(route, `.ui-screen[data-screen="${route.slice(1)}"] .ui-rows`);
      const shape = await page.evaluate(() => {
        const lists = [...document.querySelectorAll('.ui-screen .ui-rows-list')].map(n => n.getBoundingClientRect());
        const ends = [...document.querySelectorAll('.ui-screen .ui-setting-row > :last-child')].map(n => Math.round(n.closest('.ui-rows-list').getBoundingClientRect().right - n.getBoundingClientRect().right));
        const spill = [...document.querySelectorAll('.ui-screen .ui-row > *')].filter(n => {
          const own = n.getBoundingClientRect(), list = n.closest('.ui-rows-list').getBoundingClientRect();
          return own.width && (own.left < list.left - .5 || own.right > list.right + .5);
        }).map(n => n.className);
        return { lefts: new Set(lists.map(n => Math.round(n.left))).size, width: Math.max(...lists.map(n => n.width)), ends: [...new Set(ends)], spill };
      });
      assert.equal(shape.lefts, 1);
      assert.ok(shape.width <= 640.5, JSON.stringify(shape));
      assert.ok(shape.ends.length <= 1, JSON.stringify(shape));
      assert.deepEqual(shape.spill, []);
    }
    const alone = await page.locator('.ui-reset-file').evaluate(n => n.parentElement.children.length);
    assert.equal(alone, 1, 'the destructive row is alone in its group');
  });

  await check(`${name}: settings open the list view and ask for the sidebar editor`, async () => {
    await go('/settings', '.ui-open-index-view');
    await page.locator('.ui-open-index-view').click();
    await page.locator('.ui-view-panel').getByRole('combobox', { name: '一覧' }).selectOption('strings');
    assert.deepEqual(await page.locator('.ui-column-row').evaluateAll(nodes => nodes.map(n => n.dataset.columnId)), ['address', 'section', 'refs', 'star']);
    await closeView();
    await page.evaluate(() => document.addEventListener('hex:edit-sidebar', () => { window.__asked = true; }, { once: true }));
    await page.locator('.ui-edit-sidebar').click();
    assert.equal(await page.evaluate(() => window.__asked), true);
    // The row opens the real editor of the sidebar, which closes again by its own button.
    const editor = page.getByRole('dialog', { name: 'サイドバーを編集' });
    await editor.waitFor();
    await editor.getByRole('button', { name: '閉じる', exact: true }).click();
    await editor.waitFor({ state: 'detached' });
  });

  await check(`${name}: a layout is saved, applied and deleted in its own row`, async () => {
    await page.locator('.ui-layout-name').fill('作業用');
    await page.locator('.ui-layout-name').press('Enter');
    await page.locator('.ui-layout-row').waitFor();
    await page.locator('[data-setting-group="theme"]').getByRole('radio', { name: 'ダーク' }).click();
    await page.locator('.ui-layout-row').getByRole('button', { name: '「作業用」を適用' }).click();
    await page.waitForFunction(() => window.__app.prefs.theme === 'system');
    await page.locator('.ui-layout-row').getByRole('button', { name: '「作業用」を削除' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '削除', exact: true }).click();
    await page.locator('.ui-layout-row').waitFor({ state: 'detached' });
  });
  await context.close();
}

await browser.close();
server.close();
if (failures) process.exit(1);
