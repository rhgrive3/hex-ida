// PR #10210: one wheel step in WebKit can clip the last instruction
// without changing the integer scrollTop. The editor must lose focus too.
import assert from 'node:assert/strict';
import { webkit } from 'playwright';
import { serve } from '../ai-ui-support.mjs';

const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

async function checkWheel(page, zoom) {
  const viewport = page.locator('#viewport.mode-asm');
  await viewport.evaluate((el, scale) => { el.style.zoom = scale; }, zoom);
  await settle(page);
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await settle(page);
  const last = await viewport.evaluate(() => {
    const viewer = window.__app.viewer;
    const row = viewer.totalRows - 1;
    const box = viewer.pool.find(node => node._row === row).getBoundingClientRect();
    return { row, x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await page.mouse.click(last.x, last.y);
  assert.equal(await page.evaluate(() => window.__app.viewer.selectedRow), last.row);
  await page.locator('.nt-ins-action[data-action="patch"]').click();
  const input = page.locator('#rows .inline-patch-input');
  await input.waitFor();
  await settle(page);
  assert.ok(await input.evaluate(el => {
    const box = el.getBoundingClientRect();
    return document.activeElement === el && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === el;
  }), 'Patch starts visible and focused');
  // The sample already ends in nop. Keep a distinct draft and a reference
  // to this specific input so a hidden edit cannot look like a no-op.
  await input.fill('ret');
  const editor = await input.elementHandle();
  const box = await viewport.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -1);
  await page.waitForFunction(({ row, y }) => {
    const rect = window.__app.viewer.pool.find(node => node._row === row).getBoundingClientRect();
    return rect.top + rect.height / 2 > y;
  }, last);
  await settle(page);
  assert.ok(await page.evaluate(({ x, y }) => !document.elementFromPoint(x, y)?.closest('#rows > .row'), last),
    'the wheel step clips the final instruction');
  assert.ok(await editor.evaluate(el => !el.isConnected && document.activeElement !== el), 'wheel dismisses Patch and releases focus');
  await page.keyboard.type('nop');
  assert.equal(await editor.evaluate(el => el.value), 'ret');
  assert.equal(await input.count(), 0);
}

const browser = await webkit.launch();
const server = await serve();
try {
  for (const [height, zoom] of [[900, 1.5], [902, 1.75]]) {
    const page = await browser.newPage({ viewport: { width: 1440, height }, locale: 'ja-JP' });
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    try {
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.waitForFunction(() => !!window.__hexUi);
      await page.evaluate(async () => {
        const app = window.__app;
        await app.openSample();
        await app.symbolsReady;
        await app.ensureFunctions(app.codeRegion());
        const main = app.symbols.functionList(app.codeRegion(), 50).find(f => f.name === '_main');
        window.__hexUi.router.navigate('/code/' + main.addr);
      });
      await checkWheel(page, zoom);
      assert.deepEqual(errors, []);
      console.log(`ok  WebKit 1440×${height} @ ${zoom} Patch wheel dismissal`);
    } finally { await page.close(); }
  }
} finally { await browser.close(); server.close(); }
