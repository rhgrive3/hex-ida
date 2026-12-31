/*
 * Pseudo-C beside assembly, pressed like a reader presses it.
 *
 * REG-PRESS-STILL   a pressed line stays under the finger; only the other pane moves
 * REG-PRESS-ANSWER  every line and every instruction answers, "none" apart from "not known"
 * REG-CODE-FOOT     the line that answers is never cut off by the function map
 * REG-ASM-BASELINE  a row of assembly is as high as a line of C, and starts level with it
 * REG-STEADY-CODE   drawing the code again keeps the place and the selection
 *
 * The decompile result is supplied at the query boundary: 320 lines over 400
 * instructions, with the kinds of line that used to be silent.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startStaticServer } from '../perf/bainary-ux-probe.mjs';

let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n').slice(0, 6).join(' ')}`); }
}
const server = await startStaticServer();
const browser = await chromium.launch();

async function open(width, height, { touch = true, theme = 'light' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: touch, isMobile: touch, colorScheme: theme });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => !!window.__hexUi);
  await page.locator('#overlays .sheet:not(.parked) .sheet-done').last().click({ timeout: 2500 }).catch(() => { /* no first-run guide */ });
  await page.evaluate(() => window.__app.openSample());
  await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
  await page.evaluate(async () => { const a = window.__app; await a.symbolsReady; await a.ensureFunctions(a.codeRegion()); });
  await page.evaluate(() => {
    const app = window.__app;
    const addr = app.symbols.functionList(app.codeRegion(), 50)[1].addr;
    const at = (i) => addr + BigInt(i * 4);
    const line = (text, addrs = [], kind = 'stmt', indent = 1) => ({ kind, indent, text, source: { addresses: addrs.map(i => at(i)) } });
    const lines = [
      line(`uint64_t long_function(uint64_t a1, uint64_t a2)`, [0], 'sig', 0),
      line('{', [], 'ctrl', 0),
      line('uint64_t v1;', [2], 'decl'),
      line('/* what follows was read from the binary */', [], 'comment'),
      line('', [], 'blank'),
    ];
    // Five lines for six instructions; the last statement has lost its own.
    for (let i = 0; i < 62; i++) {
      const base = 4 + i * 6;
      lines.push(line(`if ( a1 > ${i} )`, [base, base + 1], 'ctrl'), line('{', [], 'ctrl'),
        line(`v1 = step_${i}(a1, a2 + ${i})${i % 9 === 4 ? ' + a_rather_long_name_that_wraps(a1, a2, v1, a1 + a2, "a longer piece of text")' : ''};`, [base + 3, base + 2, base + 4], 'stmt', 2),
        line('a2 = v1;', [base + 5], 'stmt', 2),
        line('}', [], 'ctrl'));
    }
    lines.push(line('unrecorded_statement(v1);'), line('return v1;', [380]), line('}', [], 'ctrl', 0));
    const instructions = Array.from({ length: 400 }, (_, i) => ({ address: at(i), mnemonic: i % 7 ? 'add' : 'bl', operands: `x${i % 28}, x${(i + 1) % 28}, #0x${(i * 8).toString(16)}` }));
    app.analysisQueries = Object.create(app.analysisQueries, {
      decompile: { value: async () => {
        window.decompiles = (window.decompiles || 0) + 1;
        await window.holdDecompile;
        return { completeness: 'complete', value: { lines, wasmAccelerated: true, warnings: ['unknown-call-arguments'], codeBreaks: [at(381)], model: { instructions } } };
      } },
    });
    window.fn = addr;
    window.__hexUi.router.navigate(`/function/${addr}/pseudocode`);
  });
  await page.locator('.ui-pseudocode-line').filter({ hasText: 'return v1;' }).waitFor({ state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  return { page, errors, close: () => context.close() };
}

/** Rows of one pane that are wholly on screen, and where its scroller stands. */
const visible = (page, pane, rows) => page.evaluate(([pane, rows]) => {
  const own = document.querySelector(pane);
  const view = own.scrollHeight > own.clientHeight + 1 ? own : own.closest('.ui-route-host');
  const box = view.getBoundingClientRect();
  return { top: view.scrollTop, rows: [...document.querySelectorAll(rows)].map((n, i) => [i, n.getBoundingClientRect()])
    .filter(([, r]) => r.height && r.top >= box.top - 1 && r.bottom <= Math.min(box.bottom, innerHeight) + 1).map(([i, r]) => [i, r.x + 60, r.y + 10, r.y]) };
}, [pane, rows]);
const CODE = '.ui-code-split .ui-pseudocode, .ui-workspace-content .ui-pseudocode';
const LINE = '.ui-pseudocode-line';
const ASM = '.ui-asm-body .ui-virtual-list';
const ROW = '.ui-asm-row';
const scrollTo = (page, pane, top) => page.evaluate(([pane, top]) => {
  const own = document.querySelector(pane);
  (own.scrollHeight > own.clientHeight + 1 ? own : own.closest('.ui-route-host')).scrollTop = top;
}, [pane, top]);
/** A smooth scroll has ended when two frames 80ms apart agree. */
const settled = async (page) => {
  let last = '';
  for (let i = 0; i < 25; i++) {
    const now = await page.evaluate(([a, b]) => [a, b, '.ui-route-host'].map(s => document.querySelector(s)?.scrollTop).join(), [CODE, ASM]);
    if (now === last) return;
    last = now;
    await page.waitForTimeout(80);
  }
};
const answer = (page) => page.locator('.ui-code-status > [role="status"]').textContent();

for (const [name, width, height, options] of [['iPad', 1180, 820, {}], ['desktop', 1440, 900, { touch: false, theme: 'dark' }]]) {
  const { page, errors, close } = await open(width, height, options);
  await page.locator(ROW).first().waitFor();
  if (name === 'desktop') await check('REG-ASM-RELEASE: replacing a focused seed releases its instructions and old row', async () => {
    const handle = await page.evaluateHandle(async () => {
      const { createAssemblyPane } = await import('/js/ui/assembly-pane.js');
      const instructions = Array.from({ length: 5000 }, (_, i) => ({ address: BigInt(i * 4), mnemonic: 'nop' }));
      const pane = createAssemblyPane({
        text: (_, en) => en, seed: { instructions, scrollTop: 0 },
        load: async () => [{ address: 0n, mnemonic: 'ret' }],
        nameAt: () => null, onSelect() {}, onOpenTarget() {}, onOpenCode() {}, onClose() {},
      });
      pane.root.style.cssText = 'display:block;position:fixed;inset:0';
      document.body.append(pane.root);
      pane.showSeed();
      const row = pane.root.querySelector('.ui-asm-row');
      row.focus({ preventScroll: true });
      if (document.activeElement !== row) throw new Error('Seed row did not take focus');
      return { pane, rows: new WeakRef(instructions), row: new WeakRef(row) };
    });
    try {
      await page.waitForFunction(({ pane }) => pane.seed()?.instructions.length === 1, handle);
      assert.equal(await handle.evaluate(({ pane }) =>
        document.activeElement === pane.root.querySelector('.ui-asm-row[data-address="0"]')), true);
      await page.requestGC();
      assert.deepEqual(await handle.evaluate(({ rows, row }) => [!!rows.deref(), !!row.deref()]), [false, false]);
    } finally {
      await handle.evaluate(({ pane }) => { pane.destroy(); pane.root.remove(); });
      await handle.dispose();
    }
  });
  if (name === 'desktop') await check('PR #10291: restore the focused target among rows sharing an address', async () => {
    const result = await page.evaluate(async () => {
      const { createAssemblyPane } = await import('/js/ui/assembly-pane.js');
      const instructions = [{ address: 4n, branchTarget: 0n }, { address: 4n, callTarget: 8n }];
      const activated = [];
      const pane = createAssemblyPane({
        text: (_, en) => en, seed: { instructions, scrollTop: 0 },
        load: async () => [{ address: 4n, branchTarget: 12n }, ...instructions],
        nameAt: () => null, onSelect() {}, onOpenTarget(a) { activated.push(String(a)); }, onOpenCode() {}, onClose() {},
      });
      try {
        pane.root.style.cssText = 'display:block;position:fixed;inset:0';
        document.body.append(pane.root);
        pane.showSeed();
        pane.root.querySelectorAll('.asm-target')[1].focus({ preventScroll: true });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (pane.root.querySelectorAll('.asm-target').length !== 3) throw new Error('Seed was not replaced');
        document.activeElement.click();
        return activated;
      } finally { pane.destroy(); pane.root.remove(); }
    });
    assert.deepEqual(result, ['8']);
  });
  if (name === 'desktop') await check('REG-ASM-MARK: only changed rows are written, including after scrolling and replacement', async () => {
    const result = await page.evaluate(async () => {
      const { createAssemblyPane } = await import('/js/ui/assembly-pane.js');
      const instructions = Array.from({ length: 50_000 }, (_, i) => ({ address: BigInt(i * 4), mnemonic: 'nop' }));
      // Count transient index entries on the seed itself, without intercepting other arrays.
      let pairs = 0;
      instructions.map = function (...args) {
        const mapped = Array.prototype.map.apply(this, args);
        if (Array.isArray(mapped[0])) pairs += mapped.length;
        return mapped;
      };
      let note = 'first';
      const targets = [];
      const pane = createAssemblyPane({
        text: (_, en) => en, seed: { instructions, scrollTop: 0 },
        load: async () => [{ address: '0x4', branchTarget: 8n }, { address: 4n, branchTarget: 0n }, { address: 8n }],
        commentAt: a => a === 0n ? note : '', nameAt: () => null,
        onSelect(a) { targets.push('local ' + a); }, onOpenTarget(a) { targets.push('external ' + a); },
        onOpenCode() {}, onClose() {},
      });
      const old = document.querySelector('.ui-asm-pane');
      old.replaceWith(pane.root);
      const observer = new MutationObserver(() => {});
      try {
        pane.mark([0n, 4n]);
        pane.showSeed();
        const view = pane.root.querySelector('.ui-virtual-list');
        const detail = pane.root.querySelector('.ui-asm-comment');
        const selected = () => [...pane.root.querySelectorAll('.ui-asm-row.selected[aria-current="true"]')].map(row => row.dataset.address);
        const initial = selected();
        observer.observe(pane.root, { subtree: true, attributes: true, childList: true });
        pane.mark(['bad', '0x0', 4, 4n]);
        const repeated = observer.takeRecords().length;
        note = 'edited';
        pane.mark([0n, 4n]);
        const edited = detail.textContent;
        pane.mark([4n, 0n]);
        const reordered = detail.hidden && !detail.textContent;
        observer.takeRecords();
        pane.mark([4n, 8n]);
        const writes = observer.takeRecords().filter(r => r.attributeName === 'aria-current').length;
        const changed = selected();
        observer.disconnect();
        pane.mark([100000n]);
        pane.mark([100000n], { reveal: true });
        const distant = selected();
        pane.mark([0n, 4n], { reveal: true });
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const replaced = !view.isConnected && detail.hidden;
        const restored = selected();
        pane.mark([]);
        const cleared = selected();
        for (const link of pane.root.querySelectorAll('.asm-target')) link.click();
        return { pairs, repeated, writes, initial, edited, reordered, changed, distant, replaced, restored, cleared, targets };
      } finally {
        observer.disconnect();
        pane.root.replaceWith(old);
        pane.destroy();
      }
    });
    assert.deepEqual(result, {
      pairs: 0, repeated: 0, writes: 2, initial: ['0', '4'], edited: 'edited', reordered: true,
      changed: ['4', '8'], distant: ['100000'], replaced: true, restored: ['4', '4'], cleared: [],
      targets: ['local 8', 'external 0'],
    }, JSON.stringify(result));
  });
  await check(`${name}: REG-PRESS-STILL: 24 pressed lines of C stay where they are, and the assembly shows their instruction`, async () => {
    for (const top of [0, 700, 2100, 3300, 5200, 99999]) {
      await scrollTo(page, CODE, top);
      const seen = await visible(page, CODE, LINE);
      for (const part of [0, 0.35, 0.7, 1]) {
        const [index, x, y, before] = seen.rows[Math.round((seen.rows.length - 1) * part)];
        await page.mouse.click(x, y);
        await settled(page);
        const after = await page.evaluate(([line, index, pane]) => { const n = document.querySelectorAll(line)[index]; return { y: n.getBoundingClientRect().y, selected: n.classList.contains('selected'), top: document.querySelector(pane).scrollTop }; }, [LINE, index, CODE]);
        assert.deepEqual([after.top, Math.round(after.y), after.selected], [seen.top, Math.round(before), true], `line ${index} at ${top}`);
        const linked = await page.evaluate(([pane, row]) => {
          const box = document.querySelector(pane).getBoundingClientRect();
          return { any: [...document.querySelectorAll(row)].map(n => n.getBoundingClientRect()).some(r => r.top >= box.top - 1 && r.bottom <= box.bottom + 1),
            asks: document.querySelector('.ui-code-status > [role="status"]').textContent.startsWith('対応する命令') };
        }, [ASM, `${ROW}.selected`]);
        assert.equal(linked.any, linked.asks, `line ${index}: its instruction is on screen exactly when it has one`);
      }
    }
  });
  await check(`${name}: REG-PRESS-STILL: 18 pressed instructions stay where they are, and the C shows their line`, async () => {
    for (const top of [0, 900, 2600, 4400, 6100, 99999]) {
      await scrollTo(page, ASM, top);
      await settled(page);
      const seen = await visible(page, ASM, ROW);
      for (const part of [0, 0.5, 1]) {
        const [index, x, y] = seen.rows[Math.round((seen.rows.length - 1) * part)];
        const address = await page.locator(ROW).nth(index).getAttribute('data-address');
        await page.mouse.click(x - 40, y);
        await settled(page);
        const after = await page.evaluate(([address, asm, code]) => {
          const box = document.querySelector(code).getBoundingClientRect();
          return { top: document.querySelector(asm).scrollTop, selected: !!document.querySelector(`.ui-asm-row.selected[data-address="${address}"]`),
            line: [...document.querySelectorAll('.ui-pseudocode-line.selected')].map(n => n.getBoundingClientRect()).some(r => r.top >= box.top - 1 && r.bottom <= box.bottom + 1),
            words: document.querySelector('.ui-code-status > [role="status"]').textContent };
        }, [address, ASM, CODE]);
        assert.deepEqual([after.top, after.selected], [seen.top, true], `instruction ${index} at ${top}`);
        assert.equal(after.line, !after.words.includes('現れません'), after.words);
      }
    }
  });
  await check(`${name}: REG-PRESS-ANSWER: lines without instructions are marked and say whether there are none or it is not known`, async () => {
    await scrollTo(page, CODE, 0);
    const foot = () => page.locator('.ui-code-status').boundingBox();
    const before = await foot();
    const code = await page.locator(CODE).boundingBox();
    const none = 'この行に対応する命令はありません';
    for (const [text, words] of [[/int(?:64|64_t) v1;/, none], ['long_function(', none], ['what follows was read', none], ['unrecorded_statement', 'この行に対応する命令は分かっていません'], ['return v1;', '対応する命令 1件']]) {
      const line = page.locator(LINE).filter({ hasText: text }).first();
      await line.scrollIntoViewIfNeeded();
      await line.click({ position: { x: 150, y: 10 } });
      assert.ok(await line.evaluate(n => n.classList.contains('selected') && n.getAttribute('aria-current') === 'true'), text);
      assert.equal(await page.locator(`${LINE}.selected`).count(), 1, 'the earlier line gives up the selection');
      assert.equal(await answer(page), words);
      if (words === none) assert.equal(await page.locator(`${ROW}.selected`).count(), 0, 'no instruction of another line stays marked');
    }
    const brace = page.locator(LINE).filter({ hasText: /^\s*\{\s*$/ }).nth(3);
    await brace.click({ position: { x: 150, y: 10 } });
    assert.equal(await answer(page), none);
    assert.deepEqual(await foot(), before, 'the answer has a fixed place');
    assert.deepEqual(await page.locator(CODE).boundingBox(), code, 'and takes nothing from the code');
    const live = page.locator('.ui-code-status > [role="status"]');
    assert.equal(await live.getAttribute('aria-live'), 'polite');
  });
  await check(`${name}: REG-PRESS-ANSWER: an instruction behind the last return is in no line, one between two lines says so`, async () => {
    await scrollTo(page, ASM, 99999);
    await settled(page);
    const last = await page.evaluate(() => (window.fn + 399n * 4n).toString());
    await page.locator(`${ROW}[data-address="${last}"] .asm-addr`).click();
    assert.equal(await answer(page), 'この命令は疑似Cに現れません');
    assert.equal(await page.locator(`${LINE}.selected`).count(), 0);
    assert.equal(await page.locator('.toast').filter({ hasText: '疑似C' }).count(), 0, 'no toast over the code');
    // 4 + 62 * 6 = 376 .. 379 were left out of every line.
    const between = await page.evaluate(() => (window.fn + 379n * 4n).toString());
    await page.locator(`${ROW}[data-address="${between}"] .asm-addr`).click();
    assert.match(await answer(page), /^この命令そのものの行はありません。直前の \d+ 行目を示しています$/);
  });
  await check(`${name}: REG-PRESS-ANSWER: text marked before the press does not swallow it`, async () => {
    await scrollTo(page, CODE, 0);
    const [first, second] = [page.locator(LINE).filter({ hasText: 'if ( a1 > 1 )' }), page.locator(LINE).filter({ hasText: 'if ( a1 > 2 )' })];
    await first.click({ position: { x: 150, y: 10 } });
    // An iPad keeps the old selection until the click is over.
    await second.evaluate((n) => {
      const other = document.querySelector('.ui-pseudocode-line.is-sig');
      window.getSelection().selectAllChildren(other);
      n.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true }));
      // REG-STEADY-CODE: an unfinished touch arms the 500 ms long-press
      // menu, which swallows the next test's click on slower machines.
      n.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', isPrimary: true }));
      n.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      window.getSelection().removeAllRanges();
    });
    assert.ok(await second.evaluate(n => n.classList.contains('selected')));
  });
  await check(`${name}: REG-CODE-FOOT: the answer stands whole between the panes and the function map`, async () => {
    const boxes = await page.evaluate(() => Object.fromEntries(['.ui-code-status', '.ui-pseudocode', '.ui-asm-pane', '.ui-file-map', '.ui-code-status > [role="status"]'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [s, [r.top, r.bottom, r.height]]; })));
    const [foot, code, asm, map, words] = Object.values(boxes);
    assert.ok(map[2] > 0 && foot[1] <= map[0] + 1, JSON.stringify(boxes));
    assert.ok(code[1] <= foot[0] + 1 && asm[1] <= foot[0] + 1 && Math.abs(code[1] - asm[1]) <= 1, JSON.stringify(boxes));
    assert.ok(words[0] >= foot[0] && words[1] <= foot[1], JSON.stringify(boxes));
  });
  await check(`${name}: REG-ASM-BASELINE: both panes start level and have rows of one height`, async () => {
    await scrollTo(page, CODE, 0);
    await scrollTo(page, ASM, 0);
    await settled(page);
    const [first, line, row] = await Promise.all([page.locator(LINE).filter({ hasText: 'long_function(' }), page.locator(LINE).filter({ hasText: 'if ( a1 > 0 )' }), page.locator(ROW).first()].map(n => n.boundingBox()));
    assert.ok(Math.abs(first.y - row.y) <= 1 && Math.abs(line.height - row.height) <= 1, JSON.stringify([first, line, row]));
  });
  await check(`${name}: REG-STEADY-CODE: a renamed function draws again at the same line, without an empty page`, async () => {
    await scrollTo(page, CODE, 2100);
    const seen = await visible(page, CODE, LINE);
    const [index, x, y, before] = seen.rows[8];
    await page.mouse.click(x, y);
    await settled(page);
    assert.ok(await page.locator(LINE).nth(index).evaluate(row => row.classList.contains('selected')));
    const words = await answer(page);
    const asm = await page.locator(ASM).evaluate(n => n.scrollTop);
    await page.evaluate(() => {
      window.empty = 0;
      window.holdDecompile = new Promise(resolve => { window.releaseDecompile = resolve; });
      new MutationObserver(() => { if (!document.querySelector('.ui-pseudocode-line')) window.empty++; }).observe(document.querySelector('.ui-workspace-content'), { childList: true, subtree: true });
      window.old = document.querySelector('.ui-pseudocode');
      window.__app.notes.setComment(window.fn, 'read again');
    });
    await page.waitForFunction(() => document.querySelector('.ui-workspace-content').getAttribute('aria-busy') === 'true');
    assert.ok(await page.locator(LINE).nth(index).isVisible(), 'the code stays while the next one is made');
    await page.evaluate(() => window.releaseDecompile());
    await page.waitForFunction(() => window.old !== document.querySelector('.ui-pseudocode') && !document.querySelector('.ui-workspace-content').hasAttribute('aria-busy'));
    await page.locator(ROW).first().waitFor();
    await settled(page);
    // The comment itself is a new row above the signature; the reader's line does not move.
    const after = await page.evaluate(() => { const n = document.querySelector('.ui-pseudocode-line.selected'); return { y: n?.getBoundingClientRect().y, empty: window.empty }; });
    assert.ok(Math.abs(after.y - before) <= 1, JSON.stringify([after, before]));
    assert.equal(after.empty, 0);
    assert.equal(await answer(page), words);
    assert.ok(Math.abs(await page.locator(ASM).evaluate(n => n.scrollTop) - asm) <= 1, 'the assembly stays too');
  });
  await check(`${name}: the divider is dragged, moves by keyboard, and its place is remembered`, async () => {
    const divider = page.getByRole('separator', { name: '疑似Cとアセンブリの境目' });
    const pane = page.locator('.ui-asm-pane');
    const start = await pane.boundingBox();
    const y = start.y + 200;
    await page.mouse.move(start.x - 1, y);
    await page.mouse.down();
    await page.mouse.move(start.x - 41, y, { steps: 4 });
    await page.mouse.move(start.x - 81, y, { steps: 4 });
    await page.mouse.up();
    const wide = await pane.boundingBox();
    assert.ok(Math.abs(wide.width - start.width - 80) <= 3, `${start.width} → ${wide.width}`);
    await divider.focus();
    await page.keyboard.press('ArrowRight');
    const stepped = await pane.boundingBox();
    assert.ok(Math.abs(wide.width - stepped.width - 16) <= 2);
    assert.equal(Number(await divider.getAttribute('aria-valuenow')), Math.round(stepped.width));
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('hexviewer.prefs.v1')).sideAssemblyWidth);
    assert.equal(stored, Math.round(stepped.width));
    await page.evaluate(() => window.__hexUi.router.navigate(`/function/${window.fn}/overview`));
    await page.locator('.ui-asm-pane').waitFor({ state: 'detached' });
    await page.evaluate(() => window.__hexUi.router.navigate(`/function/${window.fn}/pseudocode`));
    await page.locator(ROW).first().waitFor();
    assert.ok(Math.abs((await pane.boundingBox()).width - stepped.width) <= 1);
  });
  await check(`${name}: putting the assembly away leaves the code in place, and the same button brings it back`, async () => {
    await scrollTo(page, CODE, 1500);
    // A long signature takes fewer lines in the wider pane: follow a line, not the offset.
    const [index, , , top] = (await visible(page, CODE, LINE)).rows[5];
    const stays = async (when) => { const y = (await page.locator(LINE).nth(index).boundingBox()).y; assert.ok(Math.abs(y - top) <= 1, `${when}: ${top} → ${y}`); };
    const close = page.getByRole('button', { name: 'アセンブリを隠す' });
    const at = await close.boundingBox();
    await close.click();
    await page.locator('.ui-asm-pane').waitFor({ state: 'detached' });
    const strip = page.getByRole('button', { name: 'アセンブリを横に表示' });
    const back = await strip.boundingBox();
    assert.ok(Math.abs(at.x + at.width / 2 - back.x - back.width / 2) <= 2 && Math.abs(at.y - back.y) <= 1, JSON.stringify([at, back]));
    await stays('put away');
    await strip.click();
    await page.locator(ROW).first().waitFor();
    await page.waitForTimeout(300);
    await stays('brought back');
  });
  await check(`${name}: no page errors`, async () => assert.deepEqual(errors, []));
  await close();
}

{
  const { page, errors, close } = await open(393, 852);
  await check('phone: REG-PRESS-STILL: pressed lines stay, and the row that answers keeps its height', async () => {
    const inspector = () => page.locator('.nt-inspector').boundingBox();
    await page.locator('.nt-inspector .nt-ins-note').filter({ hasText: '行を押すと' }).waitFor();
    // REG-HUD-LEAVES: the finished analysis line below goes after 2 s and the pane slides to its place; it is
    // measured where it comes to rest.
    await page.waitForFunction(() => document.querySelector('.auto-hud')?.hidden !== false && !document.querySelector('.nt-inspector')?.getAnimations().length);
    const foot = await inspector();
    for (const top of [0, 900, 2800, 99999]) {
      await scrollTo(page, CODE, top);
      const seen = await visible(page, CODE, LINE);
      for (const part of [0.1, 0.5, 1]) {
        const [index, x, y, before] = seen.rows[Math.round((seen.rows.length - 1) * part)];
        await page.mouse.click(x, y);
        await settled(page);
        const after = await page.locator(LINE).nth(index).evaluate(n => [n.getBoundingClientRect().y, n.classList.contains('selected')]);
        assert.deepEqual([Math.round(after[0]), after[1]], [Math.round(before), true], `line ${index} at ${top}`);
        assert.deepEqual(await inspector(), foot);
        const words = await answer(page);
        await page.locator('.nt-inspector .nt-ins-note').filter({ hasText: words }).waitFor();
      }
    }
  });
  await check('phone: no page errors', async () => assert.deepEqual(errors, []));
  await close();
}
await browser.close();
server.close();
if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
