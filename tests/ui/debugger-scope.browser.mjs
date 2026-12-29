import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// Clang 18 AArch64 -O2 -ffreestanding, ld.lld -e debug_first. The two
// independent C functions are unsigned debug_first(unsigned a){return a+2u;}
// and unsigned debug_selected(unsigned a){return a+7u;}, marked noinline.
// This tiny own ELF is data for the app; the browser interpreter never leaves
// the selected function, and no live debugger or third-party input is used.
const fixture = [
  'f0VMRgIBAQAAAAAAAAAAAAIAtwABAAAAIAEhAAAAAABAAAAAAAAAAGgCAAAAAAAAAAAAAEAAOAAEAEAABgAEAAYAAAAEAAAAQAAAAAAAAABA',
  'ACAAAAAAAEAAIAAAAAAA4AAAAAAAAADgAAAAAAAAAAgAAAAAAAAAAQAAAAQAAAAAAAAAAAAAAAAAIAAAAAAAAAAgAAAAAAAgAQAAAAAAACAB',
  'AAAAAAAAAAABAAAAAAABAAAABQAAACABAAAAAAAAIAEhAAAAAAAgASEAAAAAABAAAAAAAAAAEAAAAAAAAAAAAAEAAAAAAFHldGQGAAAAAAAA',
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAEcADX9YAHAARwANf1gBVYnVudHUgY2xhbmcgdmVyc2lv',
  'biAxOC4xLjMgKDF1YnVudHUxKQBMaW5rZXI6IFVidW50dSBMTEQgMTguMS4zAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAE',
  'APH/AAAAAAAAAAAAAAAAAAAAABEAAAAAAAEAIAEhAAAAAAAAAAAAAAAAABYAAAAAAAIAAAAAAAAAAAAAAAAAAAAAABsAAAASAAEAIAEhAAAA',
  'AAAIAAAAAAAAACcAAAASAAEAKAEhAAAAAAAIAAAAAAAAAAAudGV4dAAuY29tbWVudAAuc3ltdGFiAC5zaHN0cnRhYgAuc3RydGFiAABkZWJ1',
  'Zy1maXh0dXJlLmMAJHguMAAkZC4xAGRlYnVnX2ZpcnN0AGRlYnVnX3NlbGVjdGVkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAQAAAAYAAAAAAAAAIAEhAAAAAAAgAQAAAAAAABAAAAAAAAAAAAAAAAAAAAAE',
  'AAAAAAAAAAAAAAAAAAAABwAAAAEAAAAwAAAAAAAAAAAAAAAAAAAAMAEAAAAAAABCAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAABAAAAAAAAABAA',
  'AAACAAAAAAAAAAAAAAAAAAAAAAAAAHgBAAAAAAAAkAAAAAAAAAAFAAAABAAAAAgAAAAAAAAAGAAAAAAAAAAYAAAAAwAAAAAAAAAAAAAAAAAA',
  'AAAAAAAIAgAAAAAAACoAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAIgAAAAMAAAAAAAAAAAAAAAAAAAAAAAAAMgIAAAAAAAA2AAAA',
  'AAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAA==',
].join('');
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  const file = path.resolve(ROOT, '.' + pathname, ...(pathname === '/' ? ['index.html'] : []));
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type':mime[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ args:['--no-sandbox'] });
  const context = await browser.newContext({ viewport:{ width:390, height:844 }, locale:'ja-JP', hasTouch:true });
  const url = 'http://127.0.0.1:' + server.address().port;
  await context.route('**/*', route => route.request().url().startsWith(url + '/') ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(18_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url + '/');
  await page.waitForFunction(() => !!window.__hexUi && !!window.__app);
  const done = page.locator('#overlays .sheet:not(.parked) .sheet-done');
  await done.last().click({ timeout:2500 }).catch(() => {});
  await page.evaluate(async b64 => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const app = window.__app;
    await app.openFile(new File([bytes], 'debugger-ui-toy.elf'));
    await app.symbolsReady;
    await app.ensureFunctions(app.codeRegion());
  }, fixture);
  const addresses = await page.evaluate(() => {
    const a = window.__app;
    return Object.fromEntries(a.symbols.functionList(a.codeRegion(), 20).map(s => [s.name, String(s.addr)]));
  });
  assert.ok(addresses.debug_first && addresses.debug_selected && addresses.debug_first !== addresses.debug_selected, JSON.stringify(addresses));

  await page.evaluate(async a => {
    const app = window.__app;
    window.__hexUi.router.navigate('/function/' + a.debug_selected + '/overview');
    assertSelection(app.viewer, BigInt(a.debug_first));
    const { showTools } = await import('/js/tools.js');
    showTools(app);
    function assertSelection(viewer, addr) {
      const r = viewer.rowOfAddress(addr);
      if (r == null) throw Error('Missing hidden listing row for first function');
      viewer.select(r, false);
      if (viewer.rowAddress(viewer.selectedRow) !== addr) throw Error('Hidden listing row did not select the first function');
    }
  }, addresses);
  const tools = page.locator('.nt-tools');
  assert.equal(await tools.locator('.nt-tools-name').textContent(), 'debug_selected');
  await tools.getByRole('button', { name:/デバッガ（ステップ実行）/ }).click();
  const debuggerSheet = page.locator('.sheet-debugger');
  await debuggerSheet.waitFor();
  const valueOf = name => debuggerSheet.locator('.reg').filter({
    has:page.locator('.reg-name').filter({ hasText:new RegExp('^' + name + '$') }),
  }).locator('.reg-val').textContent();
  assert.equal(BigInt(await valueOf('pc')), BigInt(addresses.debug_selected));
  assert.equal(BigInt(await valueOf('x28')), 0n);
  const step = debuggerSheet.getByRole('button', { name:'1 命令進む', exact:true });
  const step10 = debuggerSheet.getByRole('button', { name:'10 命令進む', exact:true });
  const run = debuggerSheet.getByRole('button', { name:'最後まで実行', exact:true });
  await step.click();
  await debuggerSheet.getByText(/実行: .*add/).waitFor();
  assert.equal(BigInt(await valueOf('x0')), 7n);
  assert.equal(BigInt(await valueOf('pc')), BigInt(addresses.debug_selected) + 4n);
  await step.click();
  await debuggerSheet.getByText(/関数が正常に終了/).waitFor();
  assert.equal(await step.isDisabled(), true);
  assert.equal(await step10.isDisabled(), true);
  assert.equal(await run.isDisabled(), true);
  assert.equal(BigInt(await valueOf('x0')), 7n);

  const breakpoint = debuggerSheet.getByPlaceholder('0x… 止めたい場所');
  await breakpoint.fill('0xDEAD0000');
  await debuggerSheet.getByRole('button', { name:'置く', exact:true }).click();
  await debuggerSheet.getByText(/実行可能なコードなし/).waitFor();
  const inspect = debuggerSheet.getByPlaceholder('0x… または x0');
  await inspect.fill('0xDEAD0000');
  await debuggerSheet.getByRole('button', { name:'見る', exact:true }).click();
  await debuggerSheet.getByText(/64 バイトを表示できません/).waitFor();
  await debuggerSheet.getByText(/関数が正常に終了/).waitFor();
  assert.equal(await step.isDisabled(), true, 'a failed Inspect must not reset the completed trial');

  await debuggerSheet.getByRole('button', { name:'はじめから', exact:true }).click();
  assert.equal(await step.isEnabled(), true);
  assert.equal(await step10.isEnabled(), true);
  assert.equal(await run.isEnabled(), true);
  assert.equal(BigInt(await valueOf('pc')), BigInt(addresses.debug_selected));
  // A valid breakpoint pauses rather than completing the trial.
  await breakpoint.fill('0x' + (BigInt(addresses.debug_selected) + 4n).toString(16));
  await debuggerSheet.getByRole('button', { name:'置く', exact:true }).click();
  await run.click();
  await debuggerSheet.getByText(/ブレークポイントで止まりました/).waitFor();
  assert.equal(await step.isEnabled(), true);
  assert.equal(BigInt(await valueOf('pc')), BigInt(addresses.debug_selected) + 4n);
  await debuggerSheet.locator('.sheet-done').click();

  await page.evaluate(async () => {
    const { showDebugger } = await import('/js/tools-base.js');
    showDebugger(window.__app, 0xDEAD0000n);
  });
  await debuggerSheet.getByText(/開始位置 .*実行可能なコードが見つかりません/).waitFor();
  assert.equal(await step.isDisabled(), true);
  await debuggerSheet.locator('.sheet-done').click();

  // REG-DEBUGGER-ROUTE-WITHOUT-TARGET: Advanced is a file-level screen.
  // It must offer an explicit selection, not launch the stale hidden listing.
  await page.evaluate(() => window.__hexUi.router.navigate('/advanced'));
  await page.getByRole('button', { name:/解析ツール.*パッチ/ }).click();
  await page.locator('.nt-tools').getByRole('button', { name:/デバッガ（ステップ実行）/ }).click();
  assert.equal(await page.locator('.sheet-debugger').count(), 0);
  assert.equal(await page.evaluate(() => window.__hexUi.router.current.fullPath), '/explorer/functions');

  await page.evaluate(async () => {
    const { SymbolIndex, SYM_STUB } = await import('/js/symbols.js');
    const { showLinkage } = await import('/js/tools-base.js');
    const app = window.__app;
    const n = 4_002;
    app.symbols = new SymbolIndex({
      funcs:new BigUint64Array(), addrs:BigUint64Array.from({ length:n }, (_, i) => 0x1000n + 4n * BigInt(i)),
      kinds:new Uint8Array(n).fill(SYM_STUB), flags:new Uint8Array(n), names:Array.from({ length:n }, (_, i) => 'ordinary_api_' + i),
    });
    await showLinkage(app);
  });
  const linkage = page.locator('#overlays .sheet:not(.parked)').last();
  const cap = linkage.getByText(/索引の上限で一部が省略されている可能性/);
  await cap.waitFor();
  assert.match(await cap.textContent(), /4,?000/);
  await linkage.locator('.sheet-done').click();
  await page.evaluate(() => window.__hexUi.router.navigate('/explorer/external'));
  await page.locator('.ui-import-limit').waitFor();
  assert.deepEqual(errors, []);
  console.log('REG-DEBUGGER-VISIBLE-TARGET, REG-DEBUGGER-UI-STATE, REG-IMPORT-LIMIT-LABEL passed');
} finally {
  await browser?.close();
  server.close();
}
