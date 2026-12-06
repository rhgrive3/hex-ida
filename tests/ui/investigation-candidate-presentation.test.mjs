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
  const show = async (pin, candidates = [], lang = 'en') => {
    await page.evaluate(async ({ pin, candidates, lang }) => {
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
      investigationServiceFor(app).investigate = async () => ({
        completeness: { complete: true, reasons: [] },
        ranked: { candidates },
        pin,
      });
      showCandidates(app, { en: 'Brightness', ja: '明るさ', text: 'brightness' });
    }, { pin, candidates, lang });
    return page.locator('#overlays .sheet:not(.parked) .sheet-body');
  };
  const field = { kind: 'field', className: 'Display', field: { name: '_brightness', offset: 0, size: 4 } };

  let sheet = await show({ kind: 'field', verdict: 'confirmed', top: field }, [], 'ja');
  await sheet.getByText('見つかったフィールド', { exact: true }).waitFor();
  assert.match(await sheet.innerText(), /Display\.brightness.*\n確認済み/);
  assert.match(await sheet.innerText(), /関数候補一覧は0件/);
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

  sheet = await show({ verdict: 'likely', top: { addr: 0x20n } });
  await sheet.getByText('Strongest answer', { exact: true }).waitFor();
  assert.equal(await sheet.getByRole('button', { name: 'Pseudo-C' }).count(), 1);
  assert.doesNotMatch(await sheet.innerText(), /No navigable function candidates/);
  await sheet.getByRole('button', { name: 'Pseudo-C' }).click();
  assert.equal(await page.evaluate(() => window.__openedCandidate), 0x20n);
  assert.deepEqual(errors, []);
});
