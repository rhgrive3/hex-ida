// UI responsiveness on a real binary in headless Chromium.
// Usage: node m-ui.mjs <bin> <out.json> [shotDir]
import fs from 'node:fs';
import path from 'node:path';
import { run, openApp, closeSheets } from '../../tests/ai-ui-support.mjs';
const [bin, outPath, shotDir] = process.argv.slice(2).map((x) => x && path.resolve(x));
const r = { binary: bin, bytes: fs.statSync(bin).size, steps: {} };
const T = async (name, fn) => { const t = performance.now(); try { const v = await fn(); r.steps[name] = { ms: Math.round(performance.now() - t), ok: true, ...(v && typeof v === 'object' ? v : {}) }; return v; } catch (e) { r.steps[name] = { ms: Math.round(performance.now() - t), ok: false, error: String(e?.message || e).slice(0, 300) }; return null; } };
await run(async ({ browser }) => {
  const { context, page, errors } = await openApp(browser, { width: 1440, height: 900 });
  await T('openToFunctionList', async () => {
    await page.setInputFiles('#file-input', bin);
    await page.waitForFunction(() => !!window.__app.store.get('fileInfo'), null, { timeout: 600000 });
    await page.evaluate(async () => { const a = window.__app; if (a.symbolsReady) { try { await a.symbolsReady; } catch {} } await a.ensureFunctions(a.codeRegion()); });
    await closeSheets(page);
    return await page.evaluate(() => { const a = window.__app; const d = a.codeRegion(); return { defaultRegion: d?.name, defaultRegionFunctions: a.symbols.functionList(d).length, allFunctions: a.symbols.functionList(null).length }; });
  });
  const fns = await page.evaluate(() => { const l = window.__app.symbols.functionList(null); const step = Math.max(1, Math.floor(l.length / 20)); return l.filter((_, i) => i % step === 0).slice(0, 20).map((f) => ({ addr: f.addr.toString(), name: f.name })); });
  const lat = []; let fail = 0;
  for (const f of fns) {
    const t = performance.now();
    try {
      await page.evaluate((a) => window.__hexUi.router.navigate(`/function/${a}/pseudocode`), f.addr);
      await page.waitForFunction(() => document.querySelectorAll('[data-screen="function"] .ui-pseudocode-line').length > 0, null, { timeout: 60000 });
      lat.push(performance.now() - t);
    } catch { fail++; lat.push(60000); }
  }
  lat.sort((a, b) => a - b);
  r.steps.jumpToPseudocode = { n: fns.length, failures: fail, p50Ms: Math.round(lat[Math.floor(lat.length / 2)] || 0), p95Ms: Math.round(lat[Math.floor(lat.length * 0.95)] || lat.at(-1) || 0), maxMs: Math.round(lat.at(-1) || 0) };
  if (shotDir) { fs.mkdirSync(shotDir, { recursive: true }); await page.screenshot({ path: path.join(shotDir, 'pseudocode.png') }); }
  await T('revisitPseudocode', async () => {
    const a = fns[Math.floor(fns.length / 2)].addr;
    await page.evaluate(() => window.__hexUi.router.navigate('/code'));
    await page.evaluate((x) => window.__hexUi.router.navigate(`/function/${x}/pseudocode`), a);
    await page.waitForFunction(() => document.querySelectorAll('[data-screen="function"] .ui-pseudocode-line').length > 0, null, { timeout: 60000 });
  });
  await T('callsTab', async () => {
    const a = fns[Math.floor(fns.length / 2)].addr;
    await page.evaluate((x) => window.__hexUi.router.navigate(`/function/${x}/calls`), a);
    await page.waitForFunction(() => { const s = document.querySelector('[data-screen="function"] [role="tabpanel"]'); return s && s.innerText.trim().length > 20 && !s.querySelector('.ui-loading-state'); }, null, { timeout: 60000 });
    if (shotDir) await page.screenshot({ path: path.join(shotDir, 'calls.png') });
  });
  await T('searchByName', async () => {
    const named = fns.find((f) => f.name && !/^sub_/.test(f.name));
    const query = named ? named.name : ('0x' + BigInt(fns[0].addr).toString(16));
    const needle = named ? query : BigInt(fns[0].addr).toString(16);
    await page.evaluate(() => window.__hexUi.router.navigate('/explorer/functions'));
    await page.waitForSelector('.ui-search-field', { timeout: 30000 });
    await page.fill('.ui-search-field', query);
    await page.waitForFunction((n) => [...document.querySelectorAll('.ui-virtual-row')].some((e) => e.textContent.toLowerCase().includes(n.toLowerCase())), needle, { timeout: 30000 });
    return { query };
  });
  await T('renamePropagatesToCaller', async () => {
    // find a caller->callee pair, rename callee, check caller pseudo-C shows the new name
    const pair = await page.evaluate(async (list) => {
      const q = window.__app.analysisQueries; const s = await q.snapshot();
      for (const f of list) { const c = await q.callees(s, BigInt(f.addr), { offset: 0, limit: 20 }); const e = (c.value || [])[0]; if (e) return { caller: f.addr, callee: BigInt(e.addr).toString() }; }
      return null;
    }, fns);
    if (!pair) throw new Error('no-call-pair');
    await page.evaluate(({ callee }) => { const a = window.__app; const addr = BigInt(callee); a.notes.setName(addr, 'renamed_by_probe'); a.symbols.rename(addr, 'renamed_by_probe'); document.dispatchEvent(new CustomEvent('hex:symbol-renamed', { detail: { addr } })); a.viewer.setSymbols(a.symbols); }, pair);
    await page.evaluate((x) => window.__hexUi.router.navigate('/code'), null);
    await page.evaluate((x) => window.__hexUi.router.navigate(`/function/${x}/pseudocode`), pair.caller);
    await page.waitForFunction(() => document.querySelectorAll('[data-screen="function"] .ui-pseudocode-line').length > 0, null, { timeout: 60000 });
    const shown = await page.evaluate(() => document.querySelector('[data-screen="function"]')?.innerText.includes('renamed_by_probe'));
    if (!shown) throw new Error('rename-not-visible-in-caller-pseudocode');
    return pair;
  });
  r.pageErrors = errors.slice(0, 20); r.pageErrorCount = errors.length;
  await context.close();
  return 0;
});
fs.writeFileSync(outPath, JSON.stringify(r, null, 1));
console.log(JSON.stringify(r));
