/*
 * REG-3D-LEADS, in a real browser with the real engine and the sample file:
 * both ways in, the "not checked" state, one scan, and the way to the code.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json', '.wasm':'application/wasm' };
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 3).join(' ')}`); }
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type':MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ args:['--no-sandbox'] });

async function open(width, height) {
  const context = await browser.newContext({ viewport:{ width, height }, locale:'ja-JP', hasTouch:width < 900 });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  const done = page.locator('#overlays .sheet:not(.parked) .sheet-done');
  await done.last().click({ timeout:2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  // The sample is not analysed by itself, so it starts as a file nobody checked.
  assert.equal(await page.evaluate(() => window.__app.autoReport ?? null), null);
  return { page, close:() => context.close() };
}
const go = (page, route) => page.evaluate(r => window.__hexUi.router.navigate(r), route);
const host = page => page.locator('#overlays .sheet:not(.parked) .graphics-leads');

for (const [width, height] of [[1440, 900], [320, 720]]) {
  const { page, close } = await open(width, height);
  await check(`${width}: not checked is said, and one run answers for all five groups`, async () => {
    await go(page, '/investigate');
    await page.locator('.ui-investigate-3d').click();
    await host(page).getByText('まだ調べていません。').waitFor();
    assert.equal(await host(page).locator('.disc').count(), 0, 'no counts before a run');
    await host(page).getByRole('button', { name:'調べる' }).click();
    await host(page).locator('.disc').first().waitFor();
    assert.equal(await host(page).locator('.disc').count(), 5);
    // The sample has no 3D names. The screen must not turn that into "no 3D".
    assert.match(await host(page).innerText(), /見つかりませんでした。3D の処理がないという意味ではありません。/);
    await page.keyboard.press('Escape');
  });
  await check(`${width}: the second way in shows the finished run without a new scan`, async () => {
    await go(page, '/advanced');
    await page.getByRole('button', { name:/3D 関連の候補/ }).click();
    await host(page).locator('.disc').first().waitFor();
    assert.equal(await host(page).getByRole('button', { name:'調べる' }).count(), 0);
    await page.keyboard.press('Escape');
  });
  await check(`${width}: a finding shows its evidence and opens the calling code`, async () => {
    const site = await page.evaluate(async () => {
      const app = window.__app, { classifyGraphics, GRAPHICS_GROUPS } = await import('/js/analysis/auto-graphics-report.js');
      const target = app.symbols.functionList(app.codeRegion(), 50)[1].addr, at = target + 4n;
      const strings = [{ text:'glDepthFunc', addr:0x6000n, byteLength:11 }, { text:'Averyverylongnamespacename::Anotherverylongclassname::GetBoneMatrix', addr:0x7000n, byteLength:67 }];
      const groups = await classifyGraphics({ strings, program:{ functionsReferencing:addr => addr === 0x6000n ? [{ addr:target, site:at }] : [] } });
      app.autoReport = { report:{ ...groups, confirmed:[], deep:[], completeness:{ complete:false, lanes:[{ lane:'strings' }] } } };
      window.__groups = GRAPHICS_GROUPS.length;
      return at.toString();
    });
    await go(page, '/investigate');
    await page.locator('.ui-investigate-3d').click();
    await host(page).locator('.graphics-lead').first().waitFor();
    const text = await host(page).innerText();
    assert.match(text, /調べた範囲は一部です。/);
    assert.match(text, /深度の設定（1 件）/);
    assert.match(text, /glDepthFunc\n深度の比べ方 · OpenGL\n文字列 0x0*6000\n参照元 1 件/);
    await host(page).locator('.disc-sum').nth(1).click();
    const box = await host(page).evaluate(node => { const body = node.closest('.sheet-body');
      return { side:body.scrollWidth - body.clientWidth, low:[...node.querySelectorAll('.disc-sum, .tappable')].map(e => e.getBoundingClientRect().height) }; });
    assert.ok(box.side <= 0, 'no sideways scrolling with a long name');
    if (width < 600) assert.ok(box.low.every(value => value >= 44), `touch rows: ${box.low}`);
    await host(page).locator('.graphics-lead .tappable').first().click();
    await page.waitForFunction(at => location.hash.includes(`/code/${at}`), site);
    assert.equal(await host(page).count(), 0);
  });
  await check(`${width}: functions, shader source and unread strings are apart (REG-3D-ONE-API, REG-3D-SHADER-TEXT)`, async () => {
    await page.evaluate(async () => {
      const app = window.__app, { classifyGraphics } = await import('/js/analysis/auto-graphics-report.js');
      const target = app.symbols.functionList(app.codeRegion(), 50)[1].addr, use = [{ addr:target, site:target + 4n }];
      const shader = '\\nattribute vec4 a_position;\\nvarying lowp vec4 v_fragmentColor;\\nvoid main()\\n{\\n    gl_Position = CC_MVPMatrix * a_position;\\n    v_fragmentColor = a_color;\\n}';
      const list = (rows, complete = true) => Object.assign(rows, { complete });
      const groups = await classifyGraphics({
        symbols:{ addrs:new BigUint64Array([0x1000n, 0x9000n]), names:['_setViewMatrix', '_setViewMatrix'], kinds:new Uint8Array([1, 2]), isFunctionStart:addr => addr === 0x1000n },
        strings:[{ text:'viewMatrix', addr:0x5000n, byteLength:10 }, { text:shader, addr:0x6000n, byteLength:shader.length }],
        program:{ callersOf:addr => list(addr === 0x1000n ? use : []), functionsReferencing:addr => list(addr === 0x6000n ? use : []) } });
      app.autoReport = { report:{ ...groups, confirmed:[], deep:[], completeness:{ complete:true } } };
    });
    await go(page, '/investigate');
    await page.locator('.ui-investigate-3d').click();
    await host(page).locator('.graphics-lead').first().waitFor();
    assert.deepEqual(await host(page).locator('.graphics-section').allInnerTexts(), ['関数と API（1）', 'シェーダーのソース（1）']);
    const text = await host(page).innerText();
    assert.match(text, /_setViewMatrix\n[^\n]+\n外部 API のシンボル名 0x0*1000\n呼び出し元 1 件（すべて）\n同じ名前の場所 0x0*9000/);
    assert.match(text, /gl_Position = CC_MVPMatrix \* a_position;/);
    assert.doesNotMatch(text, /attribute vec4/);
    await host(page).getByRole('button', { name:'ソースの全文を表示' }).click();
    assert.match(await host(page).locator('.graphics-source').innerText(), /^attribute vec4 a_position;\nvarying lowp/);
    await host(page).getByRole('button', { name:'コードから直接の参照がない文字列も表示（1 件）' }).click();
    assert.equal(await host(page).locator('.graphics-lead').count(), 3);
    const side = await host(page).evaluate(node => { const body = node.closest('.sheet-body'); return body.scrollWidth - body.clientWidth; });
    assert.ok(side <= 0, 'no sideways scrolling');
    await page.keyboard.press('Escape');
  });
  await close();
}
await browser.close();
server.close();
if (failures) { console.error(`${failures} graphics leads check(s) failed`); process.exit(1); }
