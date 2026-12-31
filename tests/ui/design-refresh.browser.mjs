/*
 * REG-UI-DESIGN: the screens as a beginner meets them, in a real browser.
 * Each check failed on the previous design.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isPhone, openSourceList, openTitleMenu, shownTitle, titleItem } from './phone-shell.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm' };
let failures = 0;
async function check(name, run) {
  try { await run(); console.log(`ok    ${name}`); }
  catch (error) { failures++; console.log(`FAIL  ${name} — ${String(error.message).split('\n')[0]}`); }
}
async function loadPlaywright() {
  const unwrap = (m) => (m?.chromium ? m : m?.default?.chromium ? m.default : null);
  try { const got = unwrap(await import('playwright')); if (got) return got; } catch { /* fall through */ }
  const cache = path.join(process.env.HOME || '', '.npm', '_npx');
  if (!fs.existsSync(cache)) return null;
  for (const dir of fs.readdirSync(cache)) {
    const candidate = path.join(cache, dir, 'node_modules', 'playwright', 'index.js');
    if (!fs.existsSync(candidate)) continue;
    try { const got = unwrap(await import(pathToFileURL(candidate).href)); if (got) return got; } catch { /* continue */ }
  }
  return null;
}
const server = http.createServer((req, res) => {
  const file = path.resolve(ROOT, decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html');
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const pw = await loadPlaywright();
if (!pw) {
  console.log('FAIL  playwright is required for the design checks');
  failures++;
} else {
  const browser = await pw.chromium.launch({ args: ['--no-sandbox'] });
  try {
    // REG-UI-NOTE: a cancelled pointer must not swallow the next keyboard
    // activation; disclosure geometry and the text-only description stay valid.
    await check('note disclosure: cancellation, visible viewport, description and fallback dismissal', async () => {
      const fixture = await browser.newPage({ viewport: {width:800,height:600}, hasTouch:true });
      try {
        const url = `http://127.0.0.1:${server.address().port}/note-disclosure-test`;
        const setup = async (fallback) => {
          await fixture.route(url, route => route.fulfill({contentType:'text/html',body:
            '<link rel="stylesheet" href="/css/touch.css"><style>body{margin:0;height:2000px}#host{position:absolute;left:240px;top:540px}</style><button id="outside">Outside</button><div id="host" class="sheet"></div>'}));
          await fixture.goto(url);
          await fixture.unroute(url);
          await fixture.evaluate(async fallback => {
            if (fallback) Object.defineProperty(HTMLElement.prototype, 'showPopover', {value:undefined, configurable:true});
            window.sheetEscapes = 0;
            document.addEventListener('keydown', event => {
              if (event.key === 'Escape') {
                window.sheetEscapes++;
                event.preventDefault();
                event.stopPropagation();
              }
            }, {capture:true});
            const { noteButton } = await import('/js/ui/primitives.js');
            const { rowGroup } = await import('/js/ui/setting-rows.js');
            const wrap = noteButton(['An explanatory note.', 'Second explanation.'], {label:'About this setting'});
            const extra = document.createElement('button');
            extra.textContent = 'History action';
            wrap.querySelector('.ui-note-popover').append(extra);
            document.getElementById('host').append(rowGroup('Settings group', [wrap]));
          }, fallback);
        };
        const button = fixture.locator('.ui-note-button');
        const opened = (value) => fixture.waitForFunction(value =>
          document.querySelector('.ui-note-button').getAttribute('aria-expanded') === value, value);
        await setup(false);
        await button.click();
        await opened('true');
        const cdp = await fixture.context().newCDPSession(fixture);
        const rect = await button.boundingBox();
        await cdp.send('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[{x:rect.x+rect.width/2,y:rect.y+rect.height/2}]});
        await cdp.send('Input.dispatchTouchEvent', {type:'touchCancel',touchPoints:[]});
        await fixture.keyboard.press('Escape');
        await opened('false');
        assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 0);
        await button.focus();
        await fixture.keyboard.press('Enter');
        await opened('true');
        await button.click();
        await opened('false');
        await button.click();
        await opened('true');
        const labels = await button.evaluate(el => ({
          control: document.getElementById(el.getAttribute('aria-controls')) === el.nextElementSibling,
          description: el.getAttribute('aria-describedby').split(' ').map(id => document.getElementById(id)?.textContent),
          group: document.getElementById(el.closest('section').getAttribute('aria-labelledby'))?.textContent,
        }));
        assert.deepEqual(labels, {control:true,description:['An explanatory note.','Second explanation.'],group:'Settings group'});
        const dynamicDescription = await fixture.evaluate(async () => {
          const { noteButton } = await import('/js/ui/primitives.js');
          const extra = noteButton(null);
          const label = extra.querySelector('button');
          const pop = extra.querySelector('.ui-note-popover');
          const p = document.createElement('p'), action = document.createElement('button');
          p.textContent = 'Late explanation';
          action.textContent = 'Do an action';
          pop.append(p, action);
          document.body.append(extra);
          await Promise.resolve();
          const value = document.getElementById(label.getAttribute('aria-describedby'))?.textContent;
          extra.remove();
          return value;
        });
        assert.equal(dynamicDescription, 'Late explanation');
        // #10283: UNKNOWN prepends the reasons after note creation. A later
        // interactive region must never become part of the description.
        const roleDescriptions = await fixture.evaluate(async () => {
          const { noteButton } = await import('/js/ui/primitives.js');
          const wrap = noteButton('Base classification');
          const button = wrap.querySelector('button'), pop = wrap.querySelector('.ui-note-popover');
          const reasons = document.createElement('div');
          reasons.className = 'ui-role-reasons';
          reasons.textContent = 'Signature hint. ';
          const score = document.createElement('span');
          score.textContent = 'Confidence 0%';
          reasons.append(score);
          document.body.append(wrap);
          const read = () => button.getAttribute('aria-describedby').split(' ').map(id => document.getElementById(id)?.textContent);
          pop.prepend(reasons);
          await Promise.resolve();
          const withScore = read();
          const action = document.createElement('button');
          action.textContent = 'Apply';
          reasons.append(action);
          await Promise.resolve();
          const withAction = read();
          action.remove();
          await Promise.resolve();
          reasons.setAttribute('role', 'button');
          await Promise.resolve();
          const asButton = read();
          wrap.remove();
          return { withScore, withAction, asButton };
        });
        assert.deepEqual(roleDescriptions, {
          withScore: ['Signature hint. Confidence 0%', 'Base classification'],
          withAction: ['Base classification'],
          asButton: ['Base classification'],
        });
        await cdp.send('Accessibility.enable');
        const ax = await cdp.send('Accessibility.getFullAXTree');
        assert.equal(ax.nodes.find(x => x.name?.value === 'About this setting')?.description?.value, 'An explanatory note. Second explanation.');
        const top = await fixture.locator('.ui-note-popover').evaluate(el=>el.getBoundingClientRect().top);
        await fixture.evaluate(()=>scrollBy(0,100));
        await fixture.waitForFunction(top=>document.querySelector('.ui-note-popover').getBoundingClientRect().top < top - 30, top);
        await fixture.setViewportSize({width:393,height:350});
        await fixture.waitForFunction(()=>{
          const r = document.querySelector('.ui-note-popover').getBoundingClientRect();
          return r.top >= 11 && r.left >= 11 && r.bottom <= innerHeight-11 && r.right <= innerWidth-11;
        });
        await fixture.keyboard.press('Escape');
        await opened('false');
        assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 0);
        await fixture.setViewportSize({width:800,height:600});
        await setup(true);
        await button.click();
        await opened('true');
        await fixture.keyboard.press('Escape');
        await opened('false');
        assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 0);
        await button.click();
        await opened('true');
        await fixture.locator('#outside').click();
        await opened('false');
        await fixture.keyboard.press('Escape');
        assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 1, 'Escape must reach sheet shortcuts after the note closes');
        // #10283: Escape belongs to the IME or a higher dialog before the note.
        for (const fallback of [false, true]) {
          await setup(fallback);
          await button.click();
          await opened('true');
          for (const init of [{isComposing:true}, {keyCode:229}]) {
            await button.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keydown',
              {key:'Escape', bubbles:true, cancelable:true, ...init})), init);
            assert.equal(await button.getAttribute('aria-expanded'), 'true', 'IME Escape closed the note');
          }
          assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 2, 'IME events must reach the document');
          await fixture.evaluate(() => {
            const dialog = document.createElement('div');
            dialog.setAttribute('role','dialog');
            dialog.setAttribute('aria-modal','true');
            const ok = document.createElement('button');
            ok.id = 'upper-ok';
            dialog.append(ok);
            document.body.append(dialog);
            // A dialog may be mounted now but focus only in the next frame.
            // Escape in that interval must already belong to the dialog.
            document.querySelector('.ui-note-button').dispatchEvent(
              new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
          });
          assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 3, 'dialog must receive Escape before its delayed focus');
          assert.equal(await button.getAttribute('aria-expanded'), 'true');
          await fixture.locator('#upper-ok').focus();
          await fixture.keyboard.press('Escape');
          assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 4, 'upper dialog must receive Escape');
          assert.equal(await button.getAttribute('aria-expanded'), 'true');
          // A nested foreground dialog can be rendered inside the popover, too.
          await fixture.evaluate(() => {
            const ok = document.getElementById('upper-ok');
            document.querySelector('.ui-note-popover').append(ok.parentElement);
            ok.focus();
          });
          await fixture.keyboard.press('Escape');
          assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 5, 'nested foreground dialog must receive Escape');
          assert.equal(await button.getAttribute('aria-expanded'), 'true');
          await fixture.evaluate(()=>document.getElementById('upper-ok').parentElement.remove());
          await button.focus();
          await fixture.keyboard.press('Escape');
          await opened('false');
          assert.equal(await fixture.evaluate(()=>window.sheetEscapes), 5, 'focused note must still own normal Escape');
        }
      } finally { await fixture.close(); }
    });
    // #10283: use the product's actual capture shortcut and alertDialog, not
    // just a test listener, to prove that Escape dismisses one layer at a time.
    await check('note, confirmation, and sheet: Escape order before and after deferred focus', async () => {
      for (const fallback of [false, true]) {
        const page = await browser.newPage({viewport:{width:390,height:844}});
        try {
          await page.goto(`http://127.0.0.1:${server.address().port}/`);
          await page.waitForFunction(()=>!!window.__hexUi);
          const open = async immediate => page.evaluate(async ({fallback,immediate}) => {
            if (fallback) Object.defineProperty(HTMLElement.prototype,'showPopover',{value:undefined,configurable:true});
            const {noteButton} = await import('/js/ui/primitives.js');
            const {Sheet,alertDialog} = await import('/js/ui.js');
            const sheet = new Sheet('Escape regression');
            sheet.body.append(noteButton('General help'));
            const note = sheet.body.querySelector('.ui-note-button');
            note.click();
            note.focus();
            alertDialog('Confirmation','Demo',{onCancel:()=>{window.noteDialogCancelled=true;}});
            if (immediate) note.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
          },{fallback,immediate});
          const state = () => page.evaluate(() => [
            !!document.querySelector('.sheet:not(.parked)'),
            !!document.querySelector('.ui-note-button[aria-expanded="true"]'),
            !!document.querySelector('.dialog'),
            !!window.noteDialogCancelled,
          ]);
          await open(true);
          assert.deepEqual(await state(), [true,true,false,true]);
          await page.keyboard.press('Escape');
          assert.deepEqual(await state(), [true,false,false,true]);
          await page.keyboard.press('Escape');
          assert.deepEqual(await state(), [false,false,false,true]);
          await page.evaluate(()=>{window.noteDialogCancelled=false;});
          await open(false);
          await page.waitForFunction(()=>!!document.activeElement.closest('.dialog'));
          await page.keyboard.press('Escape');
          assert.deepEqual(await state(), [true,true,false,true]);
          await page.keyboard.press('Escape');
          assert.deepEqual(await state(), [true,false,false,true]);
          await page.keyboard.press('Escape');
          assert.deepEqual(await state(), [false,false,false,true]);
        } finally { await page.close(); }
      }
    });
    // #10172: exercise the scroll owner and initial focus in a real layout.
    const review = await browser.newPage({ viewport: { width: 1200, height: 800 }, colorScheme: 'dark', locale: 'en-US' });
    try {
      await review.goto(`http://127.0.0.1:${server.address().port}/`);
      await review.waitForFunction(() => !!window.__hexUi);
      await check('#10172: welcome focus contrasts with its dark fill', async () => {
        await review.keyboard.press('Tab');
        const button = review.locator('#btn-open-welcome');
        await button.focus();
        const ring = await button.evaluate(el => {
          const s = getComputedStyle(el);
          return [el.matches(':focus-visible'), s.outlineStyle, s.outlineColor, s.backgroundColor];
        });
        assert.equal(ring[0], true);
        assert.notEqual(ring[1], 'none');
        assert.notEqual(ring[2], ring[3]);
      });
      // REG-SHELL-INTERACTIONS: ordinary UI only; no analysis fixture needed.
      await check('context menu: arrows skip separators/disabled items; Tab at the edge dismisses', async () => {
        await review.evaluate(async () => {
          const { menu } = await import('/js/ui.js');
          const anchor = document.createElement('button');
          anchor.id = 'reg-kbd-anchor';
          anchor.style.cssText = 'position:fixed;left:8px;top:8px';
          document.body.append(anchor);
          anchor.focus();
          menu([{label: 'First', action() {}}, '-', {label: 'Off', disabled: true, action() {}},
            {header: 'Section'}, {label: 'Last', checked: true, action() {}}], 100, 100, anchor);
        });
        const focusText = () => review.evaluate(() => document.activeElement?.textContent);
        await review.waitForFunction(() => document.activeElement?.textContent === 'First');
        for (const [key, expected] of [['ArrowDown', '✓Last'], ['ArrowDown', 'First'], ['End', '✓Last'],
          ['Home', 'First'], ['ArrowUp', '✓Last']]) {
          await review.keyboard.press(key);
          assert.equal(await focusText(), expected, key);
        }
        await review.keyboard.press('Home');
        await review.keyboard.press('Shift+Tab');
        assert.equal(await review.getByRole('menu').count(), 0);
        await review.evaluate(() => document.getElementById('reg-kbd-anchor')?.remove());
      });
      await check('context menu: pending initial focus does not undo an early keypress', async () => {
        const focus = await review.evaluate(async () => {
          const { menu, closeMenu } = await import('/js/ui.js');
          const anchor = document.createElement('button');
          document.body.append(anchor);
          anchor.focus();
          // Delay only the menu's initial focus callback to reproduce an
          // early keyboard event deterministically, without timer races.
          const requestFrame = window.requestAnimationFrame;
          let pending;
          try {
            window.requestAnimationFrame = callback => { pending = callback; return 1; };
            menu([{label: 'First', action() {}}, {label: 'Last', action() {}}], 100, 100, anchor);
          } finally {
            window.requestAnimationFrame = requestFrame;
          }
          try {
            document.dispatchEvent(new KeyboardEvent('keydown', {key: 'End', bubbles: true, cancelable: true}));
            const chosen = document.activeElement?.textContent;
            pending(performance.now());
            return [chosen, document.activeElement?.textContent];
          } finally {
            closeMenu();
            anchor.remove();
          }
        });
        assert.deepEqual(focus, ['Last', 'Last']);
      });
      await check('duplicate confirmations never grant two operations or strand the later caller', async () => {
        const outcomes = await review.evaluate(async () => {
          const { alertDialog } = await import('/js/ui.js');
          const ask = (op) => new Promise(resolve => {
            alertDialog('Review item', 'Same text', {
              confirmLabel: 'Allow', cancelLabel: 'Cancel',
              onConfirm: () => resolve(op + ':yes'), onCancel: () => resolve(op + ':no'),
            });
          });
          const again = async (accept) => {
            const first = ask('first'), second = ask('second');
            const ds = document.querySelectorAll('#overlays [role="alertdialog"]');
            const actions = ds[0].querySelectorAll('button');
            actions[accept ? actions.length - 1 : 0].click();
            return [ds.length, ...await Promise.race([Promise.all([first, second]), new Promise(r => setTimeout(() => r(['pending']), 100))])];
          };
          const ok = await again(true), cancel = await again(false);
          const notice = alertDialog('Review item', 'Same text');
          const sameNotice = alertDialog('Review item', 'Same text');
          const explicit = ask('confirm');
          const dialogs = document.querySelectorAll('#overlays [role="alertdialog"]');
          dialogs[dialogs.length - 1].querySelector('button').click();
          const distinct = [notice === sameNotice, dialogs.length, await Promise.race([explicit, new Promise(r => setTimeout(() => r('pending'), 100))])];
          if (notice.isConnected) notice.querySelector('button').click();
          return [ok, cancel, distinct];
        });
        assert.deepEqual(outcomes, [[1, 'first:yes', 'second:no'], [1, 'first:no', 'second:no'], [true, 2, 'confirm:no']]);
      });
      await check('settings About names and describes the alert to assistive technology', async () => {
        await review.evaluate(() => window.__hexUi.router.navigate('/settings'));
        await review.locator('.ui-about-version').click();
        const named = review.getByRole('alertdialog', { name: /App information|アプリ情報/ });
        assert.equal(await named.count(), 1);
        const description = await named.evaluate(dialog => {
          return document.getElementById(dialog.getAttribute('aria-describedby'))?.textContent?.trim();
        });
        assert.ok(description, 'dialog must reference a nonempty description');
        assert.equal(description, await named.locator('p').textContent());
        await review.keyboard.press('Escape');
        await review.evaluate(() => window.__hexUi.router.navigate('/code'));
      });
      await check('phone title is interactive only where it has a menu; semantics track route and width', async () => {
        await review.setViewportSize({width:390, height:820});
        try {
          for (const [route, screen, active] of [['/settings', 'settings', false], ['/results', 'results', false],
            ['/explorer/functions', 'explorer', false], ['/code', 'code', true]]) {
            await review.evaluate(r => window.__hexUi.router.navigate(r), route);
            await review.waitForFunction(s => document.querySelector('#app')?.dataset.at === s, screen);
            const title = review.locator('.nt-title');
            assert.equal(await title.getAttribute('role'), active ? 'button' : null, route);
            assert.equal(await title.getAttribute('tabindex'), active ? '0' : null, route);
            assert.equal(await title.getAttribute('aria-haspopup'), active ? 'menu' : null, route);
          }
        } finally { await review.setViewportSize({width:1200,height:800}); }
        await review.waitForFunction(() => document.querySelector('.nt-title')?.getAttribute('aria-hidden') === 'true');
        assert.equal(await review.locator('.nt-title').getAttribute('role'), null);
      });
      // END-REG-SHELL-INTERACTIONS
      await check('#10172: the map follows Hex language while the host stays English', async () => {
        const titles = await review.evaluate(async () => {
          const { createFileMap } = await import('/js/ui/file-map.js');
          const { setLang, lang } = await import('/js/i18n.js');
          const previous = window.__HEX_UI_ROOT__, original = lang();
          const privateRoot = document.createElement('div');
          window.__HEX_UI_ROOT__ = privateRoot;
          setLang('ja');
          const map = createFileMap({ starts: () => null });
          try {
            const first = map.root.title;
            setLang('en');
            document.dispatchEvent(new CustomEvent('hex:language-changed'));
            return [document.documentElement.lang, first, map.root.title];
          } finally {
            map.destroy();
            window.__HEX_UI_ROOT__ = previous;
            setLang(original);
          }
        });
        assert.equal(titles[0], 'en');
        assert.match(titles[1], /関数/);
        assert.match(titles[2], /Function/);
      });
      await check('a map that temporarily becomes empty clears the stationary tooltip', async () => {
        const snapshots = await review.evaluate(async () => {
          const { createFileMap } = await import('/js/ui/file-map.js');
          let starts = [0n];
          let region = { vmAddr:0n, size:100n };
          const map = createFileMap({
            starts: () => starts,
            region: () => region,
            nameAt: () => 'Synthetic region',
            currentFunction: () => null,
            bookmarks: () => [],
            open: () => {},
          });
          map.root.style.cssText = 'display:block!important;position:fixed;width:160px;height:12px;left:0;top:0';
          document.body.append(map.root);
          const snapshot = () => [map.root.title, map.root.dataset.location ?? ''];
          const hover = () => {
            const box = map.root.getBoundingClientRect();
            map.root.dispatchEvent(new MouseEvent('pointermove', { clientX:box.left + box.width / 2 }));
            return snapshot();
          };
          try {
            map.setVisible(true);
            const initial = hover();
            map.draw();
            const unchanged = snapshot();
            starts = [];
            map.draw();
            const empty = snapshot();
            starts = [0n];
            map.draw();
            const restored = hover();
            starts = [100n];
            map.draw();
            const allGap = snapshot();
            starts = [0n];
            map.draw();
            hover();
            region = { vmAddr:0n, size:0n };
            map.draw();
            const zeroArea = snapshot();
            region = { vmAddr:0n, size:100n };
            map.draw();
            hover();
            region = null;
            map.draw();
            return [initial, unchanged, empty, restored, allGap, zeroArea, snapshot()];
          } finally {
            map.destroy();
          }
        });
        const [initial, unchanged, empty, restored, allGap, zeroArea, missing] = snapshots;
        assert.match(initial[0], /Synthetic region/);
        assert.ok(initial[1]);
        assert.deepEqual(unchanged, initial);
        assert.doesNotMatch(empty[0], /Synthetic region/);
        assert.equal(empty[1], '');
        assert.match(restored[0], /Synthetic region/);
        assert.ok(restored[1]);
        for (const snapshot of [allGap, zeroArea, missing]) {
          assert.doesNotMatch(snapshot[0], /Synthetic region/);
          assert.equal(snapshot[1], '');
        }
      });
      await check('#10172: legacy code scrolls the sheet and short workspace code leaves it still', async () => {
        const positions = await review.evaluate(async () => {
          const { createDecompilerProvenanceView } = await import('/js/ui/decompiler-provenance.js');
          const lines = Array.from({ length: 70 }, (_, i) => ({ kind:'stmt', indent:1, text:'x = ' + i + ';', source:{ addresses:[BigInt(1000 + i)] } }));
          const sheet = document.createElement('div');
          sheet.className = 'sheet-body';
          sheet.style.cssText = 'position:fixed;inset:0;height:150px;overflow:auto';
          document.body.append(sheet);
          const abort = new AbortController();
          try {
            const view = createDecompilerProvenanceView({ snapshotId:'sheet', value:{ lines } }, { signal:abort.signal });
            sheet.append(view.root);
            view.code.style.cssText = 'height:auto;max-height:none;overflow:hidden';
            const rows = view.code.querySelectorAll('.ui-pseudocode-line');
            // REG-PRESS-STILL (function-press-sync.browser.mjs): a press
            // scrolled the text away under the finger. It leaves the sheet
            // still now; a line looked up from elsewhere is still brought in.
            rows[60].click();
            const pressed = sheet.scrollTop;
            view.lookupAddress(1060n);
            const legacy = sheet.scrollTop;
            sheet.classList.add('ui-workspace-content');
            sheet.scrollTop = 0;
            view.lookupAddress(1055n);
            return [legacy, sheet.scrollTop, pressed];
          } finally { abort.abort(); sheet.remove(); }
        });
        assert.ok(positions[0] > 0);
        assert.equal(positions[1], 0);
        assert.equal(positions[2], 0);
      });
      await review.evaluate(() => window.__app.openSample());
      await check('#10172: desktop recovery focuses a visible control inside the dialog', async () => {
        assert.equal(await review.evaluate(() => {
          const bridge = window.__app.v6;
          const { view } = bridge.openManualRecoveryPopover();
          try { return view.element.contains(document.activeElement) && document.activeElement.getClientRects().length > 0; }
          finally { bridge.closeActivePopover(); }
        }), true);
      });
      await check('#10172: settings reopens the guide immediately with a file open', async () => {
        await review.evaluate(() => window.__hexUi.router.navigate('/settings'));
        await review.getByRole('button', { name:'Show onboarding again' }).click();
        await review.locator('.welcome-sheet .guide').waitFor({ timeout: 4000 });
      });
    } finally { await review.close(); }
    await check('REG-UI-SEARCH-WIDTH: both search hints fit in English at 320px', async () => {
      const page = await browser.newPage({ viewport: { width: 320, height: 667 }, locale: 'en-US', hasTouch: true });
      try {
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await page.waitForFunction(() => !!window.__hexUi);
        await page.locator('#btn-guide').click();
        const guide = page.locator('#overlays .guide');
        await guide.waitFor();
        assert.match(await guide.locator('.doc-p').innerText(), /book icon/);
        await page.locator('#overlays .sheet-done').last().click();
        await guide.waitFor({ state: 'detached' });
        await page.evaluate(async () => { await window.__app.openSample(); window.__hexUi.router.navigate('/explorer/functions'); });
        await page.locator('.ui-explorer-controls input').waitFor();
        const measured = await page.evaluate(() => {
          const ctx = document.createElement('canvas').getContext('2d');
          return ['.ui-global-command', '.ui-explorer-controls input'].map(selector => {
            const field = document.querySelector(selector);
            // On a phone the toolbar search is an icon that opens into the field.
            field.focus();
            const style = getComputedStyle(field);
            ctx.font = style.fontSize + ' ' + style.fontFamily;
            return { label: field.getAttribute('aria-label'), text: field.placeholder, width: ctx.measureText(field.placeholder).width,
              available: field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
          });
        });
        for (const item of measured) assert.ok(item.label && item.text && item.width <= item.available + 1, JSON.stringify(item));
      } finally { await page.close(); }
    });
    for (const [name, width, height] of [['phone', 393, 852], ['landscape', 844, 390], ['desktop', 1440, 900]]) {
      // The shortcut persistence check opens two real tabs in one storage origin.
      // browser.newPage() creates a single-page-owned context, not a shareable one.
      const viewportContext = await browser.newContext({ viewport: { width, height }, locale: 'ja-JP', hasTouch: width < 900 });
      const page = await viewportContext.newPage();
      // #10172: exercise the 25/120 ms search debounces under a controlled
      // clock. A timeout on the host says nothing about a busy page's timers.
      await page.clock.install();
      page.setDefaultTimeout(8000);
      const afterPaint = () => page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const go = (route) => page.evaluate((r) => window.__hexUi.router.navigate(r), route);
      // #10172: delay the optional assistant module until after the shell is usable.
      // The first tap must work without a second launcher or a navigation shift.
      let releaseAssistant;
      if (name === 'phone') {
        const gate = new Promise(resolve => { releaseAssistant = resolve; });
        await page.route('**/ai/ui/assistant.js', async route => { await gate; await route.continue(); });
      }
      await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil:'domcontentloaded' });
      await page.waitForFunction(() => !!window.__hexUi);
      if (name === 'phone') await check('REG-UI-10172-EARLY-TAP: assistant is available during startup', async () => {
        const launcher = page.locator('#ai-launcher');
        try {
          assert.equal(await launcher.getAttribute('aria-controls'), null);
          await openSourceList(page);
          await launcher.tap();
          assert.equal(await launcher.getAttribute('aria-busy'), 'true');
        } finally { releaseAssistant(); }
        await page.locator('.ai-panel-head').waitFor();
        assert.equal(await launcher.count(), 1);
        assert.equal(await launcher.getAttribute('aria-controls'), 'ai-panel');
        assert.equal(await page.locator('#ai-panel').count(), 1);
        await page.locator('.ai-panel-head > :last-child').click();
      });
      const done = page.locator('#overlays .sheet:not(.parked) .sheet-done');
      await check(`${name}: REG-UI-GUIDE-ON-DEMAND: open stays available until the guide is requested`, async () => {
        await page.waitForLoadState('load');
        await page.locator('#btn-open-welcome').waitFor();
        assert.equal(await page.evaluate(() => window.__app._welcomeTimer == null), true);
        await page.clock.runFor(301);
        assert.equal(await done.count(), 0);
        await page.locator('#btn-guide').click();
        await page.locator('#overlays .guide-nav').waitFor();
      });
      if (await done.count()) {
        await done.last().click();
        await done.first().waitFor({ state: 'detached' });
      }

      await check(`${name}: REG-UI-DESIGN-WELCOME: title and both actions are visible at once`, async () => {
        // REG-UI-CHROME-CONTEXT: keep the empty file label once, even on a phone without a sidebar.
        const placeholder = name === 'desktop' ? '#tb-name' : '.nt-title-name';
        assert.equal(await page.locator(placeholder).innerText(), 'ファイル未選択');
        if (name === 'desktop') assert.equal(await page.locator('.nt-title-name').innerText(), '');
        const boxes = await page.evaluate(() => {
          const top = Math.max(...[...document.querySelectorAll('.ui-context-bar, #toolbar, header')].map((n) => n.getBoundingClientRect()).filter((r) => r.top < 120 && r.height < 120).map((r) => r.bottom), 0);
          return ['.empty-title', '.empty .btn-primary', '.empty .btn-secondary'].map((s) => {
            const r = document.querySelector(s).getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { s, top, y: r.top, bottom: r.bottom, visible: !!hit?.closest(s) };
          });
        });
        for (const box of boxes) assert.ok(box.visible && box.y >= 0 && box.bottom <= height, JSON.stringify(box));
        assert.ok(await page.locator('.empty .empty-mark').count() === 1, 'the welcome screen carries the mark');
      });

      await check(`${name}: REG-UI-DESIGN-NOFILE: 調べる without a file offers only the way to start`, async () => {
        await go('/investigate');
        const screen = page.locator('.ui-screen[data-screen="investigate"]');
        await screen.locator('.ui-state').first().waitFor();
        assert.equal(await screen.locator('input').count(), 0, 'no search box that cannot work yet');
        assert.ok(await screen.getByRole('button', { name: 'サンプルで試す' }).count() >= 1);
      });

      await check(`${name}: REG-UI-DESIGN-MENU: ••• without a file lists only what works`, async () => {
        await page.locator('.ui-more-button').click();
        const menu = page.locator('.menu');
        await menu.waitFor();
        const text = await menu.innerText();
        assert.ok(!/レポートを書き出す|クラスツリー/.test(text), text.replace(/\n/g, ' '));
        assert.ok(/設定/.test(text) && /ヘルプ/.test(text));
        assert.ok(await menu.locator('svg.menu-icon, .menu-icon svg').count() >= 3, 'items have icons');
        await page.keyboard.press('Escape');
      });

      await check(`${name}: REG-UI-DESIGN-SETTINGS: choices are one-tap segments with a single selected option`, async () => {
        await go('/settings');
        const groups = page.locator('.ui-screen[data-screen="settings"] .ui-segment[role="radiogroup"]');
        await groups.first().waitFor();
        assert.ok(await groups.count() >= 4);
        for (const group of await groups.all()) {
          assert.ok(await group.getAttribute('aria-label') || await group.getAttribute('aria-labelledby'));
          assert.equal(await group.locator('[role="radio"][aria-checked="true"]').count(), 1);
          if (width < 900) for (const box of await group.locator('[role="radio"]').evaluateAll((all) => all.map((n) => n.getBoundingClientRect().height))) assert.ok(box >= 43.5, `touch target ${box}`);
        }
      });

      if (name === 'phone') {
        await check('REG-UI-PREOPEN: tools that need a file offer a way to open one first', async () => {
          for (const route of ['/advanced', '/explorer/functions', '/explorer/strings']) {
            await go(route);
            const screen = page.locator('.ui-screen:visible');
            assert.equal(await screen.getByRole('button', { name: 'サンプルで試す' }).count(), 1, route);
            assert.equal(await screen.locator('input, select, .ui-list-row').count(), 0, route);
          }
        });
        await check('REG-UI-GLOSSARY-IME: conversion leaves the terms intact until confirmed', async () => {
          await go('/learn?mode=glossary');
          const field = page.locator('[data-screen=learn]').getByRole('searchbox');
          const rows = page.locator('[data-screen="learn"] .ui-list-row');
          const before = await rows.count();
          assert.ok(before > 1);
          await field.evaluate(input => {
            input.dispatchEvent(new CompositionEvent('compositionstart'));
            input.value = '未確定の入力';
            input.dispatchEvent(new InputEvent('input', { isComposing: true }));
          });
          await page.clock.runFor(121);
          await afterPaint();
          assert.equal(await rows.count(), before);
          await field.evaluate(input => {
            input.value = 'レジスタ';
            input.dispatchEvent(new CompositionEvent('compositionend'));
          });
          await page.waitForFunction(n => {
            const rows = document.querySelectorAll('[data-screen="learn"] .ui-list-row');
            return rows.length > 0 && rows.length < n && [...rows].some(row => row.textContent.includes('レジスタ'));
          }, before);
        });
      }

      if (name === 'desktop') await check('REG-NAV-KEYS: remap, reload, input ownership and restore', async () => {
        await go('/settings');
        const field = page.locator('select[data-nav-key=help]');
        await field.selectOption('h');
        await page.getByText('ヘルプ / ショートカット: H', { exact:true }).waitFor();
        assert.ok(await page.locator('select[data-nav-key=settings] option[value=h]').isDisabled());
        await page.reload();
        await field.waitFor();
        assert.equal(await field.inputValue(), 'h');
        const fire = flags => page.evaluate(init => {
          const event = new KeyboardEvent('keydown', { key:'h', bubbles:true, cancelable:true, ...init });
          return document.body.dispatchEvent(event);
        }, flags);
        await page.evaluate(() => {
          window.__navStorageWrite = Storage.prototype.setItem;
          window.__navStorageAttempts = 0;
          Storage.prototype.setItem = () => { window.__navStorageAttempts++; throw new DOMException('Quota', 'QuotaExceededError'); };
        });
        try {
          await field.selectOption('k');
          await page.getByText('キー設定を保存できませんでした。変更前の割り当てを使用します。').waitFor();
          assert.equal(await field.inputValue(), 'h', 'storage failure retains the active binding');
          await page.getByRole('button', { name:'キーを既定に戻す' }).click();
          await page.waitForFunction(() => window.__navStorageAttempts >= 2);
          assert.equal(await field.inputValue(), 'h');
          assert.ok(await page.getByText('キー設定を保存できませんでした。変更前の割り当てを使用します。').isVisible());
        } finally {
          await page.evaluate(() => { Storage.prototype.setItem = window.__navStorageWrite; delete window.__navStorageWrite; delete window.__navStorageAttempts; });
        }
        await field.focus();
        await page.keyboard.press('h');
        assert.ok(await field.isVisible(), 'typing into a select must not navigate');
        assert.equal(await fire({ isComposing:true }), true);
        assert.equal(await fire({ key:'?', shiftKey:true }), true, 'old binding released');
        await page.evaluate(() => document.activeElement?.blur());
        await page.keyboard.press('h');
        const help = page.locator('[data-screen=help]');
        await help.waitFor();
        assert.equal(await help.locator('.ui-shortcut').filter({ hasText:'ヘルプ / ショートカット' }).locator('kbd').innerText(), 'H');
        await go('/settings');
        await page.getByRole('button', { name:'キーを既定に戻す' }).click();
        await page.getByText('キーを既定に戻しました。', { exact:true }).waitFor();
        assert.equal(await field.inputValue(), 'default');
        assert.equal(await page.locator('select[data-nav-key=settings] option[value=h]').isDisabled(), false);
        assert.equal(await fire({ key:'h' }), true);
        assert.equal(await fire({ key:'?', shiftKey:true }), false);
        await help.waitFor();
      });
      if (name === 'desktop') await check('REG-NAV-KEYS: cross-tab merge, live collision, rerender while saving', async () => {
        await go('/settings');
        const other = await page.context().newPage();
        const field = (tab, id) => tab.locator('select[data-nav-key=' + id + ']');
        const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('hexviewer.prefs.v1')).navigationKeys || {});
        const theme = await page.evaluate(() => window.__app.store.get('theme') || 'system');
        const chooseTheme = key => page.locator('[data-setting-group=theme]').getByRole('radio', {
          name: { light:'ライト', dark:'ダーク', system:'端末に合わせる' }[key], exact:true,
        });
        try {
          await other.goto(new URL('/#/settings', page.url()).href);
          await field(other, 'settings').waitFor();
          // Hold the same-origin lock in the other tab. This creates a
          // deterministic pending write without arbitrary sleeps.
          await other.evaluate(() => {
            navigator.locks.request('hexviewer.navigation-keys.v1', () => new Promise(resolve => { window.__keyUnlock = resolve; }));
          });
          await other.waitForFunction(() => !!window.__keyUnlock);
          await field(page, 'help').selectOption('h');
          await page.waitForFunction(async () => (await navigator.locks.query()).pending.some(l => l.name === 'hexviewer.navigation-keys.v1'));
          await chooseTheme(theme === 'light' ? 'dark' : 'light').click();
          const checkedTheme = page.locator('[data-setting-group=theme] [aria-checked=true]');
          await checkedTheme.focus();
          assert.equal(await field(page, 'help').inputValue(), 'default');
          await other.evaluate(() => window.__keyUnlock());
          await page.getByText('ヘルプ / ショートカット: H', { exact:true }).waitFor();
          assert.equal(await field(page, 'help').inputValue(), 'h');
          assert.equal(await checkedTheme.evaluate(node => document.activeElement === node), true);
          await field(other, 'settings').selectOption('h');
          await other.getByText('このキーは使用できません。', { exact:true }).waitFor();
          assert.deepEqual(await stored(), {help:'h'});
          assert.equal(await field(other, 'help').inputValue(), 'h');
          await field(other, 'settings').selectOption('j');
          await other.getByText('設定: J', { exact:true }).waitFor();
          assert.deepEqual(await stored(), {help:'h', settings:'j'});
        } finally {
          await other.evaluate(() => window.__keyUnlock?.()).catch(() => {});
          await other.close();
          await page.getByRole('button', { name:'キーを既定に戻す' }).click();
          await page.getByText('キーを既定に戻しました。', { exact:true }).waitFor();
          await chooseTheme(theme).click();
        }
      });
      await page.evaluate(() => window.__app.openSample());
      await page.waitForFunction(() => !!window.__app.store.get('fileInfo'));
      const fn = await page.evaluate(async () => { const a = window.__app; await a.symbolsReady; await a.ensureFunctions(a.codeRegion()); return a.symbols.functionList(a.codeRegion(), 20).find((f) => /sum_to/.test(f.name)).addr.toString(); });

      if (name === 'desktop') await check('REG-UI-CHROME-CONTEXT: labels and import conditions', async () => {
        await go('/help');
        const keys = page.locator('.ui-shortcuts dt');
        assert.ok((await keys.allTextContents()).includes('アセンブリ / 疑似C 切替'));
        await go('/learn');
        assert.equal(await page.locator('.nt-text-title strong').innerText(), 'CPU の基本');
        await go('/advanced');
        const advanced = page.locator('[data-screen="advanced"]');
        assert.ok(await advanced.getByText('変更点（.json）', { exact: true }).isVisible());
        assert.ok(await advanced.getByText('現在の変更点をファイルの内容で置き換えます。').isVisible());
        // REG-ENTRY-POINTS (tests/ui/entry-points.test.mjs): importing a project is
        // in the ⋯ menu only. That it needs the same file is said when it is
        // another one, not as a standing line under the row.
        assert.equal(await advanced.getByText('プロジェクトを読み込む').count(), 0);
        const refused = await page.evaluate(async () => (await import('/js/project/errors.js')).formatProjectError({ code: 'HEX_PROJECT_BINARY_MISMATCH' }, 'ja'));
        assert.match(refused, /バイナリ/);
      });

      await check(`${name}: REG-UI-CHROME-CONTEXT: address stays in the jump control`, async () => {
        await go('/code/' + fn);
        await page.locator('.nt-title-name').filter({ hasText: '_sum_to' }).waitFor();
        if (name === 'desktop') {
          assert.equal(await page.locator('.nt-title-sub').innerText(), '');
          assert.equal(BigInt(await page.locator('#addr-cur').innerText()), BigInt(fn));
          assert.ok(await page.locator('.addr-fn').isVisible());
        } else {
          assert.equal(await page.locator('.nt-title-sub').innerText(), 'アセンブリ');
        }
      });

      await check(`${name}: REG-HEX-WORDS: one line groups editable words and keeps the selected address`, async () => {
        await go('/code/' + fn);
        await page.locator('#rows .row.sel .c-mn').first().waitFor();
        const selected = () => page.evaluate(() => {
          const v = window.__app.viewer;
          return v.rowAddress(v.selectedRow).toString();
        });
        const before = await selected();
        if (name === 'desktop') {
          await page.locator('.branch-gutter path:not([d=""])').first().waitFor({ state: 'attached' });
          assert.ok(await page.locator('#rows .jump-entry').count(), 'branch destinations are marked');
        }
        const showAs = async (mode) => {
          const seg = page.locator(`#mode-switch [data-mode=${mode}]`);
          if (!await isPhone(page)) { await seg.click(); return; }
          const label = (await seg.textContent()).trim();
          await openTitleMenu(page);
          await titleItem(page, label).click();
        };
        await showAs('hex');
        await page.waitForFunction(() => document.querySelector('#rows .row.sel .c-hex span'));
        const count = name === 'phone' ? 2 : 4;
        const { words, next, digits, letters, right, width, total, rulerOffsets } = await page.evaluate(n => {
          const rows = [...document.querySelectorAll('#rows .row')].filter(r => r.style.display !== 'none');
          const cells = rows.slice(0, n);
          const header = document.querySelector('.mode-hex-head');
          const rulerOffsets = cells.map((cell, i) => {
            const parent = i < 2 ? header.querySelector('.c-hex') : header;
            const rule = getComputedStyle(parent, i % 2 ? '::after' : '::before');
            return cell.querySelector('.c-hex').getBoundingClientRect().left
              - parent.getBoundingClientRect().left - parseFloat(rule.left);
          });
          return {
            rulerOffsets,
            words: cells.map(r => r.getBoundingClientRect().top),
            next: rows[n].getBoundingClientRect().top,
            digits: cells.map(r => r.querySelectorAll('.c-hex > span').length),
            letters: cells.map(r => r.querySelectorAll('.c-ascii > span').length),
            right: cells.at(-1).querySelector('.c-ascii').getBoundingClientRect().right,
            width: document.querySelector('#rows').getBoundingClientRect().right,
            total: document.getElementById('st-right').textContent,
          };
        }, count);
        assert.equal(new Set(words).size, 1);
        if (name !== 'landscape') assert.ok(rulerOffsets.every(d => Math.abs(d) < 1), JSON.stringify(rulerOffsets));
        assert.ok(next > words[0]);
        assert.deepEqual(digits, Array(count).fill(4));
        assert.deepEqual(letters, digits);
        assert.ok(right <= width + 1, `${right} > ${width}`);
        assert.equal(total.split('/').at(-1).trim(), String(Math.ceil(63 / count)));
        assert.equal(await selected(), before);
        await page.locator('#viewport').focus();
        await page.keyboard.press('ArrowDown');
        assert.equal(BigInt(await selected()), BigInt(before) + BigInt(4 * count));
        await page.keyboard.press('ArrowUp');
        await showAs('asm');
        await afterPaint();
        assert.equal(await selected(), before);
      });

      if (name === 'desktop') await check('#10172: focused investigation form has a visible ring in both themes', async () => {
        await go('/investigate');
        const field = page.locator('.ui-investigate-hero .ui-goal-form .ui-command-input');
        await field.waitFor();
        await afterPaint();
        for (const theme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme: theme });
          await field.focus();
          await afterPaint();
          const ratio = await field.evaluate(input => {
            const form = getComputedStyle(input.closest('form'));
            if (form.outlineStyle === 'none' || !parseFloat(form.outlineWidth)) return 0;
            const luminance = color => {
              const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(n => Number(n) / 255)
                .map(s => s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            const a = luminance(form.outlineColor), b = luminance(form.backgroundColor);
            return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          });
          assert.ok(ratio >= 3, `${theme} focus contrast ${ratio}`);
        }
        await page.emulateMedia({ colorScheme: 'light' });
      });

      // #10172 N2/N3: nested sheets inherited browser buttons and the note
      // forced both address values outside the narrow sheet.
      await check(`${name}: REG-UI-10172-SHEETS: address values fit and the trail returns to its parent`, async () => {
        const active = page.locator('.sheet:not(.parked)');
        await page.evaluate(async fn => {
          const { showAddressInfo } = await import('/js/panels-base.js');
          showAddressInfo(window.__app, BigInt(fn));
        }, fn);
        await active.locator('.kv-row.with-note').first().waitFor();
        const values = await active.locator('.kv-row.with-note .v').evaluateAll(nodes => nodes.map(v => {
          const r = v.getBoundingClientRect(), body = v.closest('.sheet-body').getBoundingClientRect();
          return /^0x/.test(v.textContent) && r.left >= body.left && r.right <= body.right && v.scrollWidth <= v.clientWidth + 1;
        }));
        assert.ok(values.length >= 2 && values.every(Boolean));
        await active.locator('.sheet-done').click();
        await page.evaluate(async () => (await import('/js/tools.js')).showPlugins(window.__app));
        await active.getByText('URL から読み込む', { exact:true }).click();
        const back = active.locator('.sheet-trail-link').first();
        await back.waitFor();
        assert.equal(await back.evaluate(button => getComputedStyle(button).borderTopWidth), '0px');
        await back.click();
        await active.getByText('URL から読み込む', { exact:true }).waitFor();
        await active.locator('.sheet-done').click();
      });

      // #10172, third review. A tall table must open on the facts, not on
      // the lookup keyboard. The button still fits beside a narrow input.
      await check(`${name}: REG-UI-10172-TABLE: table starts at the first row`, async () => {
        const sheet = page.locator('.sheet:not(.parked)');
        await page.evaluate(async () => {
          const { showDataTable } = await import('/js/panels-base.js');
          showDataTable(window.__app, {
            files: ['items.csv'], loader: 1n,
            best: { columns: 16, columnStride: 4, recordStride: 64, records: 400, offsetOf: i => i * 4 },
          });
        });
        try {
          await afterPaint();
          assert.equal(await sheet.evaluate(n => document.activeElement === n), true);
          assert.equal(await sheet.locator('.sheet-body').evaluate(n => n.scrollTop), 0);
          const lookup = sheet.locator('.table-lookup');
          assert.ok(await lookup.evaluate(n => n.scrollWidth <= n.clientWidth));
          const button = lookup.locator('button');
          assert.equal(await button.evaluate(n => {
            const range = document.createRange();
            range.selectNodeContents(n);
            return range.getClientRects().length;
          }), 1);
          await lookup.locator('input').fill('4');
          await button.click();
          assert.match(await sheet.innerText(), /0x0*C\b/i);
        } finally { await sheet.locator('.sheet-done').click(); }
      });

      if (name === 'phone') await check('REG-UI-10172-HEAD: the title stays centered without toolbar actions', async () => {
        const title = await shownTitle(page);
        await go(`/function/${fn}/overview`);
        await title.waitFor();
        await afterPaint();
        const y = (await title.boundingBox()).y;
        await page.evaluate(() => {
          const app = window.__app;
          const validate = app.validatedFunctionRange;
          window.restoreValidation = () => { app.validatedFunctionRange = validate; };
          app.validatedFunctionRange = () => ({ ok:false, reason:'unverified-function-range' });
        });
        try {
          await go(`/function/${fn}/pseudocode`);
          await page.getByText('関数境界を検証できません', { exact:true }).waitFor();
          await afterPaint();
          assert.ok(Math.abs((await title.boundingBox()).y - y) <= 1);
        } finally {
          await page.evaluate(() => { window.restoreValidation(); delete window.restoreValidation; });
        }
      });

      if (name === 'phone') await check('REG-UI-10172-WARNING: unsupported format remains readable in portrait', async () => {
        await go('/results');
        await page.locator('[data-screen="results"]').waitFor();
        const warning = page.locator('#integrity-banner');
        await page.evaluate(() => window.__app._renderIntegrityBanner({ warnings:['対応していない実行ファイル形式です。'] }));
        try {
          const text = warning.locator('.integrity-banner-body');
          await text.waitFor();
          assert.ok(await text.evaluate(n => n.scrollWidth <= n.clientWidth + 1 && n.scrollHeight <= n.clientHeight + 1));
          assert.equal(await warning.locator('button').evaluate(n => getComputedStyle(n).borderTopWidth), '0px');
        } finally { await warning.locator('button').click(); }
      });

      if (name === 'phone') await check('REG-DEVICE-WARNING: partial signature and fixups keep a compact, expandable warning', async () => {
        await page.setViewportSize({ width: 320, height: 568 });
        const warning = page.locator('#integrity-banner');
        const summary = warning.locator('summary');
        try {
          await page.evaluate(() => window.__app._renderIntegrityBanner({ warnings: [
            'code signature structure is partial; validity remains unknown',
            'chained-fixups: segment 2 chained page coverage exceeded the shared metadata budget',
            'additional warning',
          ] }));
          assert.match(await summary.innerText(), /署名は未確認.*一部のみ.*\+1/);
          assert.ok(await warning.evaluate(n => n.offsetHeight <= 46));
          assert.ok(await summary.evaluate(n => n.scrollWidth <= n.clientWidth + 1));
          await summary.press('Enter');
          const detail = warning.locator('.integrity-banner-detail');
          assert.match(await detail.innerText(), /partial.*chained-fixups.*additional warning/s);
          assert.ok(await detail.evaluate(n => n.clientHeight > 0 && n.clientHeight <= innerHeight * 0.31 && n.scrollWidth <= n.clientWidth + 1));
          await summary.press('Space');
          assert.ok(await detail.isHidden());
          await summary.click();
          await page.evaluate(() => {
            window.warningFile = { truncated: true, warnings: ['code signature structure is partial; validity remains unknown',
              'chained-fixups: chained import table is incomplete', 'chained-fixups: segment 2 uses unsupported pointer format 8'] };
            window.__app._renderIntegrityBanner(window.warningFile);
          });
          assert.match(await summary.innerText(), /不完全/);
          assert.ok(await detail.isHidden());
          await page.setViewportSize({ width: 480, height: 320 });
          assert.ok(await summary.evaluate(n => {
            const range = document.createRange();
            range.selectNodeContents(n);
            // Ellipsized text can produce two rectangles on the same line.
            return range.getBoundingClientRect().height <= parseFloat(getComputedStyle(n).lineHeight) * 1.5;
          }), 'REG-WARNING-READ: one line in landscape');
          await summary.click();
          assert.match(await detail.innerText(), /chained-fixups/);
          await warning.locator('.integrity-banner-close').click();
          assert.ok(await warning.isHidden());
          await page.evaluate(() => window.__app._renderIntegrityBanner(window.warningFile));
          assert.ok(await warning.isHidden(), 'REG-WARNING-READ: redraw must respect dismissal');
          await page.evaluate(() => {
            window.warningFile.warnings.push('New diagnostic');
            window.__app._renderIntegrityBanner(window.warningFile);
          });
          assert.ok(await warning.isVisible(), 'new warnings still appear');
          await warning.locator('.integrity-banner-close').click();
          await page.evaluate(() => {
            window.__app._renderIntegrityBanner({ ...window.warningFile });
            delete window.warningFile;
          });
          assert.ok(await warning.isVisible(), 'a new file gets its own warning');
        } finally {
          await page.evaluate(() => window.__app._renderIntegrityBanner(null));
          await page.setViewportSize({ width, height });
        }
      });

      if (name === 'phone') await check('REG-WARNING-ORIGINALS: grouped warnings keep original text available on demand', async () => {
        await page.setViewportSize({ width: 320, height: 568 });
        const warning = page.locator('#integrity-banner');
        const messages = Array.from({length:12}, (_, i) => `Ignored Mach-O initializer offset at 0x${(0x10+i).toString(16)} (raw 0x${(0x40+i).toString(16)}): fixture warning`);
        try {
          await page.evaluate(warnings => window.__app._renderIntegrityBanner({warnings}), messages);
          const summary = warning.locator('.integrity-banner-body > summary');
          await summary.press('Enter');
          const detail = warning.locator('.integrity-banner-detail');
          const grouped = detail.locator(':scope > p');
          assert.equal(await grouped.count(), 2, 'title and one grouped warning remain compact');
          assert.match(await grouped.last().innerText(), /11 件あります/);
          const originals = detail.locator('.integrity-banner-originals');
          const toggle = originals.locator(':scope > summary');
          const raw = originals.locator('pre');
          assert.ok(await raw.isHidden(), 'original warnings are collapsed by default');
          await toggle.press('Enter');
          assert.ok(await raw.isVisible());
          assert.equal(await raw.textContent(), messages.join('\n'));
          assert.ok(await toggle.evaluate(n => document.activeElement === n), 'native disclosure keeps keyboard focus');
          assert.ok(await detail.evaluate(n => n.clientHeight <= innerHeight * 0.31 && n.scrollHeight > n.clientHeight && n.scrollWidth <= n.clientWidth + 1), 'originals scroll inside the existing bounded disclosure');
          await toggle.press('Space');
          assert.ok(await raw.isHidden());
          assert.ok(await grouped.last().isVisible());
        } finally {
          await page.evaluate(() => window.__app._renderIntegrityBanner(null));
          await page.setViewportSize({ width, height });
        }
      });

      await check(`${name}: REG-UI-10172-PATCH: a change has a single preview`, async () => {
        await page.evaluate(async fn => {
          const { showPatchEditor } = await import('/js/tools.js');
          await showPatchEditor(window.__app, BigInt(fn), null, { seedText:'mov w0, #7' });
        }, fn);
        const editor = page.locator('.sheet').filter({ has:page.locator('.patch-src') });
        try {
          await editor.locator('.patch-row:not(.patch-row-head)').first().waitFor();
          const gutter = await editor.locator('.patch-src').evaluate(input =>
            input.getBoundingClientRect().left - input.closest('.sheet-body').getBoundingClientRect().left);
          assert.ok(gutter >= 12 && gutter <= 21, `#10172 N8: patch input inset ${gutter}`);
          assert.equal(await editor.locator('.patch-row-head').count(), 1);
          assert.equal(await editor.locator('.patch-row:not(.patch-row-head)').count(), 1);
        } finally { await editor.locator('.sheet-done').click(); }
      });

      await check(`${name}: REG-UI-10172-DIALOG: the editor opens on its field and keeps long names inside`, async () => {
        const result = await page.evaluate(() => {
          const wb = window.__app.v6;
          wb.openTypeEditPopover({ va: 0x2000n, name: '__Z14getIgnorePathsN4Napi3EnvENS_5ValueE', kind: 'local' });
          try {
            const root = document.querySelector('.hex-popover');
            const style = sel => getComputedStyle(root.querySelector(sel));
            return {
              field: document.activeElement.matches('.hex-type-edit-input'),
              fits: root.scrollWidth <= root.clientWidth + 1,
              mono: style('.hex-type-edit-input').fontFamily.includes('monospace'),
              empty: style('.hex-diff-preview').display === 'none',
              primary: style('.hex-btn-apply').backgroundColor !== style('.hex-btn-undo').backgroundColor,
            };
          } finally { wb.closeActivePopover(); }
        });
        assert.deepEqual(result, { field:true, fits:true, mono:true, empty:true, primary:true });
      });
      await check(`${name}: REG-UI-10172-OPTIONS: all inspector options identify the current choice`, async () => {
        for (const method of ['openManualRecoveryPopover', 'openExportInteropModal', 'openSlicePanel']) {
          const state = await page.evaluate(method => {
            const wb = window.__app.v6;
            wb[method]({ va: 0x2000n });
            try {
              const root = document.querySelector('.hex-popover, .hex-modal, .hex-drawer');
              // #10174 uses real tabs for manual recovery. Check their
              // selection separately from toggle buttons in other inspectors.
              const choice = root.querySelector('.hex-recovery-tabs[role="tablist"]')
                ? '.hex-recovery-tabs button[role="tab"][aria-selected'
                : 'button[aria-pressed';
              const active = root.querySelector(choice + '="true"]');
              const other = root.querySelector(choice + '="false"]');
              const picker = root.querySelector('select.hex-format-picker,select.hex-recovery-picker');
              const tabs = root.querySelector('.hex-export-tabs,.hex-recovery-tabs');
              return [
                root.scrollWidth <= root.clientWidth + 1 && (!picker || (
                  Boolean(picker.offsetWidth) !== Boolean(tabs.offsetWidth)
                  && picker.value === (active.dataset.format || active.dataset.tab))),
                getComputedStyle(active).backgroundColor !== getComputedStyle(other).backgroundColor,
                !document.activeElement.className.includes('-close'),
                [...root.querySelectorAll('.hex-recovery-segment-form > *')].every(n => n.offsetHeight >= 40),
              ];
            } finally { wb.closeActivePopover(); }
          }, method);
          assert.deepEqual(state, [true, true, true, true], method + JSON.stringify(state));
        }
      });
      await check(`${name}: REG-UI-10172-SHEET: script editor and sheet gutters use the workbench styles`, async () => {
        const metrics = await page.evaluate(async () => {
          const { showScript } = await import('/js/tools-base.js');
          showScript(window.__app);
          const sheet = document.querySelector('.sheet:not(.parked)');
          const font = getComputedStyle(sheet.querySelector('.code-input')).fontFamily;
          const padding = getComputedStyle(sheet.querySelector('.sheet-body')).paddingLeft;
          const empty = getComputedStyle(sheet.querySelector('.script-result')).display;
          sheet.querySelector('.sheet-done').click();
          return [font.includes('monospace'), padding, empty];
        });
        assert.deepEqual(metrics, [true, '16px', 'none']);
      });
      await check(`${name}: REG-UI-10172-ALIGN: navigation aligns headings and the progress steps stay round`, async () => {
        const left = [];
        for (const route of ['/settings', '/explorer/functions', '/investigate']) {
          await go(route);
          const title = await shownTitle(page, '.ui-screen-title');
          await title.waitFor();
          left.push((await title.boundingBox()).x);
          assert.equal(await title.locator('svg').count(), 0);
        }
        assert.ok(Math.max(...left) - Math.min(...left) <= 1, JSON.stringify(left));
        // A phone says how far the reader is in words, in the row below the list.
        if (await isPhone(page)) { assert.match(await page.locator('.ui-mission .ui-quickstart-heading').innerText(), /\d\s*\/\s*6/); return; }
        const marks = await page.locator('.ui-mission-mark').evaluateAll(nodes => nodes.map(n => [n.offsetWidth, n.offsetHeight]));
        assert.ok(marks.length && marks.every(([w,h]) => w === 22 && h === w), JSON.stringify(marks));
      });

      await check(`${name}: REG-UI-10172-NAME: C++ label is readable and preserves the symbol`, async () => {
        const raw = '__Z14getIgnorePathsN4Napi3EnvENS_5ValueE';
        await page.evaluate(([fn, raw]) => {
          const symbols = window.__app.symbols;
          const nameAt = symbols.nameAt;
          window.restoreName = () => { symbols.nameAt = nameAt; };
          symbols.nameAt = function(addr) { return String(addr) === fn ? raw : nameAt.call(this, addr); };
        }, [fn, raw]);
        try {
          await go(`/function/${fn}/overview`);
          const title = page.locator('.ui-workspace-head .ui-screen-title');
          assert.equal(await title.innerText(), 'getIgnorePaths');
          assert.equal(await title.getAttribute('title'), raw);
          await go('/code/' + fn);
          await page.evaluate(async () => (await import('/js/tools.js')).showTools(window.__app));
          const sheet = page.locator('.sheet:not(.parked)');
          try {
            const label = sheet.locator('.nt-tools-name');
            assert.equal(await label.innerText(), 'getIgnorePaths');
            assert.equal(await label.getAttribute('title'), raw);
          } finally { await sheet.locator('.sheet-done').click(); }
        } finally {
          await page.evaluate(() => { window.restoreName(); delete window.restoreName; });
        }
      });

      await check(`${name}: REG-UI-10172-SCROLL: a different destination starts at the top`, async () => {
        await go('/investigate');
        await page.evaluate(() => { const host = document.querySelector('.ui-route-host'); host.scrollTop = host.scrollHeight; });
        await go('/explorer/functions');
        await page.locator('.ui-explorer-content .ui-virtual-row').first().waitFor();
        assert.equal(await page.locator('.ui-route-host').evaluate(n => n.scrollTop), 0);
      });

      // #10172 N4: entry may map to the first expression far below the signature.
      await check(`${name}: REG-UI-10172-ENTRY: a link from the prologue keeps the signature and tabs`, async () => {
        await go(`/code/${fn}`);
        await go(`/function/${fn}/pseudocode?addr=${fn}`);
        await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
        await afterPaint();
        assert.deepEqual(await page.evaluate(() => ['.ui-route-host', '.ui-pseudocode'].map(s => document.querySelector(s).scrollTop)), [0, 0]);
      });

      await check(`${name}: REG-UI-DESIGN-EVIDENCE-HEAD: every function tab keeps ☆ and •••`, async () => {
        for (const tab of ['overview', 'evidence']) {
          await go(`/function/${fn}/${tab}`);
          const head = page.locator('.ui-screen[data-screen="function"] .ui-workspace-head');
          await head.getByRole('button', { name: '関数の操作' }).waitFor();
          const star = head.locator('button.ui-star-btn[aria-pressed]');
          assert.equal(await star.count(), 1, tab);
          assert.ok(await star.isVisible() && await star.getAttribute('aria-label'), tab);
          assert.equal(await star.textContent(), '', 'the line icon must not be duplicated by a text star');
          assert.notEqual(await star.evaluate(n => getComputedStyle(n, '::before').maskImage), 'none', tab);
        }
      });

      await check(`${name}: REG-UI-DESIGN-FN-TITLE: a short name stays on one line`, async () => {
        await go(`/function/${fn}/pseudocode`);
        await page.locator('.ui-pseudocode-line:not(.prelude)').first().waitFor();
        const lines = await (await shownTitle(page, '.ui-screen[data-screen="function"] .ui-screen-title')).first().evaluate((n) => { const range = document.createRange(); range.selectNodeContents(n); return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size; });
        assert.equal(lines, 1);
      });

      if (name === 'phone') {
        await check('REG-UI-QUICK-WRAP: long lines can be wrapped directly on a phone', async () => {
          const code = page.locator('.ui-pseudocode').first();
          const wrap = titleItem(page, '折り返し');
          await openTitleMenu(page);
          assert.equal(await wrap.getAttribute('aria-checked'), 'true');
          assert.ok(await code.evaluate(n => n.classList.contains('wrap') && n.scrollWidth <= n.clientWidth + 1));
          await wrap.click();
          await openTitleMenu(page);
          assert.equal(await wrap.getAttribute('aria-checked'), 'false');
          await wrap.click();
          assert.ok(await code.evaluate(n => n.classList.contains('wrap') && n.scrollWidth <= n.clientWidth + 1));
          await openTitleMenu(page);
          assert.equal(await wrap.getAttribute('aria-checked'), 'true');
          await wrap.click();
          assert.equal(await code.evaluate(n => n.classList.contains('wrap')), false);
        });
        await check('REG-UI-RESULT-SIZE: the run button fits above the phone navigation', async () => {
          await page.setViewportSize({ width: 320, height: 667 });
          try {
            await go('/results');
            const run = page.locator('[data-screen="results"] .ui-primary-action');
            await run.waitFor();
            assert.ok(await run.evaluate(n => {
              const r = n.getBoundingClientRect();
              return n.contains(document.elementFromPoint(r.left + r.width / 2, r.bottom - 4));
            }));
          } finally { await page.setViewportSize({ width, height }); }
        });
      }

      if (name === 'phone') {
        await page.setViewportSize({ width: 320, height: 667 });
        const damage = await page.evaluate(() => {
          const a = window.__app;
          return a.symbols.functionList(a.codeRegion(), 50).find(f => f.name === '_apply_damage').addr.toString();
        });
        await check('REG-UI-READ-SELECTION: complete operands and explanation follow a phone selection', async () => {
          await go('/code/' + damage);
          const row = page.locator('#rows .row.sel:visible').first();
          await row.locator('.c-ops').filter({ hasText: /0x20/ }).waitFor();
          const read = async () => {
            const detail = page.locator('.nt-inspector');
            assert.ok(await detail.isVisible());
            const body = await detail.innerText();
            assert.ok(body.includes(await row.locator('.c-ops').textContent()), body);
            const note = await row.locator('.c-note').evaluate(n => n.lastChild.textContent);
            assert.ok(note && body.includes(note), body);
            assert.ok(await detail.evaluate(n => n.scrollWidth <= n.clientWidth + 1));
            return body;
          };
          const first = await read();
          // #10172: a tap on a register must move the address-bar actions
          // as well as the highlighted row and the instruction detail.
          const target = page.locator('#rows .row:visible').filter({ hasText: '100000494' });
          await target.locator('.tok-reg').first().tap();
          assert.ok(await target.evaluate(node => {
            const a = window.__app;
            return a.viewer.highlightedReg && node._row === a.viewer.selectedRow && node._row === a.store.get('selectedRow');
          }), 'the selection and the patch target should both move to mov');
          await page.waitForFunction(() => document.querySelector('#rows .row.sel .c-mn')?.textContent === 'mov');
          assert.notEqual(await read(), first);
          await page.waitForFunction(() => document.querySelector('#addr-cur')?.textContent === '0x100000494');
          // #10172: even without a range toolbar, the toast must clear the explanation.
          assert.ok(await page.evaluate(async () => {
            const { toast } = await import('/js/ui.js');
            toast('もう一度タップすると命令の詳細を表示します。');
            const message = document.querySelector('.toast').getBoundingClientRect();
            const detail = document.querySelector('.nt-inspector').getBoundingClientRect();
            return message.top >= 0 && message.bottom <= detail.top;
          }), 'the toast stays above the instruction detail');
          await page.locator('#rows .row:visible').filter({ hasText: '100000490' }).locator('.c-mn').click();
          await page.waitForFunction(() => document.querySelector('#rows .row.sel .c-mn')?.textContent === 'stp');
          assert.equal(await read(), first);
          // #10172 N11: a repeated tap used to leave the hint covering the inspector.
          await page.locator('#rows .row.sel .c-mn').first().tap();
          const detailSheet = page.locator('.sheet:not(.parked)').filter({ has: page.locator('.detail') });
          await detailSheet.waitFor();
          assert.equal(await page.locator('.toast:visible').count(), 0);
          await detailSheet.locator('.sheet-done').click();
          // REG-SELECTION-GENERATION: an offscreen selection may keep its
          // explanation, but a new row must retire it before notifying listeners.
          const detailState = await page.evaluate(async () => {
            const { viewer, store } = window.__app;
            const address = () => document.querySelector('.nt-ins-facts dd')?.textContent ?? null;
            const start = viewer.selectedRow;
            const seen = [];
            const stop = store.subscribe((_, patch) => { if ('selectedRow' in patch) seen.push(address()); });
            viewer.select(start + 1);
            stop();
            await new Promise(requestAnimationFrame);
            const next = address();
            viewer.deselect();
            const cleared = address();
            viewer.select(start);
            await new Promise(requestAnimationFrame);
            return { seen, next, cleared, restored: address() };
          });
          assert.deepEqual(detailState, { seen: ['0x100000494'], next: '0x100000494', cleared: null, restored: '0x100000490' });
          await go('/settings');
          assert.equal(await page.locator('.nt-inspector').isVisible(), false);
        });
        await check('REG-UI-HUD-END: the last action scrolls above the visible progress strip', async () => {
          await go('/advanced');
          const reset = page.locator('.ui-reset-file');
          await reset.waitFor();
          assert.ok(await reset.evaluate(n => {
            const host = n.closest('.ui-route-host');
            const strip = window.__app._ensureAutoAnalysisStatusDom();
            const hidden = strip.hidden;
            try {
              strip.hidden = false;
              host.scrollTop = host.scrollHeight;
              const label = n.querySelector('span');
              const range = document.createRange();
              range.selectNodeContents(label);
              return n.getBoundingClientRect().bottom <= strip.getBoundingClientRect().top && range.getClientRects().length === 1;
            } finally { strip.hidden = hidden; }
          }));
        });
        await check('REG-UI-SAMPLE-NAME: sample function fits next to its guide at 320px', async () => {
          await go('/function/' + damage + '/pseudocode');
          const title = page.locator('.nt-title-name');
          await title.filter({ hasText: '_apply_damage' }).waitFor();
          assert.ok(await title.evaluate(n => {
            const range = document.createRange();
            range.selectNodeContents(n);
            return range.getClientRects().length === 1 && n.scrollWidth <= n.clientWidth + 1;
          }));
          await openTitleMenu(page);
          assert.ok(await titleItem(page, '練習ガイド').isVisible());
          await page.keyboard.press('Escape');
        });
        await check('REG-UI-RAIL: every view is in the menu of the title, which switches nothing by itself', async () => {
          await go('/function/' + damage + '/overview');
          await page.locator('.nt-title-sub').filter({ hasText: '概要' }).waitFor();
          await openTitleMenu(page);
          const views = await page.locator('.ui-workspace-head .ui-tab').allTextContents();
          assert.ok(views.length >= 6);
          for (const view of views) assert.ok(await titleItem(page, view.trim()).isVisible(), view);
          assert.equal(await titleItem(page, '概要').getAttribute('aria-checked'), 'true');
          const box = await page.locator('.menu').boundingBox();
          assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.y + box.height <= 667, JSON.stringify(box));
          await page.keyboard.press('Escape');
          assert.equal(await page.locator('.nt-title-sub').innerText(), '概要');
          await openTitleMenu(page);
          await titleItem(page, '呼び出し').click();
          await page.locator('.nt-title-sub').filter({ hasText: '呼び出し' }).waitFor();
        });
        await check('REG-UI-FLOW-FRAME: compact flows show every instruction above the toolbar', async () => {
          await page.setViewportSize({ width: 390, height: 844 });
          try {
            await go('/function/' + damage + '/flow');
            const graph = page.locator('.ui-graph-host .graphwrap');
            await graph.locator('.g-line').first().waitFor();
            await afterPaint();
            // REG-UI-FLOW-OPEN-READABLE: text of 10px or more on open.
            assert.ok(parseInt(await graph.locator('.graph-tools button').nth(1).innerText(), 10) >= 80);
            await graph.getByRole('button', { name: '全体を画面に収める' }).click();
            assert.ok(await graph.evaluate(n => {
              const bounds = n.getBoundingClientRect();
              const bottom = n.querySelector('.graph-tools').getBoundingClientRect().top;
              const nodes = [...n.querySelectorAll('.g-box, .g-label, .g-line')];
              return nodes.length > 20 && nodes.every(el => {
                const r = el.getBoundingClientRect();
                return r.top >= bounds.top && r.bottom <= bottom && r.left >= bounds.left && r.right <= bounds.right;
              });
            }));
          } finally { await page.setViewportSize({ width: 320, height: 667 }); }
        });
        await check('REG-UI-FLOW-READ: open on the entry block at full size, then show the whole graph', async () => {
          await go('/function/' + damage + '/flow');
          const graph = page.locator('.ui-graph-host .graphwrap');
          await graph.locator('.g-line').first().waitFor();
          await afterPaint();
          const pct = graph.locator('.graph-tools button').nth(1);
          const whole = graph.getByRole('button', { name: '全体を画面に収める' });
          const entryVisible = () => graph.evaluate(n => {
            const first = n.querySelector('.g-line').getBoundingClientRect();
            const bounds = n.getBoundingClientRect();
            return first.left >= bounds.left && first.top >= bounds.top && first.bottom <= n.querySelector('.graph-tools').getBoundingClientRect().top;
          });
          // The frame test before this one left the function on 全体.
          await graph.getByRole('button', { name: '先頭ブロックを等倍で読む' }).click();
          assert.equal(await pct.innerText(), '100%');
          assert.ok(await entryVisible());
          await whole.click();
          const fitted = await pct.innerText();
          assert.ok(parseInt(fitted, 10) > 0 && parseInt(fitted, 10) < 100, fitted);
          assert.ok(await graph.evaluate(n => n.scrollHeight <= n.clientHeight + 1 && n.scrollWidth <= n.clientWidth + 1));
          await pct.click();
          assert.equal(await pct.innerText(), '100%');
          assert.ok(await entryVisible());
        });
        await check('REG-UI-FLOW-SWIPE: a continuous drag on a block reaches the last instruction', async () => {
          const graph = page.locator('.ui-graph-host .graphwrap');
          const block = await graph.locator('.g-box').nth(1).boundingBox();
          const x = Math.round(block.x + block.width / 2);
          const y = Math.round(block.y + block.height / 2);
          const client = await page.context().newCDPSession(page);
          const touch = (type, delta) => client.send('Input.dispatchTouchEvent', {
            type, touchPoints: type === 'touchEnd' ? [] : [{ x, y: y - delta }],
          });
          try {
            await graph.evaluate(n => { n.scrollTop = 0; });
            await touch('touchStart', 0);
            for (let dy = 10; dy <= 260; dy += 10) await touch('touchMove', dy);
            await touch('touchEnd');
            await graph.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            const result = await graph.evaluate(n => {
              const lines = n.querySelectorAll('.g-line');
              return { scroll: n.scrollTop, last: lines[lines.length - 1].getBoundingClientRect().bottom,
                tools: n.querySelector('.graph-tools').getBoundingClientRect().top };
            });
            assert.ok(result.scroll > 100 && result.last <= result.tools, JSON.stringify(result));
          } finally { await client.detach(); }
        });
        await page.setViewportSize({ width, height });
      }
      if (name !== 'landscape') {
        await check(name + ': REG-UI-CALLS-VIEW: graph and lists are visible together', async () => {
          await go('/function/' + fn + '/calls');
          const graph = page.locator('.ui-graph-shell .graphwrap');
          await graph.waitFor();
          await afterPaint();
          assert.ok(await graph.evaluate(n => {
            const bounds = n.getBoundingClientRect();
            const tools = n.querySelector('.graph-tools').getBoundingClientRect();
            const parts = [...n.querySelectorAll('.g-node, .g-edge')];
            return parts.length > 0 && parts.every(el => {
              const r = el.getBoundingClientRect();
              return r.left >= bounds.left && r.right <= bounds.right && r.top >= bounds.top && r.bottom <= tools.top;
            });
          }));
          const rect = await graph.boundingBox();
          assert.ok(rect.y < height - 280, JSON.stringify(rect));
          if (width > 1000) assert.ok(rect.x > (await page.locator('.ui-graph-shell .ui-card').first().boundingBox()).x + 250);
        });
        await check(name + ': REG-UI-LEARN-NEXT: first unread chapter advances after marking complete', async () => {
          await go('/learn');
          const current = page.locator('[data-screen="learn"] [aria-current="step"]');
          assert.equal(await current.count(), 1);
          const first = await current.innerText();
          await current.click();
          await page.getByRole('button', { name: '読了にする' }).click();
          await go('/learn');
          assert.notEqual(await current.innerText(), first);
        });
      }

      await check(`${name}: REG-UI-DESIGN-CODE-CONTRAST: explanations and addresses are readable (WCAG AA)`, async () => {
        await go(`/code/${fn}`);
        await page.locator('#rows .row .c-addr').nth(3).waitFor();
        // The explanation of the selected line stands below the code, not in the rows.
        const explained = '.nt-ins-note, .nt-ins-facts dt, .nt-ins-facts dd';
        if (name === 'phone') assert.equal(await page.locator('#rows .row .c-note').nth(3).isVisible(), false);
        await page.locator(explained).first().waitFor();
        const poor = await page.evaluate((explained) => {
          const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
          const rgb = (color) => { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
          const lum = (c) => { const f = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2]; };
          // Each text against what it stands on: the selected row and the pane have their own colours.
          // REG-LISTING-DENSITY: the selected row used to be solid --nt-select with white text on it. It is
          // a tint now, so that its syntax colours survive: measure the tint as painted over the page.
          const tinted = (row) => { const pane = getComputedStyle(document.documentElement).getPropertyValue('--syntax-pane').trim(); ctx.fillStyle = pane; ctx.fillRect(0, 0, 1, 1); ctx.fillStyle = getComputedStyle(row).backgroundColor; ctx.fillRect(0, 0, 1, 1); return lum([...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3)); };
          const token = (name) => lum(rgb(getComputedStyle(document.documentElement).getPropertyValue(name).trim()));
          return [...document.querySelectorAll('#rows .row .c-addr, ' + explained)].filter((n) => n.textContent.trim())
            .map((n) => { const ink = lum(rgb(getComputedStyle(n).color)); const surface = n.closest('.row.sel') ? tinted(n.closest('.row.sel')) : n.closest('#rows') ? token('--syntax-pane') : n.closest('.nt-inspector') ? token('--nt-pane') : token('--nt-group'); return [n.className, (Math.max(ink, surface) + 0.05) / (Math.min(ink, surface) + 0.05)]; })
            .filter(([, ratio]) => ratio < 4.5);
        }, explained);
        assert.deepEqual(poor, [], JSON.stringify(poor.slice(0, 4)));
      });

      if (name === 'landscape') {
        await check('REG-UI-LANDSCAPE-ROWS: file and search share a row above three full instructions', async () => {
          const result = await page.evaluate(() => {
            const box = selector => document.querySelector(selector).getBoundingClientRect();
            const file = box('.titlebar');
            const chrome = box('.ui-product-chrome');
            const rows = box('.viewwrap').height / box('#rows .row.sel').height;
            return { gap: chrome.left - file.right, y: Math.abs(chrome.top - file.top), rows };
          });
          assert.ok(result.gap >= -1 && result.y < 2 && result.rows >= 3, JSON.stringify(result));
        });
      }

      await check(`${name}: REG-UI-DESIGN-AI-HEAD: the AI panel shows its whole title and its close button`, async () => {
        await go(`/code/${fn}`);
        await openSourceList(page);
        await page.locator('.ai-launcher').first().click();
        const head = page.locator('.ai-panel .ai-panel-head');
        await head.waitFor();
        // Measure after the slide-in, not during it.
        await page.locator('.ai-panel').evaluate((n) => Promise.all(n.getAnimations().map((a) => a.finished)));
        const fit = await head.evaluate((n) => {
          const title = n.querySelector('.ai-session-title');
          const close = n.lastElementChild.getBoundingClientRect();
          return { cut: title.scrollWidth - title.clientWidth, right: close.right, limit: n.getBoundingClientRect().right };
        });
        assert.ok(fit.cut <= 1 && fit.right <= fit.limit + 1 && fit.right <= width, JSON.stringify(fit));
        // REG-UI-COMPOSER: a late update used to cover the phone input.
        const reachable = await page.locator('.ai-panel .ai-input').evaluate(input => {
          const strip = window.__app._ensureAutoAnalysisStatusDom();
          const hidden = strip.hidden;
          try {
            strip.hidden = false;
            const box = input.getBoundingClientRect();
            return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === input;
          } finally { strip.hidden = hidden; }
        });
        const accountByModel = await page.locator('.ai-composer-bar .ai-account-action').isVisible();
        await head.locator(':scope > :last-child').click();
        assert.ok(accountByModel, 'REG-UI-AI-ACCOUNT: account sits with the model picker');
        assert.ok(reachable, 'the index status must not intercept the composer');
      });

      await check(`${name}: REG-UI-LIST-SCROLL: scrolling retains overlapping rows and focus`, async () => {
        const result = await page.evaluate(async () => {
          const { VirtualList } = await import('/js/ui/primitives.js');
          let builds = 0;
          const list = new VirtualList({
            items: Array.from({ length: 10000 }, (_, i) => i), rowHeight: 44,
            renderRow(i) { builds++; return Object.assign(document.createElement('button'), { textContent: String(i) }); },
          });
          list.root.style.cssText = 'position:fixed;inset:0;height:400px';
          document.body.append(list.root);
          try {
            const row = i => list.window.querySelector(`[data-virtual-index="${i}"] button`);
            list.root.scrollTop = 44 * 15;
            list.render();
            const retained = row(20);
            retained.focus({ preventScroll: true });
            builds = 0;
            for (let i = 16; i <= 20; i++) { list.root.scrollTop = 44 * i; list.render(); }
            const forward = builds;
            for (let i = 19; i >= 15; i--) { list.root.scrollTop = 44 * i; list.render(); }
            const stable = retained === document.activeElement && row(20) === retained;
            const backward = builds - forward;
            const ids = Array.from(list.window.children, n => Number(n.dataset.virtualIndex));
            list.setItems(['replacement']);
            return { forward, backward, stable, ids, newText: row(0).textContent };
          } finally { list.dispose(); list.root.remove(); }
        });
        assert.deepEqual([result.forward, result.backward], [5, 5]);
        assert.ok(result.stable);
        assert.deepEqual(result.ids, result.ids.map((_, i) => i + 9));
        assert.equal(result.newText, 'replacement');
      });

      await check(`${name}: REG-UI-EXPLORER-FILTERS: all filters and sorting fit without sideways scrolling`, async () => {
        await go('/explorer/functions');
        const bar = page.locator('.ui-explorer-filter-bar');
        const toggle = page.locator('.ui-filter-toggle');
        const folded = await toggle.isVisible();
        if (folded) {
          assert.equal(await bar.isVisible(), false);
          await toggle.click();
          assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
        }
        // REG-INDEX-FOOT / REG-INDEX-COLUMNS (tests/ui/index-table.browser.mjs):
        // on a wide window the bar is laid out by the row of controls itself and
        // the column titles sort, so the list of orders is only there on a phone.
        // The library switch stands with the counts under the list, and only
        // when there is a library function to hide. The sample has none.
        const controls = page.locator('.ui-explorer-controls');
        assert.ok(await controls.evaluate(n => n.scrollWidth <= n.clientWidth + 1));
        assert.equal(await bar.locator('select').isVisible(), folded);
        assert.equal(await page.locator('.nt-column[data-column="size"]').isVisible(), !folded || width >= 744);
        await bar.locator('.ui-saved-filter-chip').click();
        assert.equal(await page.locator('.ui-library-filter-chip').count(), 0);
        await bar.locator('.ui-explorer-filter-chip').first().click();
        await page.locator('.ui-index-foot .ui-function-breakdown').waitFor();
        assert.equal(await page.locator('.ui-library-filter-chip').count(), 0);
      });

      await check(`${name}: REG-UI-VERDICT: the function preserves the investigation verdict`, async () => {
        const labels = await page.evaluate(async () => {
          const { buildGoalCandidateSummary } = await import('/js/ui/function-analysis-presentation.js');
          return ['likely', 'confirmed', 'none'].map(verdict => {
            const summary = buildGoalCandidateSummary({ pinpoint: { verdict, top: { name: '_apply_damage' } } });
            return summary.bullets.join(' ');
          });
        });
        assert.match(labels[0], /可能性が高い/);
        assert.doesNotMatch(labels[0], /確認済み|ほぼ確実/);
        assert.match(labels[1], /確認済み/);
        assert.match(labels[2], /未確認/);
      });

      await check(`${name}: REG-UI-IME: intermediate input does not replace the index`, async () => {
        const field = page.locator('.ui-explorer-controls input[type="search"]');
        const rows = page.locator('.ui-explorer-content .ui-virtual-row');
        await rows.first().waitFor();
        const before = await rows.count();
        assert.ok(before > 1);
        await field.evaluate(input => {
          input.dispatchEvent(new CompositionEvent('compositionstart'));
          input.value = '未確定';
          input.dispatchEvent(new InputEvent('input', { isComposing: true }));
        });
        await page.clock.runFor(26);
        await afterPaint();
        assert.equal(await rows.count(), before);
        // REG-UI-IME-REFRESH: symbol imports can arrive between IME keystrokes.
        const first = await rows.first().elementHandle();
        await page.evaluate(() => document.dispatchEvent(new Event('hex:wasm-analysis-updated')));
        await afterPaint();
        assert.ok(await first.evaluate(n => n.isConnected), 'background refresh replaced the index during conversion');
        assert.equal(await rows.count(), before);
        await field.evaluate(input => {
          input.value = '_apply_damage';
          input.dispatchEvent(new CompositionEvent('compositionend'));
        });
        await page.waitForFunction(() => document.querySelectorAll('.ui-explorer-content .ui-virtual-row').length === 1);
        assert.match(await rows.first().innerText(), /_apply_damage/);
      });

      await check(`${name}: REG-UI-VERDICT-EVIDENCE: ambiguous function matches keep their label without a fabricated field`, async () => {
        await page.evaluate(addr => {
          const targetAddr = BigInt(addr);
          window.__app.lastGoalContext = {
            targetAddr,
            goal: { text: '合計', free: true },
            pinpoint: { verdict: 'ambiguous', top: { addr: targetAddr, name: '_sum_to' } },
          };
        }, fn);
        try {
          await go(`/function/${fn}/pseudocode`);
          const banner = page.locator('.goal-candidate-summary');
          assert.equal(await banner.locator('.goal-summary-verdict').innerText(), '候補あり・判定不明');
          const message = await banner.innerText();
          assert.doesNotMatch(message, /sum_to から/);
          assert.equal(message.split('候補あり・判定不明').length - 1, 1);
        } finally {
          await page.evaluate(() => { window.__app.lastGoalContext = null; });
        }
      });

      await check(`${name}: REG-UI-DIFF: the file picker is in the empty state`, async () => {
        await go('/diff');
        await page.locator('[data-screen="diff"] .ui-empty-state').waitFor();
        assert.equal(await page.locator('[data-screen="diff"] .ui-empty-state .ui-primary-action').count(), 1);
      });

      if (name === 'desktop') await check('REG-DIFF-PAIR: confirm both files before reading a separate baseline', async () => {
        const current = await page.evaluate(() => {
          const app = window.__app, workspace = app.workspace;
          const active = app.store.get('file');
          const { loadBaseline, diff } = workspace;
          window.comparisons = [];
          workspace.loadBaseline = async file => window.comparisons.push([file.name, active === app.store.get('file')]);
          workspace.diff = async () => window.comparisons.push('diff');
          window.restoreDiff = () => { Object.assign(workspace, { loadBaseline, diff }); delete window.comparisons; };
          return app.store.get('fileInfo').name;
        });
        try {
          const dialog = page.getByRole('alertdialog');
          const pick = async () => {
            const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('[data-screen="diff"] .ui-primary-action').click()]);
            assert.equal(await chooser.element().evaluate(input => input === document.getElementById('file-input')), false);
            await chooser.setFiles({ name: 'older.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('old') });
            await dialog.waitFor();
            assert.ok((await dialog.innerText()).includes('旧版: older.bin'));
            assert.ok((await dialog.innerText()).includes('新版: ' + current));
            assert.deepEqual(await page.evaluate(() => window.comparisons), []);
          };
          await pick();
          await dialog.getByRole('button', { name: 'キャンセル' }).click();
          await pick();
          await dialog.getByRole('button', { name: '比較する' }).click();
          assert.deepEqual(await page.evaluate(() => window.comparisons), [['older.bin', true], 'diff']);
        } finally {
          await page.evaluate(() => { window.restoreDiff(); delete window.restoreDiff; });
        }
      });

      await check(`${name}: #10172: loading more changes focuses the first new diff button`, async () => {
        await page.evaluate(() => {
          const a = window.__app;
          a.savedDiff = a.getBinaryDiff;
          const changes = Array.from({ length: 60 }, (_, i) => ({
            changeType: 'moved', before: { address: 100 + i, name: 'old' + i },
            after: { address: 200 + i, name: 'new' + i }, confidence: 1,
          }));
          a.getBinaryDiff = () => ({ completeness: { complete: true }, changes });
        });
        try {
          await go('/diff?test=more');
          const rows = page.locator('button.ui-diff-line');
          await rows.first().waitFor();
          assert.equal(await rows.count(), 50);
          await page.getByRole('button', { name: '続きを読み込む', exact: true }).press('Enter');
          await rows.nth(50).waitFor();
          assert.equal(await rows.count(), 60);
          assert.equal(await rows.nth(50).evaluate(node => document.activeElement === node), true);
        } finally {
          await page.evaluate(() => { const a = window.__app; a.getBinaryDiff = a.savedDiff; delete a.savedDiff; });
          await go('/results');
        }
      });

      // #10172 N6: a unique pair can be displayed together without turning
      // unverified rows into matches. Duplicate names must remain separate.
      await check(`${name}: REG-UI-10172-DIFF: comparison keeps ambiguous symbols separate`, async () => {
        await page.evaluate(() => {
          const a = window.__app;
          a.savedDiff = a.getBinaryDiff;
          const side = (address, name, hash) => hash ? {
            address:BigInt(address), name, size:77, architecture:'x86_64', schema:'hex.function-fingerprint',
            version:4, evidenceProfile:'canonical-code-evidence/v4', evidenceCompleteness:'complete', exactBytesHash:hash,
          } : { address, name };
          a.getBinaryDiff = () => ({ completeness:{ complete:false }, changes:[
            { changeType:'unresolved', before:side(10, 'add3') }, { changeType:'unresolved', after:side(20, 'add3') },
            { changeType:'unresolved', before:side(30, 'same') }, { changeType:'unresolved', after:side(40, 'same') },
            { changeType:'unresolved', after:side(50, 'same') },
            { changeType:'unresolved', before:side(0x401000, 'seed', '686f5e08a3608187') },
            { changeType:'unresolved', after:side(0x401000, 'seed', '13eb38e8d187aefe') },
            { changeType:'moved', before:side(60, 'sum'), after:side(70, 'sum'), confidence:1 },
          ] });
        });
        try {
          await go('/diff?test=compare');
          const rows = page.locator('.ui-diff-line');
          await rows.first().waitFor();
          assert.equal(await rows.count(), 1);
          assert.match(await rows.first().innerText(), /sum/);
          const summary = page.locator('.ui-diff-unresolved summary');
          assert.equal(await summary.evaluate(n => getComputedStyle(n).listStyleType), 'none');
          await summary.click();
          await rows.nth(5).waitFor();
          assert.match(await page.locator('.ui-diff-unresolved .ui-sub').first().innerText(), /7件を5行/);
          assert.equal(await rows.count(), 6);
          const pair = rows.filter({ hasText:'add3' });
          assert.match(await pair.innerText(), /0x0*A → 0x0*14/i);
          await pair.click();
          await page.locator('.ui-diff-pair').waitFor();
          assert.equal(await page.locator('.ui-diff-pair > div').count(), 2);
          await page.locator('.sheet:not(.parked) .sheet-done').click();
          const seed = rows.filter({ hasText:'seed' });
          assert.match(await seed.innerText(), /同じ範囲のバイト列に差あり/);
          assert.equal(await rows.filter({ hasText:'同じ範囲のバイト列に差あり' }).count(), 1);
          await seed.click();
          await page.getByText('このアドレス範囲のバイト列は異なります。同じ関数かどうかは未確定です。', {exact:true}).waitFor();
          await page.locator('.sheet:not(.parked) .sheet-done').click();
        } finally {
          await page.evaluate(() => { const a = window.__app; a.getBinaryDiff = a.savedDiff; delete a.savedDiff; });
        }
      });

      await check(`${name}: REG-UI-TOOLS-MENU: 解析 names its function on the group, and every row says one short line`, async () => {
        const got = await page.evaluate(async () => {
          const [{ showTools }, ui] = await Promise.all([import('/js/tools.js'), import('/js/ui.js')]);
          showTools(window.__app);
          await new Promise((done) => setTimeout(done, 500));
          const sheet = document.querySelector('.sheet.nt-tools');
          const title = sheet.querySelector('.sheet-title');
          const range = document.createRange(); range.selectNodeContents(title);
          const t = range.getBoundingClientRect(), s = sheet.getBoundingClientRect();
          const out = {
            loose: sheet.querySelectorAll('.sheet-body > .block').length,
            wrapped: [...sheet.querySelectorAll('.sub')].filter((e) => e.getBoundingClientRect().height > 1.9 * parseFloat(getComputedStyle(e).fontSize)).map((e) => e.textContent),
            centred: innerWidth > 743 || Math.abs((t.left + t.right) - (s.left + s.right)) < 4,
          };
          ui.closeAllSheets();
          await new Promise((done) => setTimeout(done, 400));
          return out;
        });
        assert.deepEqual(got, { loose: 0, wrapped: [], centred: true });
      });

      await check(`${name}: REG-WORDING-LEARN-LINES: sentence-long register lines wrap instead of scrolling sideways`, async () => {
        const got = await page.evaluate(async () => {
          const { CHAPTERS, codeLines } = await import('/js/learn.js');
          const lines = CHAPTERS.flatMap((c) => c.body || c.blocks || []).map((b) => b.lines).filter(Boolean).map((l) => [].concat(l));
          const long = lines.find((l) => l.some((s) => s.startsWith('x9 ')));
          const pre = document.body.appendChild(document.createElement('pre'));
          pre.style.cssText = 'position:fixed;left:0;top:0;width:300px;overflow:auto';
          codeLines(pre, long);
          const over = pre.scrollWidth - pre.clientWidth;
          const text = pre.textContent.trimEnd() === long.join('\n').trimEnd();
          codeLines(pre, ['x0 1', 'x1 2']);
          const short = pre.children.length;
          pre.remove();
          return { over, text, short };
        });
        assert.ok(got.over <= 1, `overflow ${got.over}`);
        assert.ok(got.text, 'the copied text is unchanged');
        assert.equal(got.short, 0);
      });

      await check(`${name}: no horizontal page scroll and no page errors`, async () => {
        for (const route of ['/investigate', '/explorer/strings', '/results', '/settings', '/help', '/learn', '/advanced', '/diff', `/function/${fn}/calls`]) {
          await go(route);
          await afterPaint();
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth <= 1), route);
        }
        assert.deepEqual(errors, []);
      });
      await viewportContext.close();
    }
  } finally { await browser.close(); }
}
server.close();
console.log(`${failures} failure(s)`);
process.exitCode = failures ? 1 : 0;
