/*
 * REG-RELOAD-SCREEN and REG-RELOAD-REPORT in the real app.
 *
 * Input: open a file, let the automatic analysis finish, go to a screen, reload
 * at once. Before: opening the file always moved to /code, and the explorer
 * search never came back because the last saved route was older; the automatic
 * report was computed from the start. Expected: the same screen, the same
 * report, and another file or app version gets neither.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { buildSampleBinary } from '../../js/sample.js';

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const message = 'Playwright is not installed; the reload browser regression was not executed.';
  if (process.env.CI) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
  process.exit(0);
}

const ROOT = process.cwd();
const MIME = {
  '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8',
  '.wasm':'application/wasm', '.json':'application/json; charset=utf-8',
};
const server = http.createServer((request, response) => {
  const relative = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(ROOT, relative);
  if (!file.startsWith(`${ROOT}${path.sep}`) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404); response.end('not found'); return;
  }
  response.writeHead(200, { 'content-type':MIME[path.extname(file)] || 'application/octet-stream', 'cache-control':'no-store' });
  fs.createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const browser = await chromium.launch({ headless:true, args:['--no-sandbox'] });
try {
  const context = await browser.newContext({ viewport:{ width:1024, height:768 }, locale:'ja-JP' });
  const page = await context.newPage();
  // PR #10313: both app.js and ux.js start on a cold load. Only a
  // cached file should request the prompt, even through the UX entry.
  const prompts = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/js/ui/cached-file-prompt.js') prompts.push(request.url());
  });
  await page.addInitScript(() => {
    if (localStorage.getItem('test-commit')) window.__HEX_DEPLOYMENT_COMMIT__ = localStorage.getItem('test-commit');
    window.__paths = [location.hash];
    window.__overviews = 0;
    addEventListener('hashchange', () => window.__paths.push(location.hash));
    const push = history.pushState;
    const replace = history.replaceState;
    history.pushState = function (...args) { const r = push.apply(this, args); window.__paths.push(location.hash); return r; };
    history.replaceState = function (...args) { const r = replace.apply(this, args); window.__paths.push(location.hash); return r; };
  });
  const bytes = Buffer.from(buildSampleBinary());
  const sameName = 'reload.bin';
  const settled = () => page.waitForFunction(() => {
    const staged = window.__app?.getAutoAnalysisState?.()?.staged;
    return ['done', 'error'].includes(staged?.status) && !staged.overviewRunning && window.__app.autoReport?.report?.wasmAnalysis;
  }, null, { timeout:60000 });
  const go = (route) => page.evaluate((r) => { window.__hexUi.router.navigate(r); }, route);
  const visited = () => page.evaluate(() => [...new Set(window.__paths)]);
  const onScreen = (id) => page.waitForSelector(`.ui-route-host:not([hidden]) > .ui-screen[data-screen="${id}"]`, { timeout:30000 });

  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil:'domcontentloaded' });
  await page.waitForFunction(() => !!window.__hexUi);
  await page.setInputFiles('#file-input', { name:sameName, mimeType:'application/octet-stream', buffer:bytes });
  await settled();
  // The report is written after it is shown.
  const stored = () => page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('hex-analysis-resume-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const keys = open.result.transaction('kv').objectStore('kv').getAllKeys();
      keys.onsuccess = () => { open.result.close(); resolve(keys.result.some((key) => String(key).startsWith('overview:'))); };
    };
  }));
  for (let i = 0; i < 100 && !await stored(); i++) await page.waitForTimeout(50);
  const report = await page.evaluate(() => window.__app.autoReport.snapshotId);

  assert.equal(prompts.length, 0, 'no restore prompt module on a cold start');
  // Reload before any delayed save can run.
  await go('/explorer/strings?q=score');
  await page.reload({ waitUntil:'domcontentloaded' });
  const offer = page.locator('.ui-cache-resume');
  await offer.waitFor();
  assert.equal(prompts.length, 1, 'fetch the prompt for the saved file');
  assert.match(await offer.innerText(), /reload\.bin[\s\S]*キャッシュ/);
  assert.ok(await page.evaluate(() => !window.__app.store.get('fileInfo')));
  await offer.getByRole('button', {name:'今すぐ再開'}).click();
  await settled();
  assert.deepEqual(await visited(), ['#/explorer/strings?q=score'], 'the reload must not pass through another screen');
  await onScreen('explorer');
  assert.equal(await page.locator('.ui-screen input[type="search"]').first().inputValue(), 'score');
  const restored = await page.evaluate(() => ({
    origin:window.__app.autoReport.report.originSnapshotId, fromStorage:window.__app.autoReport.fromStorage,
    structure:!!window.__app.autoReport.report.wasmAnalysis,
    stages:Object.values(window.__app.getAutoAnalysisState().staged.stages).map((stage) => stage.restoredFromCache),
  }));
  assert.deepEqual(restored, { origin:report, fromStorage:true, structure:true, stages:[true, true, true, true] });

  // The browser lost the file: the reader picks it again and is back.
  await go('/results');
  await onScreen('results');
  const forget = () => page.evaluate(() => new Promise((resolve) => {
    const open = indexedDB.open('hex-analysis-resume-v1');
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete('last-file'); tx.objectStore('kv').delete('last-file-meta');
      tx.oncomplete = () => { open.result.close(); resolve(); };
    };
  }));
  await forget();
  await page.reload({ waitUntil:'domcontentloaded' });
  await page.waitForSelector('.ui-resume-note:not([hidden])');
  assert.match(await page.locator('.ui-resume-note').innerText(), /reload\.bin/);
  await page.setInputFiles('#file-input', { name:sameName, mimeType:'application/octet-stream', buffer:bytes });
  await page.waitForFunction(() => window.__app.autoReport?.fromStorage === true, null, { timeout:30000 });
  await onScreen('results');
  assert.deepEqual(await visited(), ['#/results']);
  assert.equal(await page.locator('.ui-resume-note:not([hidden])').count(), 0);
  await settled();

  // Same name and size, other bytes: nothing of the old file may come back.
  await forget();
  await page.reload({ waitUntil:'domcontentloaded' });
  await page.waitForSelector('.ui-resume-note:not([hidden])');
  const other = Buffer.from(bytes);
  other[other.length - 1] ^= 1;
  await page.setInputFiles('#file-input', { name:sameName, mimeType:'application/octet-stream', buffer:other });
  await page.waitForFunction(() => location.hash === '#/code' && window.__app.program, null, { timeout:30000 });
  assert.notEqual(await page.evaluate(() => window.__app.autoReport?.fromStorage), true);
  await settled();

  // Another app version keeps the screen (it is the same file) and runs again.
  await go('/results');
  await page.evaluate(() => localStorage.setItem('test-commit', 'f'.repeat(40)));
  await page.reload({ waitUntil:'domcontentloaded' });
  await onScreen('results');
  await settled();
  const updated = await page.evaluate(() => ({
    fromStorage:window.__app.autoReport.fromStorage === true,
    stages:Object.values(window.__app.getAutoAnalysisState().staged.stages).some((stage) => stage.restoredFromCache),
    hash:location.hash,
  }));
  assert.deepEqual(updated, { fromStorage:false, stages:false, hash:'#/results' });
  // REG-RESUME-CHOICE: declining must not look like a missing file.
  await page.reload({waitUntil:'domcontentloaded'});
  await offer.getByRole('button', {name:'開かない'}).click();
  assert.equal(await page.evaluate(() => window.__app.startupRestoreReady), false);
  assert.equal(await page.evaluate(() => !!window.__app.store.get('fileInfo')), false);
  assert.equal(await page.locator('.ui-resume-note:not([hidden]), .ui-cache-resume').count(), 0);
  // REG-RESUME-HISTORY-SKIP (#10314): the inherited Results route
  // is unverified. Only a navigation after the offer started should win.
  assert.equal(await page.evaluate(() => location.hash), '#/code');
  for (const action of ['back', 'forward', 'hash']) {
    await page.setInputFiles('#file-input', { name:sameName, mimeType:'application/octet-stream', buffer:bytes });
    await settled();
    await go('/settings');
    await onScreen('settings');
    await go('/results');
    await onScreen('results');
    if (action === 'forward') {
      await page.evaluate(() => history.back());
      await onScreen('settings');
    }
    await page.reload({ waitUntil:'domcontentloaded' });
    const decline = offer.getByRole('button', {name:'開かない'});
    await page.waitForSelector('.ui-screen-restoring');
    await decline.focus();
    await page.evaluate(direction => {
      if (direction === 'hash') location.hash = '#/settings';
      else if (direction === 'back') history.back();
      else history.forward();
    }, action);
    const chosen = action === 'forward' ? 'results' : 'settings';
    await onScreen(chosen);
    const oldScope = await page.evaluate(() => history.state.hexFileScope);
    await decline.click();
    assert.equal(await page.evaluate(() => window.__app.startupRestoreReady), false);
    const route = await page.evaluate(() => ({
      hash:location.hash, depth:history.state.depth, view:history.state.viewState,
      scope:history.state.hexFileScope, file:!!window.__app.store.get('fileInfo'),
    }));
    assert.equal(route.hash, '#/' + chosen, action);
    assert.equal(route.depth, 0, action);
    assert.equal(route.view, null, action);
    assert.notEqual(route.scope, oldScope, action);
    assert.equal(route.file, false, action);
    await onScreen(chosen);
  }
  // REG-RESUME-ROUTE-LOCALE (#10313): Skip discards the old file
  // history, not a newer explicitly chosen screen. Updating labels must
  // preserve the paused choice and existing controls.
  await page.setInputFiles('#file-input', { name:sameName, mimeType:'application/octet-stream', buffer:bytes });
  await settled();
  await go('/results');
  await page.reload({waitUntil:'domcontentloaded'});
  const skip = offer.getByRole('button', {name:'開かない'});
  await skip.focus();
  await go('/settings');
  await onScreen('settings');
  await skip.evaluate(node => { window.__resumeSkip = node; });
  await page.evaluate(() => window.__app.setLanguage('en'));
  assert.equal(await offer.getAttribute('aria-label'), 'Resume last file');
  assert.equal(await offer.getByRole('button', {name:'Resume now'}).count(), 1);
  assert.equal(await offer.getByRole('button', {name:'Skip'}).evaluate(node => window.__resumeSkip === node), true);
  assert.match(await offer.innerText(), /Resume using cached data\?/);
  await offer.getByRole('button', {name:'Skip'}).click();
  assert.equal(await page.evaluate(() => window.__app.startupRestoreReady), false);
  assert.equal(await page.evaluate(() => location.hash), '#/settings');
  assert.equal(await page.evaluate(() => !!window.__app.store.get('fileInfo')), false);

  // REG-RESUME-ROOT (#10313): actual component, synthetic legacy host with
  // the same full-screen stacking and scoped CSS boundary as entry.js.
  const legacy = await context.newPage();
  await legacy.goto('http://127.0.0.1:' + server.address().port + '/js/state.js');
  await legacy.clock.install();
  await legacy.evaluate(async () => {
    document.body.replaceChildren();
    const host = document.createElement('div');
    host.id = 'hex-userscript-host';
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;background:white;visibility:hidden';
    host.setAttribute('aria-hidden', 'true');
    document.documentElement.append(host);
    (await import('/js/ui-root.js')).setUiRoot(host);
    const style = document.createElement('style');
    const css = await (await fetch('/css/screens/shell.css')).text();
    style.textContent = '@scope (#hex-userscript-host){' + css + '}';
    document.head.append(style);
    const controller = new AbortController();
    window.choice = (await import('/js/ui/cached-file-prompt.js')).offerCachedFile({
      _lifecycleController:controller, store:{get(){}, subscribe(){return () => {};}},
    }, 'sample.bin', (ja,en) => en);
  });
  const legacyOffer = legacy.locator('#hex-userscript-host .ui-cache-resume');
  assert.equal(await legacyOffer.count(), 1, 'the banner belongs to the private UI host');
  assert.equal(await legacyOffer.evaluate(node => getComputedStyle(node).position), 'fixed');
  await legacy.clock.fastForward(6500);
  assert.equal(await legacyOffer.count(), 1, 'hidden legacy host cannot consume the grace period');
  await legacy.evaluate(() => {
    const host = document.getElementById('hex-userscript-host');
    host.style.visibility = 'visible';
    host.removeAttribute('aria-hidden');
  });
  await legacyOffer.getByRole('button', {name:'Skip'}).click();
  assert.equal(await legacy.evaluate(() => window.choice), false);
  await legacy.close();
  console.log('reload-resume.browser: ok');
} finally {
  await browser.close();
  server.close();
}
