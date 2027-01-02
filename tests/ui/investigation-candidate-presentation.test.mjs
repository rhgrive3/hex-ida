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

  const show = async (pin, candidates = [], lang = 'en', query = null, ranking = {}, classes = []) => {
    await page.evaluate(async ({ pin, candidates, lang, query, ranking, classes }) => {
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
        ranked: { matchedStrings:[], ...ranking, candidates },
        context: { cxxRtti:{ classes } },
        pin,
      });
      const {compileGoal} = await import('/js/goalc.js');
      const compiled = query && compileGoal(query);
      showCandidates(app, compiled ? {...compiled.goal,query:compiled} : { en: 'Brightness', ja: '明るさ', text: 'brightness' });
    }, { pin, candidates, lang, query, ranking, classes });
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

  sheet = await show({kind:'none',verdict:'none'}, [], 'ja', 'コイン', {matchedStrings:[
    {addr:0x100n, term:'coin', text:'coinLabel'}, {addr:0x110n, term:'coin', text:'coin'},
  ]});
  await sheet.getByText('一致した文字列').waitFor({timeout:5000});
  assert.match(await sheet.innerText(), /coin\s*0x0*110/);
  assert.doesNotMatch(await sheet.innerText(), /coinLabel/);
  sheet = await show({kind:'none',verdict:'none'}, [], 'ja', 'coin', {matchedStrings:[
    ...['gold','gem','money'].map((text,i) => ({addr:BigInt(i+1),term:text,text})),
    {addr:0x120n, text:'Coin'},
  ]});
  assert.match(await sheet.innerText(), /Coin\s*0x0*120/);
  sheet = await show({kind:'none',verdict:'none'}, [], 'ja', 'コイン', {matchedStrings:[
    ...['gold','gem','money','coin'].map((text,i) => ({addr:BigInt(i+1),term:text,text})),
  ]});
  assert.match(await sheet.innerText(), /coin\s*0x0*4/);
  sheet = await show({kind:'none',verdict:'none'}, [], 'ja', 'コイン', {matchedStrings:[
    {addr:0x130n, term:'coin', text:'PlayerCoinCount'},
  ]});
  assert.match(await sheet.innerText(), /関連語を含む文字列[\s\S]*PlayerCoinCount\s*0x0*130/);

  // REG-DROP-CLASS-LABELS: class names are browsing suggestions, never
  // ranked functions. The request's RTTI may precede the workbench index.
  const classLabels = ['Rewards::CoinProbInfo', 'Rewards::CoinProbInfo', 'BossChanceTable',
    'PacketDropProbabilityTable', 'Analytics::RewardProbInfo', 'Array(<RewardProbInfo>)', 'ErrorProbInfo'];
  const classes = classLabels.map(className => ({className, methods:[{slotIndex:0, fnVa:0x20n}]}));
  sheet = await show(null, [], 'ja', 'ドロップ率', {}, classes);
  await sheet.getByText('関連するクラス名（用途は未確認）', {exact:true}).waitFor({timeout:5000});
  assert.equal(await sheet.getByText(classLabels[0], {exact:true}).count(), 1);
  assert.match(await sheet.innerText(), /BossChanceTable/);
  assert.doesNotMatch(await sheet.innerText(), /PacketDrop|ErrorProb|Analytics|Array|#1|関数候補一覧|別の言い方/);
  await sheet.getByText(classLabels[0], {exact:true}).click();
  await page.locator('.sheet:not(.parked) .fn-name').filter({hasText:classLabels[0]}).waitFor({timeout:5000});
  assert.equal(await page.evaluate(() => window.__openedCandidate), null);
  await page.evaluate(() => { window.HEX_ENGINE = 'js'; });
  sheet = await show(null, [], 'en', 'drop rate', {}, classes);
  await sheet.getByText(/No navigable function candidates/).waitFor({timeout:5000});
  assert.doesNotMatch(await sheet.innerText(), /WASM|CoinProbInfo/);
  await page.evaluate(() => { delete window.HEX_ENGINE; });
  for (const [text, hits] of [['「ドロップ率」', []], ['ドロップ率', [{addr:0x20n}]], ['データ保存', []]]) {
    sheet = await show(null, hits, 'ja', text, {}, classes);
    await sheet.locator('.sec-title, p').first().waitFor();
    assert.doesNotMatch(await sheet.innerText(), /CoinProbInfo|BossChanceTable/);
  }

  sheet = await show({ kind: 'field', verdict: 'confirmed', top: field }, [{ addr: '0x20' }]);
  await sheet.getByText('Ranked function candidates', { exact: true }).waitFor();
  assert.match(await sheet.innerText(), /#1 Display::render/);
  assert.equal(await sheet.getByRole('button', { name: /^(Open code|Assembly)$/ }).count(), 0, 'unrelated ranked function is not a field shortcut');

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
  await sheet.getByText('Memory location candidate', { exact:true }).waitFor();
  assert.match(await sheet.innerText(), /x19.*0x0*20/i);
  assert.doesNotMatch(await sheet.locator('.answer-summary .fn-name').innerText(), /CombatController/, 'accessor owner is not the accessed object');
  assert.match(await sheet.innerText(), /Access function:.*0x0*1000/i);
  await sheet.getByRole('button', { name:'Open code' }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x1000n);

  const groupedSites = await page.evaluate(async () => {
    const { groupSites } = await import('/js/pinpoint/location-function.js');
    const program = { functionStartOf: (addr) => addr === 0x1004n ? 0x1000n : null };
    return groupSites([{ addr: 0x1004n, kind: 'store' }], program, null, null);
  });
  sheet = await show({ kind:'location', verdict:'ambiguous', top:{ kind:'location', fromShape:true, offset:0x20n, functions:[], sites:groupedSites } }, [{ addr:0x20n }]);
  await sheet.getByText('Memory location candidate', { exact:true }).waitFor();
  assert.match(await sheet.innerText(), /Ambiguous/);
  assert.match(await sheet.innerText(), /Access function:.*0x0*1000/i);
  await sheet.getByRole('button', { name:'Open code' }).click();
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
  await sheet.getByText('Memory location candidate', { exact:true }).waitFor();
  assert.match(await sheet.innerText(), /Access function:.*0x0*1000/i);
  await sheet.getByRole('button', { name:'Open code' }).click();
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
  await sheet.getByText('Function candidate', { exact: true }).waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Open code' }).count(), 1);
  assert.doesNotMatch(await sheet.innerText(), /No navigable function candidates/);
  await sheet.getByRole('button', { name: 'Open code' }).click();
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
  // REG-HEADLINE-FIRST: the four direct leads, and before them the headline,
  // which the ranking did not contain.
  assert.equal(await sheet.locator('.tappable').filter({ hasText: '0x000' }).visible().count(), 5);
  assert.match(await sheet.locator('.tappable').filter({ hasText: '0x000' }).first().innerText(), /sub_80[\s\S]*Same function as the candidate above/);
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

  // REG-GOAL-COUNTS: one preview leaves 39 more rows from a bounded
  // ranking. The pool includes other kinds, so it is never a name count.
  const names = Array.from({length:40}, (_, i) => ({addr:BigInt(16*(i+1)), reasons:[owner]}));
  sheet = await show(null, names, 'en', 'HP', {total:1204, notes:['class-owner-matches-capped']});
  // REG-GOAL-STATE: how the list was made is said by the button beside its
  // count, no longer as sentences between the question and its answer.
  const made = () => sheet.locator('.ui-note-popover').allTextContents().then(rows => rows.join('\n'));
  const count = sheet.locator('.inv-candidate-count');
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.equal(await count.count(), 1);
  assert.match(await count.innerText(), /1 shown.*40 listed/i);
  assert.match(await made(), /1,204 ranked.*name matches limited/i);
  await sheet.getByRole('button', { name:'How this list was made' }).click();
  assert.match(await sheet.innerText(), /1,204 ranked/, 'one tap shows it');
  await page.keyboard.press('Escape');
  assert.match(await sheet.locator('summary').innerText(), /Name matches \(39\).*1 above/);
  assert.match(await made(), /Static evidence.*Callers unknown.*String references unknown.*Field access unknown/);
  await sheet.locator('summary').click();
  await count.filter({hasText:'40 shown'}).waitFor();
  await sheet.getByRole('searchbox').fill('render');
  assert.match(await count.innerText(), /1 shown.*40 listed/);
  await sheet.getByRole('searchbox').fill('');
  assert.match(await count.innerText(), /40 shown.*40 listed/);
  assert.doesNotMatch(await sheet.innerText(), /Confirmed|Strongest answer/);
  sheet = await show(null, [
    {addr:0x10n, reasons:[owner, ref]}, {addr:0x20n, reasons:[owner]},
    {addr:0x30n, reasons:[{code:'name-match'}]}, {addr:0x40n, reasons:[{code:'called-by-match'}]},
  ], 'en', 'HP', {total:718});
  await sheet.locator('.inv-candidate-count').waitFor();
  assert.match(await made(), /718 ranked.*3 name matches in list/);

  sheet = await show({kind:'function', verdict:'ambiguous', top:{addr:0x20n}}, [
    {addr:0x20n, calledCount:1, reasons:[ref, {code:'store',detail:{n:3}}]},
    {addr:0x40n, structuralOnly:true, reasons:[{code:'threshold-coefficient'}]},
  ], 'en', null, {total:1, numericLeadCount:1});
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  const bodyText = await sheet.innerText();
  assert.match(await made(), /Static evidence.*Callers found.*String references found.*Field access unknown/);
  assert.doesNotMatch(bodyText, /Static evidence/, 'the answer comes first');
  assert.match(bodyText, /Ambiguous[\s\S]*2 shown.*2 listed/);
  assert.match(await made(), /1 ranked.*1 additional/);
  sheet = await show({kind:'field', verdict:'ambiguous', top:{...field, sites:[{addr:0x20n}]}}, []);
  await sheet.getByText('Field candidate', {exact:true}).waitFor();
  assert.match(await made(), /Field access unknown/);
  assert.doesNotMatch(await sheet.textContent(), /Field access on/);
  sheet = await show({kind:'field', verdict:'ambiguous', top:{...field, evidence:[{code:'access-proven'}]}}, []);
  await sheet.getByText('Field candidate', {exact:true}).waitFor();
  assert.match(await made(), /Field access found/);
  sheet = await show({kind:'function', verdict:'confirmed', top:{addr:0x20n}}, names);
  await sheet.getByText('Strongest answer', {exact:true}).waitFor();
  assert.doesNotMatch(await sheet.textContent(), /Static evidence|40 ranked/);

  // REG-ANSWER-LABEL: a direct answer may come from a group of weak
  // matches. Only its address can inherit the verdict or resolved name.
  sheet = await show({kind:'function', verdict:'likely', top:{addr:0x20n,name:'old_label'}}, [
    {addr:0x10n,reasons:[owner]}, {addr:'0x20',reasons:[owner]},
  ]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await sheet.locator('.answer-summary .fn-name').innerText(), /Display::render/);
  assert.match(await sheet.locator('li.tappable').first().innerText(), /Likely Display::render/);
  assert.doesNotMatch(await sheet.innerText(), /Unverified Display::render|old_label/);
  await sheet.locator('summary').click();
  assert.match(await sheet.innerText(), /Unverified sub_10/);
  const refs = Array.from({length:15}, (_, i) => ({
    addr:0x100981140n + BigInt(i * 16), reasons:[{code:'string-ref',text:'ガチャ'}],
  }));
  sheet = await show({kind:'function', verdict:'likely', top:refs[0]}, refs, 'ja');
  await sheet.locator('.inv-candidate-count').waitFor();
  assert.match(await sheet.locator('.answer-summary .hint').innerText(), /^可能性が高い/);
  assert.match(await sheet.locator('li.tappable').first().innerText(), /可能性が高い sub_100981140/);
  assert.match(await sheet.locator('.inv-candidate-count').innerText(), /一覧 15 件/);
  sheet = await show({kind:'location', verdict:'likely', top:{kind:'location', offset:8n, functions:[{addr:0x20n}]}},
    [{addr:0x20n,reasons:[owner]}]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await sheet.locator('li.tappable').first().innerText(), /Unverified Display::render/);

  // REG-HEADLINE-FIRST: the headline and the first row name the same function,
  // whether the list ranked it lower, folded it, or did not contain it.
  const scored = [{addr:0x30n,score:40,reasons:[{code:'calls-match'}]}, {addr:0x40n,score:35,reasons:[{code:'calls-match'}]}];
  const listed = n => sheet.locator('.tappable').filter({ hasText: '0x000' }).nth(n).innerText();
  const firstRow = () => listed(0);
  sheet = await show({kind:'function', verdict:'ambiguous', top:{addr:0x40n}}, scored);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await sheet.locator('.answer-summary .fn-name').innerText(), /sub_40/);
  assert.match(await firstRow(), /sub_40[\s\S]*Same function as the candidate above/);
  assert.match(await listed(1), /#2 sub_30/);
  assert.equal(await sheet.getByText(/sub_40/).count(), 2, 'the headline and one row');
  sheet = await show({kind:'location', verdict:'likely', top:{kind:'location', offset:8n, functions:[{addr:0x50n}]}}, scored);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await firstRow(), /#1 sub_50[\s\S]*Associated with the candidate location above/);
  assert.doesNotMatch(await firstRow(), /Likely/, 'the verdict is about the place, not the function');
  assert.match(await sheet.locator('.inv-candidate-count').innerText(), /3 shown \/ 3 listed/);
  sheet = await show({kind:'location', verdict:'likely', top:{kind:'location', offset:8n, functions:[{addr:0x20n}]}},
    [...scored, {addr:0x20n,reasons:[owner]}]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await firstRow(), /Unverified Display::render/);
  assert.match(await listed(1), /#1 sub_30/);

  // REG-HEADLINE-MEASURED: an undecided answer gives way to a first row that
  // writes the value saved under the asked name, or counts the time down.
  const writes = {addr:0x30n,score:74,reasons:[{code:'state-key',points:56,detail:{key:'coin',writes:true}}]};
  const reads = {addr:0x40n,score:35,reasons:[{code:'state-key',points:14,detail:{key:'coin',writes:false}},ref]};
  const heading = () => sheet.locator('.answer-summary .fn-name').innerText();
  const undecided = {kind:'function', verdict:'ambiguous', top:{addr:0x40n}};
  sheet = await show(undecided, [writes, reads]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await heading(), /sub_30/);
  assert.match(await sheet.locator('.answer-summary .hint').first().innerText(), /^Ambiguous.*Writes the value saved as “coin”/);
  assert.match(await sheet.locator('.answer-summary').innerText(), /sub_40[\s\S]*Another candidate \(function\)/);
  sheet = await show({kind:'location', verdict:'ambiguous', top:{kind:'location', base:'x0', offset:8n, functions:[{addr:0x50n}]}},
    [{addr:0x30n,score:48,reasons:[{code:'countdown',points:48}]}, reads]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await heading(), /sub_30/);
  assert.match(await sheet.locator('.answer-summary').innerText(), /x0 \+ 0x0+8[\s\S]*Another candidate \(memory location\)/);
  sheet = await show({kind:'field', verdict:'ambiguous', top:field}, [writes]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await heading(), /sub_30/);
  assert.match(await sheet.locator('.answer-summary').innerText(), /Another candidate \(field\)/);
  // A decided answer, or a first row that only reads, changes nothing.
  for (const [pin, rows] of [[{...undecided, verdict:'likely'}, [writes, reads]], [undecided, [{...reads, addr:0x30n}, reads]]]) {
    sheet = await show(pin, rows);
    await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
    assert.match(await heading(), /sub_40/);
    assert.doesNotMatch(await sheet.innerText(), /Another candidate/);
  }

  // REG-FORM-ONLY: rows without any tie to the question wait under a heading of
  // their own; one that quotes a text does not. The count accounts for them.
  const form = { code:'value-form', points:30, detail:{ adds:true } }, busy = { code:'popular', points:2, detail:{ n:9 } };
  const formRows = [
    { addr:0x30n, reasons:[form, busy] },
    { addr:0x40n, reasons:[{ ...form, detail:{ ...form.detail, text:'boss_hp', where:'caller' } }] },
    { addr:0x50n, reasons:[form] }, { addr:0x60n, reasons:[form] },
    { addr:0x70n, reasons:[form, { code:'string-ref', points:5, detail:{ text:'max hp' } }] },
  ];
  const measuredPlace = { kind:'location', verdict:'ambiguous', top:{ kind:'location', base:'x0', offset:0xa8n, functions:[{ addr:0x30n }],
    evidence:[{ code:'loc-size', lr:1.7, id:false, detail:{ size:4 } }, { code:'loc-rmw', lr:9, id:false, detail:{ n:1 } }] } };
  sheet = await show(measuredPlace, formRows, 'en', 'HP', {total:5});
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await sheet.locator('.inv-candidate-count').innerText(), /3 shown \/ 5 listed.*2 folded below the list/);
  const formGroup = sheet.locator('details', { hasText:'Matched by form only (2)' });
  assert.equal(await formGroup.evaluate(d => d.open), false);
  await formGroup.locator('summary').click();
  assert.match(await formGroup.innerText(), /Nothing found ties them to the question[\s\S]*unknown\) \(2\)/);
  await sheet.locator('.inv-candidate-count', { hasText:'5 shown / 5 listed' }).waitFor();
  assert.doesNotMatch(await sheet.locator('.inv-candidate-count').innerText(), /folded/);
  // REG-HEADLINE-RANK: the card names its function first, says that only the
  // form chose it, and that #1 is another function.
  assert.match(await sheet.locator('.answer-summary').innerText(), /Nothing found ties this to the question/);
  assert.match(await listed(0), /Unverified sub_30[\s\S]*Form only[\s\S]*Associated with the candidate location above/);
  assert.match(await sheet.locator('.cand-order').innerText(), /From #1 on are other functions/);
  assert.match(await listed(1), /#1 sub_40[\s\S]*Weak clue[\s\S]*boss_hp/);
  // The reason that ties a function to the question comes before what it does.
  assert.match(await listed(2), /#2 sub_70\s+Clue Refers to "max hp"/);
  // A place inside a function of the goal is tied to it.
  sheet = await show({ ...measuredPlace, top:{ ...measuredPlace.top, evidence:[{ code:'loc-in-goal-fn', lr:7, id:true }] } }, formRows, 'en', 'HP', {total:5});
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.doesNotMatch(await sheet.locator('.answer-summary').innerText(), /Nothing found ties/);
  // REG-HP-MIXED: an identifying clue and a form reason can come from different sources.
  for (const pin of [
    { ...measuredPlace, top:{ ...measuredPlace.top, reasons:[form], evidence:[{code:'loc-in-goal-fn', lr:7, id:true}] } },
    { ...measuredPlace, reasons:[{code:'string-ref', detail:{text:'boss_hp'}}] },
  ]) {
    sheet = await show(pin, formRows, 'en', 'HP', {total:5});
    await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
    const summary = await sheet.locator('.answer-summary').innerText();
    assert.doesNotMatch(summary, /Nothing found ties/);
    assert.match(summary, pin.reasons ? /boss_hp/ : /references matching text/);
  }
  // The only rows there are open by themselves.
  sheet = await show(null, [formRows[0], formRows[2]], 'en', 'HP', {total:2});
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.equal(await sheet.locator('.tappable').filter({ hasText:'0x000' }).visible().count(), 2);

  // REG-ASK-WHILE-INDEXING: the function index was published during the first
  // run. The file is the same, so the sheet asks again; it gives up after three.
  const asked = failures => page.evaluate(async (failures) => {
    const {closeAllSheets} = await import('/js/ui.js');
    const {showCandidates} = await import('/js/ui/panels/investigation.js');
    const {investigationServiceFor} = await import('/js/analysis/investigation-service.js');
    closeAllSheets();
    const app = { backend:{gen:1}, symbols:{nameAt:() => null} };
    let calls = 0;
    investigationServiceFor(app).investigate = async () => {
      if (calls++ < failures) throw Object.assign(new Error('investigation-analysis-binding-changed'), {code:'ANALYSIS_SNAPSHOT_STALE', stale:true});
      return {completeness:{complete:true, reasons:[]}, ranked:{candidates:[{addr:0x20n}]}, context:{}};
    };
    showCandidates(app, {id:'hp', en:'HP'});
    await new Promise(resolve => setTimeout(resolve, 60));
    return calls;
  }, failures);
  assert.equal(await asked(2), 3);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.equal(await asked(9), 3);
  await sheet.getByRole('button', {name:'Retry'}).waitFor();

  // REG-MATCH-VISIBLE: the word that made a long name match stays readable.
  const { clipAround } = await import('../../js/format.js');
  const lambda = 'Function::LF::LayerEventCard141::visit::lambda::PROG_clearUpperLevel::operator()';
  sheet = await show(null, [{addr:0x30n,reasons:[{code:'class-owner',detail:{name:lambda,owner:lambda,term:'level'}}]}]);
  await sheet.getByText('Ranked function candidates', {exact:true}).waitFor();
  assert.match(await listed(0), /clearUpperLevel/);
  for (const [value, word] of [[lambda, 'level'], [lambda, 'absent'], [lambda, ''], ['Level' + 'x'.repeat(60), 'level'], ['x'.repeat(60) + 'level', 'level']]) {
    const cut = clipAround(value, 36, word);
    assert.ok(cut.length <= 36 && cut.includes('…'), cut);
    if (value.toLowerCase().includes(word)) assert.ok(cut.toLowerCase().includes(word), cut);
  }
  assert.equal(clipAround(lambda, 36), lambda.slice(0, 35) + '…');

  // REG-GOAL-CURSOR: continuing a manual goal opened with a partial
  // automatic index must keep its WASM cursor. Later goals reuse the result.
  await page.evaluate(async () => {
    const {closeAllSheets} = await import('/js/ui.js');
    const {showCandidates} = await import('/js/ui/panels/investigation.js');
    const {investigationServiceFor} = await import('/js/analysis/investigation-service.js');
    const {installSharedAppArtifacts} = await import('/js/analysis/shared-app-artifacts.js');
    closeAllSheets();
    const reads = [];
    const regions = [{id:'r', section:'__cstring', size:8388608n, vmAddr:0x1000n}];
    const app = { store:{get:k => k === 'regions' ? regions : null}, backend:{gen:1, async strings(opts) {
      reads.push([!!opts.autoWasm, opts.startOffset || 0]);
      return {complete:true, scannedBytes:opts.maxBytes, results:[]};
    }}};
    installSharedAppArtifacts(app);
    const service = investigationServiceFor(app);
    const first = await service.collectStrings({autoWasm:true});
    window.__goalScan = {app, reads, service};
    service.investigate = async () => {
      if (app.stringIndex !== first) window.__goalScan.resumed = true;
      return {ranked:{candidates:[]}, context:{strings:app.stringIndex},
        completeness:{complete:app.stringIndex.complete, reasons:['input-budget']}};
    };
    showCandidates(app, {id:'hp', en:'HP'});
  });
  await sheet.getByRole('button', {name:'Continue scanning'}).click();
  await page.waitForFunction(() => window.__goalScan.resumed);
  const scan = await page.evaluate(async () => {
    const {app, reads, service} = window.__goalScan;
    delete window.__goalScan;
    const second = app.stringIndex;
    const next = await service.collectStrings({completeScan:true});
    return {reads, complete:second.complete, same:second === next};
  });
  assert.deepEqual(scan, {reads:[[true, 0], [true, 4194304]], complete:true, same:true});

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
      backend: { gen: 1, binaryId: 'fixture-id' },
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
    sessionStorage.setItem('hex.ui.recentQueries:v2:fixture-id', JSON.stringify([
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
