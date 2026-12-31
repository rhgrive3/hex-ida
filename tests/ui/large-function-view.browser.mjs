// REG-CUT-CODE-NOTE and REG-LONG-LINE-NUMBER: what a very large function looks
// like. The production function screen shows C whose size and warnings are those
// of YWP 0x100E91048; the result is given at the query boundary, because that
// file is private.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startStaticServer } from '../perf/bainary-ux-probe.mjs';

const browser = await chromium.launch();
const server = await startStaticServer();

async function show(page, fn, count, warnings) {
  await page.evaluate(({ fn, count, warnings }) => {
    const app = window.__app;
    const addr = app.symbols.functionList(app.codeRegion(), 50)[fn].addr;
    const lines = [
      { kind: 'sig', text: 'void large_' + count + '(void)' }, { kind: 'ctrl', text: '{' },
      ...Array.from({ length: count - 3 }, (_, i) => ({ kind: 'stmt', indent: 1, text: `step(${i});` })),
      { kind: 'ctrl', text: '}' },
    ];
    app.analysisQueries = Object.create(app.analysisQueries, {
      decompile: { value: async () => ({ completeness: warnings.length ? 'partial' : 'complete', value: { lines, warnings } }) },
    });
    window.__hexUi.router.navigate('/function/' + addr + '/pseudocode');
  }, { fn, count, warnings });
  await page.waitForFunction((n) => {
    const rows = document.querySelectorAll('.ui-workspace-content .ui-pseudocode-line');
    return rows.length === n && rows[0].textContent.includes('large_' + n);
  }, count, { timeout: 60000 });
}

/** Height of the numbers of some lines, and the free space before the code. */
const numbers = (page) => page.evaluate(() => {
  const rows = [...document.querySelectorAll('.ui-workspace-content .ui-pseudocode-line')];
  return [0, 998, rows.length - 1].filter((i) => rows[i]).map((i) => {
    const row = rows[i], style = getComputedStyle(row, '::before');
    const probe = document.createElement('span');
    probe.textContent = String(i + 1);
    Object.assign(probe.style, { position: 'absolute', fontFamily: style.fontFamily, fontSize: style.fontSize, fontVariantNumeric: style.fontVariantNumeric });
    row.append(probe);
    const needs = probe.getBoundingClientRect().width;
    probe.remove();
    return { line: i + 1, needs, width: parseFloat(style.width) - parseFloat(style.paddingRight), before: parseFloat(getComputedStyle(row).paddingLeft) };
  });
});

try {
  for (const [width, height, lang] of [[390, 844, 'ja'], [390, 844, 'en'], [1440, 900, 'ja']]) {
    const page = await browser.newPage({ viewport: { width, height }, locale: lang === 'ja' ? 'ja-JP' : 'en-US' });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
    await page.waitForFunction(() => window.__hexUi && window.__app);
    await page.setInputFiles('#file-input', 'benchmarks/public/codefuse-arm64/inputs/a4e4c352d4e684f01b41d1a21a4e83cbc9a24cc57165494df95babd438ee4641.bin');
    await page.waitForFunction(() => (window.__app.symbols?.functionCount || 0) > 3, null, { timeout: 60000 });
    const at = `${width}x${height} ${lang}`;

    await show(page, 0, 13546, ['truncated-input:11851/80488']);
    const groups = page.locator('.ui-workspace-content .ui-code-chunk');
    assert.ok(await groups.count() > 1, at + ': offscreen rows have independent layout');
    const last = groups.last().locator('.ui-pseudocode-line').last();
    assert.equal(await last.getAttribute('data-display-line'), '13546');
    await last.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => {
      const row = document.querySelector('.ui-code-chunk:last-child .ui-pseudocode-line:last-child');
      return row?.innerText.trim() === '}' && row.getBoundingClientRect().top < innerHeight;
    });
    await page.locator('.ui-cut-code-note').scrollIntoViewIfNeeded();
    const note = page.locator('.ui-cut-code-note');
    assert.ok(await note.isVisible(), `${at}: the cut is said without a tap`);
    assert.match(await note.innerText(), lang === 'ja' ? /先頭の 11,851 命令だけ.*全 80,488 命令/ : /first 11,851 of 80,488 instructions/);
    const box = await note.boundingBox(), code = await page.locator('.ui-workspace-content .ui-pseudocode').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= code.y + 1, `${at}: the note stands above the code`);
    for (const n of await numbers(page)) {
      assert.ok(n.needs <= n.width + .5, `${at}: line number ${n.line} fits in one row ${JSON.stringify(n)}`);
      assert.ok(n.width < n.before, `${at}: line number ${n.line} ends before the code ${JSON.stringify(n)}`);
    }

    // A function of ordinary size keeps its layout and has no note.
    await show(page, 1, 40, []);
    assert.equal(await note.count(), 0);
    assert.equal(await page.locator('.ui-pseudocode.many-lines').count(), 0);
    await show(page, 2, 40, ['truncated-input:1/4']);
    const next = await page.evaluate(() => {
      const app = window.__app;
      return (app.symbols.functionList(app.codeRegion(), 50)[2].addr + 4n).toString();
    });
    await note.getByRole('button').click();
    await page.waitForFunction(n => window.__hexUi.router.current?.path === '/code/' + n
      && window.__app.store.get('displayMode') === 'asm', next);
    assert.deepEqual(errors, []);
    await page.close();
    console.log('PASS', at);
  }
} finally {
  await browser.close();
  server.close();
}
