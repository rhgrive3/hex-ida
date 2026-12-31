// #10201: exercise the production workspace, Find, Copy and both render modes.
// Supply deterministic bridge output at the query boundary so the test does
// not depend on the reviewed application's private binary or a WASM version.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startStaticServer } from '../perf/bainary-ux-probe.mjs';
import { openFunctionMenu } from './phone-shell.mjs';

const browser = await chromium.launch();
const server = await startStaticServer();
const errors = [];
const cHeader = '/* unresolved GP/FP return */ uint64_t sub_10056AB64('
  + Array.from({ length: 12 }, (_, i) => 'uint64_t a' + i).join(', ') + ')';
const objcHeader = '- (BOOL)application:(UIApplication *)application openURL:(NSURL *)url '
  + 'options:(NSDictionary<UIApplicationOpenURLOptionsKey,id> *)options';

async function show(page, header, count, fn) {
  const source = await page.evaluate(({ header, count, fn }) => {
    const app = window.__app;
    const addr = app.symbols.functionList(app.codeRegion(), 50)[fn].addr;
    const comment = header.startsWith('/*');
    app.notes.vars.set(addr + ':local_x0', 'savedBuffer');
    app.notes.vars.set(addr + ':local_x1', 'local_x2');
    const names = Array.from({ length: count }, (_, i) => 'local_x' + i);
    const lines = [
      { kind: comment ? 'decl' : 'stmt', text: header },
      { kind: comment ? 'sig' : 'ctrl', text: '{' },
      ...names.map((name, i) => ({ kind: 'decl', indent: 1, text: `uint8_t ${name}[${i + 2}];` })),
      { kind: 'stmt', indent: 1, text: 'consume(' + names.slice(3, 9).join(', ') + ', application, launchOptions, initialURL);' },
      { kind: 'stmt', indent: 6, text: 'nested(application, launchOptions, initialURL, inputBuffer, fallback, result);' },
      { kind: 'ctrl', text: '}' },
    ];
    app.analysisQueries = Object.create(app.analysisQueries, {
      decompile: { value: async () => ({ value: { lines } }) },
    });
    window.__hexUi.router.navigate('/function/' + addr + '/pseudocode');
    return lines.map(l => '    '.repeat(l.indent ?? 0) + l.text).join('\n');
  }, { header, count, fn });
  const code = page.locator('.ui-workspace-content .ui-pseudocode');
  await code.locator('.ui-pseudocode-line').filter({ hasText: header === cHeader ? 'sub_10056AB64' : 'openURL:' }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  return { code, source: source.replace('local_x0', 'savedBuffer') };
}

async function checkLayout(code) {
  const sig = code.locator('.is-sig');
  assert.equal(await sig.count(), 1);
  assert.match(await sig.textContent(), /sub_10056AB64|openURL:/);
  const metrics = await code.evaluate(pane => {
    const header = pane.querySelector('.is-sig');
    const first = [...pane.querySelectorAll('.ui-pseudocode-line')].find(el => el.textContent.includes('consume('));
    const bounds = pane.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(header);
    const fits = () => [...range.getClientRects()].every(r => r.left >= bounds.left - 1 && r.right <= bounds.right + 1);
    const firstRect = first.getBoundingClientRect();
    const result = {
      inside: bounds.right <= innerWidth + 1 && bounds.left >= 0 && document.body.scrollWidth <= innerWidth + 1,
      visible: firstRect.height > 0 && firstRect.top >= bounds.top && firstRect.bottom <= Math.min(bounds.bottom, innerHeight),
      wrapped: header.clientHeight > parseFloat(getComputedStyle(header).lineHeight) && fits(),
      wrapMode: pane.classList.contains('wrap'),
      phone: innerWidth <= 480,
    };
    pane.scrollLeft = 160;
    result.scroll = pane.scrollLeft;
    result.stillFits = fits();
    pane.scrollLeft = 0;
    return result;
  });
  assert.ok(metrics.inside && metrics.wrapped && metrics.visible && metrics.stillFits, JSON.stringify(metrics));
  if (!metrics.phone) assert.equal(metrics.wrapMode, false);
  if (metrics.wrapMode) assert.equal(metrics.scroll, 0);
  else assert.ok(metrics.scroll > 0, 'long body still scrolls independently');
}

async function exercise(width, height, lang, theme) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 900, colorScheme: theme });
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await page.waitForFunction(() => !!window.__hexUi);
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  await page.evaluate(async ({ lang, theme }) => {
    const app = window.__app;
    await app.symbolsReady;
    await app.ensureFunctions(app.codeRegion());
    (await import('/js/i18n.js')).setLang(lang);
    document.documentElement.dataset.theme = theme;
    navigator.clipboard.writeText = async text => { window.copiedText = text; };
  }, { lang, theme });

  const openDisplay = async () => {
    await page.locator(width === 390 ? '.nt-title' : '#ui-function-panel-pseudocode-tab').click();
  };
  const toggleReading = () => page.getByRole('menuitemcheckbox', { name: /JS風に読む|JS-style view/ }).click();
  if (width === 820) {
    // REG-READING-LABELS: test the actual sample before injecting the fixture.
    await page.setViewportSize({ width: 744, height });
    await page.evaluate(() => {
      const app = window.__app;
      const main = app.symbols.functionList(app.codeRegion(), 50).find(fn => fn.name === '_main');
      window.__hexUi.router.navigate('/function/' + main.addr + '/pseudocode');
    });
    const bar = page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first();
    await bar.locator('.ui-prelude-fold-bar').waitFor();
    await openFunctionMenu(page);
    await page.getByRole('menuitemcheckbox', { name: /JS風に読む|JS-style view/ }).click();
    const copy = bar.getByRole('button', { name: /^(Cをコピー|Copy C)$/ });
    await copy.waitFor();
    const top = (await copy.boundingBox()).y;
    const notice = bar.locator('.ui-decompile-notice');
    if (await notice.isVisible()) assert.ok(Math.abs((await notice.boundingBox()).y - top) < 12, 'warning shares the toolbar row');
    await openDisplay();
    await toggleReading();
    await page.setViewportSize({ width, height });
  }
  const { code, source } = await show(page, cHeader, 40, 0);
  await checkLayout(code);
  if (width >= 820) {
    // REG-UI-PRACTICE-INSET: preserve space around the label without pushing tabs offscreen.
    const guide = page.locator('.ui-workspace-head .ui-sample-guide');
    assert.ok(await guide.isVisible());
    const insets = await guide.evaluate(button => {
      const box = button.getBoundingClientRect();
      const label = button.querySelector('span').getBoundingClientRect();
      return [label.left - box.left, box.right - label.right];
    });
    assert.ok(insets.every(px => px >= 8), JSON.stringify(insets));
    const tabs = page.locator('.ui-workspace-head [role="tablist"]');
    assert.ok(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  if (width === 390 && !await code.evaluate(pane => pane.classList.contains('wrap'))) {
    // On the device-report branch the narrow layout already enables Wrap.
    await openFunctionMenu(page);
    await page.getByRole('menuitemcheckbox', { name: /折り返し|Wrap/ }).click();
    assert.ok(await code.evaluate(pane => pane.classList.contains('wrap')));
    await checkLayout(code);
  }
  // REG-PSEUDO-CONTINUATION: on phones a wrapped argument used to jump
  // left of the statement, back to the column of the function header.
  if (width === 390) {
    const layout = await code.evaluate(pane => ['consume(', 'nested('].map(name => {
      const call = [...pane.querySelectorAll('.ui-pseudocode-line')].find(r => r.textContent.includes(name));
      const first = call.querySelector('.tok-fn').getBoundingClientRect();
      const rest = [...call.querySelectorAll('.tok-id')].flatMap(el => [...el.getClientRects()])
        .filter(r => r.top > first.top + first.height / 2);
      const gutter = getComputedStyle(call, '::before');
      return { first: first.x, continuation: Math.min(...rest.map(r => r.x)), wraps: rest.length > 0, numberIndent: gutter.textIndent };
    }));
    for (const line of layout) {
      assert.ok(line.wraps && line.continuation > line.first, JSON.stringify(line));
      assert.equal(line.numberIndent, '0px');
    }
    assert.ok(layout[1].first > layout[0].first && layout[1].first < width / 3, JSON.stringify(layout));
  }
  const toggle = code.locator('.ui-decl-fold');
  const rows = code.locator('.is-decl');
  const showLabel = lang === 'ja' ? '▸ ローカル変数宣言（40 行）を表示' : '▸ Show local declarations (40 lines)';
  const hideLabel = lang === 'ja' ? '▾ ローカル変数宣言（40 行）をたたむ' : '▾ Hide local declarations (40 lines)';
  async function checkFold(open) {
    assert.equal(await toggle.getAttribute('aria-expanded'), String(open));
    assert.ok(await code.getByRole('button', { name: open ? hideLabel : showLabel, exact: true }).isVisible());
    assert.equal(await rows.count(), 40);
    assert.ok(await toggle.evaluate(el => getComputedStyle(el, '::before').content.includes(el.getAttribute('aria-label'))));
    assert.equal(await rows.last().isVisible(), open);
  }
  await checkFold(false);
  assert.deepEqual(await page.evaluate(async () => {
    const { pseudocodeHasIdentifier } = await import('/js/ui/product-base.js');
    return ['savedBuffer', 'local_x0', 'local_x1', 'local_x2'].map(name => pseudocodeHasIdentifier(name));
  }), [true, false, true, true], 'rename and clash detection include names only present in hidden rows');
  await toggle.click();
  await checkFold(true);
  await toggle.press('Space');
  await checkFold(false);
  await toggle.press('Enter');
  await checkFold(true);
  await toggle.click();
  await checkFold(false);
  if (width >= 820) {
    const toolbar = page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first();
    await toolbar.getByRole('button', { name: /^(コピー|Copy)$/ }).click();
    assert.equal(await page.evaluate(() => window.copiedText), source);
    await toolbar.getByRole('button', { name: /^(検索|Find)$/ }).click();
    const input = page.locator('.ui-pseudocode-find-input');
    await input.fill('local_x39');
    const match = code.locator('.is-decl.ui-find-active');
    await match.waitFor();
    await checkFold(true);
    assert.ok(await match.evaluate(el => {
      const pane = el.closest('pre').getBoundingClientRect();
      const row = el.getBoundingClientRect();
      return row.top >= pane.top && row.bottom <= pane.bottom + 1;
    }), 'Find scrolls to the newly revealed declaration');
    await input.press('Escape');
    await toggle.click();
  }

  await openFunctionMenu(page);
  await page.getByRole('menuitemcheckbox', { name: /JS風に読む|JS-style view/ }).click();
  await checkFold(false);
  if (width >= 820) {
    // REG-READING-LABELS: even the longer English label must fit beside Practice.
    await page.setViewportSize({ width: 744, height });
    await page.waitForFunction(() => innerWidth === 744 && document.querySelector('.ui-workspace-head .ui-tab.active')?.textContent.endsWith('JS'));
    const tabs = page.locator('.ui-workspace-head [role="tablist"]');
    assert.ok(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'JS tabs fit at 744px');
    await page.evaluate(() => { window.copiedText = null; });
    await page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first()
      .getByRole('button', { name: /^(Cをコピー|Copy C)$/ }).click();
    assert.equal(await page.evaluate(() => window.copiedText), source);
    await page.setViewportSize({ width, height });
  }
  // REG-READER-ONE-HINT: the compact inspector already explains JS mode.
  if (width === 390) {
    const hint = page.locator('.ui-reading-hint');
    const note = page.locator('.nt-inspector.is-function .nt-ins-note');
    await note.waitFor();
    assert.equal(await note.innerText(), await hint.textContent());
    assert.equal(await hint.isVisible(), false);
  }
  // REG-READER-FRAME: the explicit copy action includes hidden locals,
  // and a second function remembers the mode until the user switches back.
  await openDisplay();
  await page.getByRole('menuitem', { name:/疑似JSをコピー|Copy pseudo-JS/ }).click();
  const copiedJs = await page.evaluate(() => window.copiedText);
  assert.match(copiedJs, /let savedBuffer: uint8\[2\];/);
  assert.match(copiedJs, /let local_x39: uint8\[41\];/);
  await toggle.click();
  await checkFold(true);
  await show(page, objcHeader, 9, 1);
  await openDisplay();
  assert.equal(await page.getByRole('menuitemcheckbox', { name: /JS風に読む|JS-style view/ }).getAttribute('aria-checked'), 'true');
  await toggleReading();
  assert.equal(await toggle.count(), 0);
  assert.equal(await rows.count(), 9);
  assert.ok(await rows.last().isVisible());
  await checkLayout(code);

  // REG-MULTI-BLOCK-DECL-FOLD: fold stmt-tagged declarations and a second
  // declaration block after a blank line into one toggle, keeping code visible.
  const multiSource = await page.evaluate(() => {
    const app = window.__app;
    const addr = app.symbols.functionList(app.codeRegion(), 50)[2].addr;
    const lines = [
      { kind: 'sig', text: 'uint64_t -[AppController application:didFinishLaunchingWithOptions:](uint64_t self, uint64_t _cmd, uint64_t a3, uint64_t a4)' },
      { kind: 'ctrl', text: '{' },
      { kind: 'comment', indent: 1, text: '/* unresolved input type */' },
      { kind: 'blank', indent: 0, text: '' },
      ...Array.from({ length: 18 }, (_, i) => ({ kind: 'decl', indent: 1, text: `uint64_t v${i * 4 + 1}, v${i * 4 + 2};` })),
      { kind: 'stmt', indent: 1, text: 'void* v86;' },
      { kind: 'stmt', indent: 1, text: 'bool v87;' },
      { kind: 'stmt', indent: 1, text: 'uint8_t __hex_stack_frame[64] = {0};' },
      { kind: 'blank', indent: 0, text: '' },
      ...Array.from({ length: 12 }, (_, i) => ({ kind: 'decl', indent: 1, text: `uint32_t v${100 + i};` })),
      { kind: 'blank', indent: 0, text: '' },
      { kind: 'stmt', indent: 1, text: 'uint64_t s = [a4 absoluteString];' },
      { kind: 'stmt', indent: 1, text: 'return s;' },
      { kind: 'ctrl', text: '}' },
    ];
    app.analysisQueries = Object.create(app.analysisQueries, {
      decompile: { value: async () => ({ value: { lines } }) },
    });
    window.__hexUi.router.navigate('/function/' + addr + '/pseudocode');
    return lines.map(l => (l.kind === 'blank' ? '' : '    '.repeat(l.indent ?? 0) + l.text)).join('\n');
  });
  await code.locator('.ui-pseudocode-line').filter({ hasText: 'didFinishLaunchingWithOptions:' }).waitFor();
  const multiLabel = lang === 'ja' ? '▸ ローカル変数宣言（34 行）を表示' : '▸ Show local declarations (34 lines)';
  const multiToggle = code.getByRole('button', { name: multiLabel, exact: true });
  assert.ok(await multiToggle.isVisible(), 'leading body comment must not disable folding');
  const bodyWarning = code.locator('.ui-pseudocode-line').filter({ hasText: '/* unresolved input type */' });
  assert.ok(await bodyWarning.isVisible());
  assert.ok(await bodyWarning.evaluate(row => {
    const toggle = row.closest('pre').querySelector('.ui-decl-fold');
    return !row.closest('.ui-local-decls') && !!(row.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING)
      && getComputedStyle(row).counterIncrement === 'hex-line 1' && toggle.style.counterIncrement === 'hex-line 34';
  }), 'warning remains ahead of the fold and the visible lines keep their numbering');
  assert.equal(await code.locator('.ui-pseudocode-line').filter({ hasText: 'void* v86;' }).isVisible(), false);
  assert.equal(await code.locator('.ui-pseudocode-line').filter({ hasText: 'uint32_t v111;' }).isVisible(), false);
  assert.equal(await code.locator('.ui-pseudocode-line').filter({ hasText: '[a4 absoluteString]' }).isVisible(), true);
  if (width >= 820) {
    const toolbar = page.locator('.ui-decompiler-provenance > .ui-code-toolbar').first();
    await toolbar.getByRole('button', { name: /^(コピー|Copy)$/ }).click();
    assert.equal(await page.evaluate(() => window.copiedText), multiSource);
    await toolbar.getByRole('button', { name: /^(検索|Find)$/ }).click();
    const input = page.locator('.ui-pseudocode-find-input');
    await input.fill('v111');
    const match = code.locator('.ui-pseudocode-line.ui-find-active').filter({ hasText: 'v111;' });
    await match.waitFor();
    assert.equal(await code.locator('.ui-decl-fold').getAttribute('aria-expanded'), 'true');
    assert.ok(await bodyWarning.isVisible(), 'finding a folded declaration preserves the warning');
  }

  // REG-C-WRAP-FIND (#10286): a search input cannot contain the visual
  // break before the colon. Search the complete source statement as well.
  if (width === 390) {
    await page.evaluate(() => {
      const app = window.__app;
      const addr = app.symbols.functionList(app.codeRegion(), 50)[3].addr;
      const lines = [
        { kind: 'sig', indent: 0, text: 'unsigned int multi_return(unsigned int a1, unsigned int a2)' },
        { kind: 'ctrl', indent: 0, text: '{' },
        { kind: 'stmt', indent: 1, text: 'return a1 > 50 ? 0xFFFFFFFE : (a1 & 1) == 0 ? a1 << 1 : a2 + 1;' },
        { kind: 'ctrl', indent: 0, text: '}' },
      ];
      app.analysisQueries = Object.create(app.analysisQueries, { decompile: { value: async () => ({ value: { lines } }) } });
      window.__hexUi.router.navigate('/function/' + addr + '/pseudocode');
    });
    await code.locator('.is-sig').filter({ hasText: 'multi_return' }).waitFor();
    assert.match(await code.textContent(), /0xFFFFFFFE\n +:/);
    await page.keyboard.press('Control+f');
    await page.locator('.ui-pseudocode-find-input').fill('0xFFFFFFFE :');
    assert.equal(await page.locator('.ui-pseudocode-find-count').textContent(), '1/1');
    assert.equal(await code.locator('.ui-find-active').count(), 1);
  }
  await page.close();
  console.log('PASS', width, height, lang, theme);
}

try {
  await exercise(1440, 900, 'en', 'light');
  await exercise(820, 1180, 'ja', 'dark');
  await exercise(390, 844, 'ja', 'light');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}
