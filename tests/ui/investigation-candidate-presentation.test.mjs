import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { stat, readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');

test('candidate sheet separates field evidence from navigable function candidates', async (t) => {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta charset="utf-8"><div id="overlays"></div>');
      return;
    }
    const path = resolve(root, '.' + pathname);
    try {
      assert.ok(path.startsWith(root + sep));
      assert.ok((await stat(path)).isFile());
      const contents = await readFile(path);
      res.writeHead(200, { 'content-type': pathname.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' });
      res.end(contents);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const resumeCases = await page.evaluate(async () => {
    const { appendCompleteness } = await import('/js/ui/panels/investigation.js');
    const host = document.createElement('div');
    let invoked = 0;
    const check = (complete, reasons) => {
      host.replaceChildren();
      appendCompleteness(host, {completeness:{complete:false,reasons}, context:{strings:{complete}}}, {onContinue:() => { invoked++; }});
      const action = host.querySelector('.ui-status-action');
      action?.click();
      return {notice:host.children.length,action:!!action};
    };
    return {rtti:check(true,['cxx-rtti-budget-limited']),
      both:check(false,['cxx-rtti-budget-limited','strings-partial']),
      failed:check(true,['strings-read-failed']), invoked};
  });
  assert.deepEqual(resumeCases, {rtti:{notice:1,action:false},
    both:{notice:1,action:true},failed:{notice:1,action:false},invoked:1});

  const show = async (pin, candidates = [], lang = 'en', query = null) => {
    await page.evaluate(async ({ pin, candidates, lang, query }) => {
      const { closeAllSheets } = await import('/js/ui.js');
      const { setLang } = await import('/js/i18n.js');
      const { showCandidates } = await import('/js/ui/panels/investigation.js');
      const { investigationServiceFor } = await import('/js/analysis/investigation-service.js');
      closeAllSheets();
      setLang(lang);
      window.__openedCandidate = null;
      const app = {
        backend: { gen: 1 },
        symbols: { nameAt: (addr) => addr === 0x20n ? 'Display::render' : null },
        goToFunction: (addr) => { window.__openedCandidate = addr; },
      };
      window.__lastApp = app;
      investigationServiceFor(app).investigate = async () => ({
        completeness: { complete: true, reasons: [] },
        ranked: { candidates, matchedStrings:[] },
        pin,
      });
      const {compileGoal} = await import('/js/goalc.js');
      const compiled = query && compileGoal(query);
      showCandidates(app, compiled ? {...compiled.goal,query:compiled} : { en: 'Brightness', ja: '明るさ', text: 'brightness' });
    }, { pin, candidates, lang, query });
    return page.locator('#overlays .sheet:not(.parked) .sheet-body');
  };
  const field = { kind: 'field', className: 'Display', field: { name: '_brightness', offset: 0, size: 4 } };

  let sheet = await show({ kind: 'field', verdict: 'confirmed', top: field }, [], 'ja');
  await sheet.getByText('見つかったフィールド', { exact: true }).waitFor();
  assert.match(await sheet.innerText(), /Display\.brightness.*\n確認済み/);
  assert.match(await sheet.innerText(), /関数候補一覧は 0 件/);
  assert.doesNotMatch(await sheet.innerText(), /候補が見つかりません/);
  await sheet.getByText('このフィールドを使う場所', { exact: true }).click();
  await page.locator('#overlays .sheet:not(.parked) .bigval').getByText('brightness', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__openedCandidate), null);

  sheet = await show({ kind: 'field', verdict: 'confirmed', top: field }, [{ addr: '0x20' }]);
  await sheet.getByText('Ranked function candidates', { exact: true }).waitFor();
  assert.match(await sheet.innerText(), /#1 Display::render/);
  assert.equal(await sheet.getByRole('button', { name: /^(Pseudo-C|Assembly)$/ }).count(), 0, 'unrelated ranked function is not a field shortcut');

  for (const top of [
    { kind: 'location', label: 'Candidate without evidence', offset: 12n },
    { ...field, field: { ...field.field, offset: null } },
    { ...field, field: { ...field.field, physicalOffsetKnown: false } },
  ]) {
    sheet = await show({ verdict: 'ambiguous', top }, [{ addr: null }, { addr: '' }, { addr: 'unknown' }]);
    await sheet.getByText(/No navigable function candidates yet/).waitFor();
    assert.equal(await sheet.locator('.answer-summary, .inv-actions-row').count(), 0);
    assert.doesNotMatch(await sheet.innerText(), /Ambiguous|Candidate without evidence|Ranked function candidates/);
  }

  sheet = await show({ verdict: 'ambiguous', top: { name: 'Placeholder' } }, [{ addr: '0x20' }]);
  await sheet.getByText('Ranked function candidates', { exact: true }).waitFor();
  assert.equal(await sheet.locator('.answer-summary').count(), 0, 'unrelated rank #1 cannot inherit the placeholder verdict');

  sheet = await show({ kind:'location', verdict:'likely', top:{ kind:'location', className:'CombatController', identity:'CombatController', base:'x19', offset:0x20n, functions:[{ addr:null }, { addr:0x1000n }] } }, [{ addr:0x20n }]);
  await sheet.getByText('Memory location result', { exact:true }).waitFor();
  assert.match(await sheet.innerText(), /x19.*0x0*20/i);
  assert.doesNotMatch(await sheet.locator('.answer-summary .fn-name').innerText(), /CombatController/, 'accessor owner is not the accessed object');
  assert.match(await sheet.innerText(), /Access function:.*0x0*1000/i);
  await sheet.getByRole('button', { name:'Pseudo-C' }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x1000n);

  const groupedSites = await page.evaluate(async () => {
    const { groupSites } = await import('/js/pinpoint/location-function.js');
    const program = { functionStartOf: (addr) => addr === 0x1004n ? 0x1000n : null };
    return groupSites([{ addr: 0x1004n, kind: 'store' }], program, null, null);
  });
  sheet = await show({ kind:'location', verdict:'ambiguous', top:{ kind:'location', fromShape:true, offset:0x20n, functions:[], sites:groupedSites } }, [{ addr:0x20n }]);
  await sheet.getByText('Memory location result', { exact:true }).waitFor();
  assert.match(await sheet.innerText(), /Ambiguous/);
  assert.match(await sheet.innerText(), /Access function:.*0x0*1000/i);
  await sheet.getByRole('button', { name:'Pseudo-C' }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x1000n);
  assert.equal(await page.evaluate(() => window.__lastApp.lastGoalContext?.pinpoint?.verdict ?? null), 'ambiguous');

  sheet = await show({
    kind:'location',
    verdict:'ambiguous',
    top:{
      kind:'location',
      fromShape:true,
      offset:0x20n,
      functions:[],
      shapeSites:[0x1004n],
      sites:[{ addr:0x2000n, first:0x2004n, loads:0, stores:5 }, ...groupedSites],
    },
  }, [{ addr:0x20n }]);
  await sheet.getByText('Memory location result', { exact:true }).waitFor();
  assert.match(await sheet.innerText(), /Access function:.*0x0*1000/i);
  await sheet.getByRole('button', { name:'Pseudo-C' }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x1000n);

  sheet = await show({
    kind:'location',
    verdict:'ambiguous',
    top:{ kind:'location', fromShape:true, offset:0x20n, functions:[], shapeSites:[], sites:[{ addr:0x2000n, first:0x2004n, loads:0, stores:5 }] },
  }, [{ addr:0x20n }]);
  await sheet.getByText('Ranked function candidates', { exact:true }).waitFor();
  assert.equal(await sheet.locator('.answer-summary').count(), 0);

  sheet = await show({ kind:'location', verdict:'ambiguous', top:{ kind:'location', fromShape:true, offset:0x20n, functions:[], sites:[{ addr:null, first:0x1004n, loads:0, stores:1 }] } }, [{ addr:0x20n }]);
  await sheet.getByText('Ranked function candidates', { exact:true }).waitFor();
  assert.equal(await sheet.locator('.answer-summary').count(), 0);

  sheet = await show({ verdict: 'likely', top: { addr: 0x20n } });
  await sheet.getByText('Strongest answer', { exact: true }).waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Pseudo-C' }).count(), 1);
  assert.doesNotMatch(await sheet.innerText(), /No navigable function candidates/);
  await sheet.getByRole('button', { name: 'Pseudo-C' }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x20n);

  // REG-GOAL-LEAD-NOISE: a whole class can fill the list. Keep indirect
  // leads clickable without presenting them as function-level answers.
  const owner = { code:'class-owner', detail:{ name:'Display' } };
  const name = { code:'name-match', detail:{ name:'render' } };
  const ref = { code:'string-ref', detail:{ text:'brightness' } };
  sheet = await show({ kind:'function', verdict:'ambiguous', top:{ addr:0x80n } }, [
    { addr:0x10n, reasons:[owner, { code:'popular' }] },
    { addr:0x20n, reasons:[name] },
    { addr:0x30n, structuralOnly:true },
    { addr:0x40n, reasons:[owner, ref] },
    { addr:0x50n, reasons:[name], verdict:'confirmed' },
    { addr:0x60n, reasons:[owner], contradictions:['different receiver'] },
    { addr:0x70n, reasons:[{ code:'unknown-evidence' }] },
  ]);
  await sheet.getByText('Ranked function candidates', { exact:true }).waitFor();
  assert.equal(await sheet.locator('.tappable').filter({ hasText: '0x000' }).visible().count(), 4);
  assert.equal(await sheet.locator('details.auto-secondary .tappable').count(), 3);
  assert.match(await sheet.innerText(), /Function candidate/);
  assert.doesNotMatch(await sheet.innerText(), /Strongest answer|Display::render/);
  await sheet.getByText('Name matches (2)', { exact:true }).click();
  assert.match(await sheet.innerText(), /Class name matches.*Display/);
  assert.doesNotMatch(await sheet.innerText(), /class-owner/);
  await sheet.getByRole('button', { name:/Display::render/ }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x20n);
  assert.equal(await page.evaluate(() => window.__lastApp.lastGoalContext.pinpoint), null);

  // REG-LEAD-PREVIEW: when all rows are secondary, expose one per group.
  // Filtering also searches folded rows and restores the user's open groups.
  sheet = await show(null, [
    ...Array.from({ length:10 }, (_, i) => ({ addr:BigInt(16 * (i + 1)), reasons:[owner] })),
    { addr:0x100n, structuralOnly:true },
  ]);
  await sheet.getByText('Ranked function candidates', { exact:true }).waitFor();
  const visibleRows = sheet.locator('li.tappable').filter({ hasText:'0x000' }).visible();
  assert.equal(await visibleRows.count(), 2);
  assert.match(await visibleRows.first().innerText(), /Unverified/);
  assert.match(await visibleRows.last().innerText(), /Structural lead/);
  assert.doesNotMatch(await sheet.innerText(), /#1|Strongest answer/);
  const moreNames = sheet.getByText('Name matches (9)', { exact:true });
  await moreNames.click();
  assert.equal(await visibleRows.count(), 11);
  const search = sheet.getByRole('searchbox', { name:'Filter candidates' });
  await search.fill('RENDER');
  assert.equal(await visibleRows.count(), 1);
  await search.fill('missing');
  assert.equal(await visibleRows.count(), 0);
  assert.match(await sheet.innerText(), /No matching candidates/);
  await search.fill('');
  assert.equal(await visibleRows.count(), 11);
  await moreNames.click();
  await search.fill('0x00000020');
  await sheet.getByRole('button', { name:/Display::render/ }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x20n);
  assert.equal(await page.evaluate(() => window.__lastApp.lastGoalContext.pinpoint), null);

  // REG-GOAL-CALLEES: a main that mentions HP also calls printf and
  // strlen. A generic comparison inside another callee adds no HP link.
  const edge = { code:'called-by-match', detail:{ fromName:'main' } };
  const nearby = Array.from({ length:9 }, (_, i) => ({
    addr:0x300n + BigInt(16 * i), reasons:i ? [edge] : [edge, { code:'compare' }, { code:'store' }],
  }));
  sheet = await show(null, [
    { addr:0x20n, reasons:[edge, { code:'name-match' }] },
    ...nearby,
    { addr:0x40n, reasons:[edge], verdict:'confirmed' },
    { addr:0x50n, reasons:[edge, { code:'future-evidence' }] },
  ], 'en', 'HP');
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  const rankedRows = sheet.locator('li.tappable').filter({ hasText:/0x[0-9a-f]+/i }).visible();
  assert.equal(await rankedRows.count(), 3);
  const linked = sheet.getByText('Called by a match (9)', {exact:true});
  await linked.click();
  assert.equal(await rankedRows.count(), 12);
  await linked.click();
  await sheet.getByRole('searchbox').fill('0x00000300');
  assert.equal(await rankedRows.count(), 1);
  assert.match(await rankedRows.innerText(), /Unverified/);

  sheet = await show(null, [
    { addr:0x20n, reasons:[edge, { code:'name-match' }] },
    ...nearby.slice(0, 2),
  ], 'en', 'HP');
  await sheet.getByText('Called by a match (2)', {exact:true}).waitFor();
  await sheet.getByRole('searchbox').fill('0x00000300');
  const shortHit = sheet.locator('li.tappable').filter({ hasText:/0x[0-9a-f]+/i }).visible();
  assert.equal(await shortHit.count(), 1);
  assert.match(await shortHit.innerText(), /0x00000300/i);

  // REG-AUTO-STRUCTURE: a full page of name or text matches must not hide
  // a distinct structural observation or present it as the strongest answer.
  const structural = {addr:0x30n, structuralOnly:true, reasons:[{code:'threshold-coefficient'}]};
  sheet = await show(null, [
    ...Array.from({length:12},(_,i)=>({addr:0x200n+BigInt(i*16),reasons:[ref]})),
    structural, {...structural,addr:0x40n}, { addr:0x50n, reasons:[owner,ref] },
  ]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  const preview = sheet.locator('li.tappable').filter({hasText:'Structural lead'}).visible();
  assert.equal(await preview.count(),1);
  assert.equal(await sheet.locator('li.tappable').filter({hasText:'Refers to'}).visible().count(),2);
  assert.match(await sheet.innerText(),/Text references only \(11\)/);
  assert.match(await preview.innerText(),/purpose unverified/);
  assert.doesNotMatch(await preview.innerText(),/#1/);
  await sheet.getByRole('searchbox').fill('0x00000040');
  assert.equal(await preview.count(),1);
  assert.match(await preview.innerText(),/0x00000040/);

  // An explicit label is itself the user's target. Preserve its direct references.
  sheet = await show(null, [{addr:0x10n,reasons:[ref]}, {addr:0x20n,reasons:[ref]}], 'en', '"brightness"');
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.equal(await sheet.locator('li.tappable').filter({hasText:'Refers to'}).visible().count(),2);

  sheet = await show(null, [{addr:0x20n,reasons:[owner],bodyHint:'numeric-store'}, {addr:0x40n,reasons:[ref]}]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await sheet.innerText(),/Arithmetic and writes in an estimated range/);
  assert.match(await sheet.innerText(),/Unverified Display::render/);
  sheet = await show(null, [], 'ja', '即停止');
  await sheet.locator('p.doc-p').first().waitFor();
  assert.match(await sheet.innerText(),/「即停止」.*文字列/);

  // REG-RESULT-INVESTIGATION: no address for an ambiguous location.
  // It must be possible to investigate the goal without inventing a jump.
  await page.evaluate(async () => {
    const { closeAllSheets } = await import('/js/ui.js');
    const { setLang } = await import('/js/i18n.js');
    setLang('en');
    const { showOverview } = await import('/js/ui/panels/investigation.js');
    const { investigationServiceFor } = await import('/js/analysis/investigation-service.js');
    const { goalFromPreset } = await import('/js/goals.js');
    closeAllSheets();
    const file = {};
    const app = { store:{ get:k => k === 'fileInfo' ? file : null } };
    const service = investigationServiceFor(app);
    const row = { goal:goalFromPreset('login'), top:{ kind:'location' }, verdict:'ambiguous' };
    const structuralLeads = [
      {addr:0x30n, structuralOnly:true, reasons:[{code:'threshold-coefficient'}]},
      {addr:0x40n, structuralOnly:true, reasons:[{code:'threshold-input-return'}]},
    ];
    service.overview = async () => ({ context:{}, report:{ pinned:[row], structuralLeads } });
    service.investigate = async goal => {
      window.__investigatedId = goal.id;
      return { ranked:{ candidates:[] } };
    };
    showOverview(app);
  });
  const overview = page.locator('#overlays .sheet:not(.parked)');
  await overview.locator('summary').filter({ hasText:'Unverified candidates' }).click();
  assert.equal(await overview.getByText('Structural leads',{exact:true}).count(),1);
  assert.match(await overview.innerText(),/purpose unverified/);
  assert.equal(await overview.locator('li.tappable').filter({hasText:'Structural lead'}).visible().count(),2);
  const retryGoal = overview.getByRole('button', { name:/Login.*Investigate goal/ });
  assert.equal(await retryGoal.count(), 1);
  await retryGoal.click();
  await overview.getByText(/No navigable function candidates/).waitFor();
  assert.equal(await page.evaluate(() => window.__investigatedId), 'login');

  const historyFixedOps = await page.evaluate(async () => {
    const { closeAllSheets } = await import('/js/ui.js');
    const { setLang } = await import('/js/i18n.js');
    const { renderInvestigate } = await import('/js/ui/product-base.js');
    const { investigationServiceFor } = await import('/js/analysis/investigation-service.js');
    closeAllSheets();
    setLang('en');
    sessionStorage.clear();
    const seen = [];
    // REG-GOAL-LEAD-NOISE: a cold panel import left 0/6 calls after six
    // 20 ms sleeps. Observe each real dispatch before remounting the view.
    const waitForCall = async count => {
      const deadline = performance.now() + 5000;
      while (seen.length < count && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      if (seen.length !== count) throw new Error(`Expected ${count} investigations, got ${seen.length}`);
    };
    const app = {
      backend: { gen: 1 },
      store: { get: (k) => k === 'fileInfo' ? { name: 'sample.bin' } : null },
      symbols: { nameAt: () => null },
    };
    investigationServiceFor(app).investigate = async (goal) => {
      seen.push({ id: goal?.id ?? null, fixedOperation: goal?.query?.fixedOperation ?? null, text: goal?.text ?? null });
      return { completeness: { complete: true, reasons: [] }, ranked: { candidates: [] }, pin: null };
    };
    const host = document.createElement('div');
    document.body.append(host);
    const mount = () => {
      const view = renderInvestigate(app, { navigate() {} });
      host.replaceChildren(view.root);
      return view;
    };
    let view = mount();
    host.querySelector('[data-goal-preset="hp"]').click();
    await waitForCall(1);
    host.querySelector('form.ui-goal-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitForCall(2);
    view.dispose();
    view = mount();
    const presetRow = [...host.querySelectorAll('.ui-list .ui-list-row')].find(r => r.textContent.includes('where HP is written'));
    presetRow.click();
    await waitForCall(3);
    host.querySelector('form.ui-goal-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitForCall(4);
    sessionStorage.setItem('hex.ui.recentQueries:sample.bin', JSON.stringify([
      { query: 'where HP is written', id: 'hp' },
      { query: 'where HP is written' },
    ]));
    view.dispose();
    view = mount();
    const rows = [...host.querySelectorAll('.ui-list .ui-list-row')];
    const labels = rows.map(r => r.getAttribute('aria-label'));
    const freeRow = rows.find(r => r.getAttribute('aria-label')?.includes('Free text'));
    freeRow.click();
    await waitForCall(5);
    host.querySelector('form.ui-goal-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitForCall(6);
    view.dispose();
    host.remove();
    closeAllSheets();
    return { seen, labels };
  });
  assert.equal(historyFixedOps.seen.length, 6);
  assert.deepEqual(historyFixedOps.seen.map(x => x.fixedOperation), ['set', 'set', 'set', 'set', null, null]);
  assert.equal(new Set(historyFixedOps.labels).size, 2);
  assert.deepEqual(errors, []);
});
