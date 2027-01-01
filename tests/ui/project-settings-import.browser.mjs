import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  const message = 'Playwright is not installed; project settings browser regression was not executed.';
  if (process.env.CI) {
    console.error(message);
    process.exit(1);
  }
  console.log(message);
  process.exit(0);
}

const ROOT = process.cwd();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
};

function serveSource(request, response) {
  const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  const relative = pathname.replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(ROOT, relative);
  if ((!file.startsWith(`${ROOT}${path.sep}`) && file !== path.join(ROOT, 'index.html')) ||
      !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404);
    response.end('not found');
    return;
  }
  response.writeHead(200, {
    'content-type': MIME[path.extname(file)] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  fs.createReadStream(file).pipe(response);
}

// REG-NAMED-HISTORY: full UI, same-name files with different content, a clean
// reload, and the saved bookmark folder. No third-party binary or network.
async function verifyNamedHistory(browser, url, pinChecks = false) {
  const ctx=await browser.newContext({viewport:{width:390,height:844},locale:'en-US'});
  const p=await ctx.newPage();
  // These are on-demand panel modules, not prerequisites for opening a file or
  // recording an ordinary edit. Observe actual script requests, not the SW cache.
  const historyScripts = new Set(['/js/project/edit-history.js','/js/project/named-versions.js','/js/ui/project-history.js']);
  const requested = new Set();
  p.on('request', req => {
    const pathname = new URL(req.url()).pathname;
    if (req.resourceType() === 'script' && historyScripts.has(pathname)) requested.add(pathname);
  });
  const sheet=()=>p.locator('.sheet:not(.parked)').last();
  const open=async (different=false) => {
    await p.waitForFunction(()=>!!window.__app);
    await p.evaluate(async different=>{
      const a=window.__app;
      const {buildSampleBinary}=await import('/js/sample.js');
      const parts=[buildSampleBinary()];
      if(different)parts.push(new Uint8Array([99]));
      await a.openFile(new File(parts,'history-fixture.bin'));
      await a.analysisResumeReady;
      await a.workspace.bind();
      a.setLanguage('en');
    },different);
  };
  const show=async()=>{
    // REG-ENTRY-POINTS (tests/ui/entry-points.test.mjs): the project is in the
    // ⋯ menu of the window only; Advanced used to repeat its three actions.
    await p.locator('.ui-more-button').click();
    await p.locator('.menu').getByRole('menuitem',{name:'Snapshots & edit history',exact:true}).click();
  };
  const close=()=>sheet().getByRole('button',{name:'Done',exact:true}).click();
  const edit=async value=>p.evaluate(value=>{
    const a=window.__app, addr=0x100000490n, before=a.notes.comment(addr)||'';
    a.notes.setComment(addr,value);a.recordUndo({type:'comment',addr,before,after:value});
  },value);
  try {
    await p.goto(url);await open();await edit('first');
    await p.evaluate(()=>{
      const a=window.__app;a.setTextSize('s');
      a.bookmarks.toggle(0x100000490n,{name:'toy',folder:'Saved folder'});
    });
    assert.deepEqual([...requested], [], 'history panel code loaded before first use');
    // A slow first open must not overlay a different screen after the user leaves.
    let resume;
    const suspended = new Promise(resolve => { resume = resolve; });
    const historyModule = '**/js/ui/project-history.js';
    const requestSeen = p.waitForRequest(historyModule, { timeout: 10000 });
    await p.route(historyModule, async route => {
      await suspended; await route.continue();
    });
    try {
      await show();
      await requestSeen;
      await p.evaluate(() => window.__hexUi.router.navigate('/settings'));
    } finally { resume(); }
    await p.evaluate(async () => {
      await import('/js/ui/project-history.js');
      await new Promise(requestAnimationFrame);
    });
    await p.unroute(historyModule);
    assert.deepEqual([...requested].sort(), [...historyScripts].sort(), 'first use loads the history panel and both data modules');
    assert.equal(await sheet().getByRole('textbox',{name:'Snapshot name'}).count(),0);
    await show();await sheet().getByRole('textbox',{name:'Snapshot name'}).fill('Before edit');
    const pinnedMessage='Cannot save or restore a snapshot while a type is pinned. Your current edits have not changed.';
    // Pins are intentionally persisted by the app; isolate their fixture from
    // the ordinary reload/restore path in a separate browser storage context.
    if(pinChecks){
      // A benign synthetic UI flag, not an analysis or binary editing fixture.
      await p.evaluate(()=>{window.__app.v6.pinnedMasks.__snapshotTest=1;});
      await sheet().getByRole('button',{name:'Save current state'}).click();
      await sheet().getByText(pinnedMessage,{exact:true}).waitFor();
      assert.equal(await sheet().getByRole('button',{name:'Restore',exact:true}).count(),0);
      await p.evaluate(()=>{delete window.__app.v6.pinnedMasks.__snapshotTest;});
    }
    const nameBox = sheet().getByRole('textbox',{name:'Snapshot name'});
    if (!pinChecks) {
      // REG-SNAPSHOT-NAME-DRAFT: pause one save so the user can start a new name.
      await p.evaluate(() => {
        const proto = SubtleCrypto.prototype, original = proto.digest;
        proto.digest = function(...args) {
          proto.digest = original;
          return new Promise(resolve => { window.__releaseSnapshotSave = resolve; })
            .then(() => original.apply(this, args));
        };
      });
    }
    await sheet().getByRole('button',{name:'Save current state'}).click();
    if (!pinChecks) {
      await p.waitForFunction(() => !!window.__releaseSnapshotSave);
      try { await nameBox.fill('Next draft'); }
      finally { await p.evaluate(() => { window.__releaseSnapshotSave(); delete window.__releaseSnapshotSave; }); }
    }
    await sheet().getByText('Saved.',{exact:true}).waitFor();
    assert.equal(await nameBox.inputValue(), pinChecks ? '' : 'Next draft', 'saving clears only the submitted draft');
    await sheet().getByText('Before edit',{exact:true}).waitFor();
    await close();
    await edit('second');await edit('third');await show();
    if(pinChecks){
      // Reproduce a new pin appearing after the sheet's checks but before import
      // applies. The callback at the mutation boundary preserves notes AND undo.
      await p.evaluate(()=>{
        const a=window.__app, ws=a.workspace, importProject=ws.importProject;
        ws.importProject=function(...args){
          delete this.importProject;
          a.v6.pinnedMasks.__snapshotTest=1;
          return importProject.apply(this,args);
        };
      });
      await sheet().getByRole('button',{name:'Restore',exact:true}).click();
      await p.getByRole('alertdialog').getByRole('button',{name:'OK',exact:true}).click();
      await sheet().getByText(pinnedMessage,{exact:true}).waitFor();
      assert.deepEqual(await p.evaluate(()=>{
        const a=window.__app, pin=a.v6.pinnedMasks.__snapshotTest;
        delete a.v6.pinnedMasks.__snapshotTest;
        return [a.notes.comment(0x100000490n), a.canUndoEdit(), pin];
      }), ['third',true,1]);
      return;
    }
    await sheet().getByRole('combobox',{name:'Undo destination'}).selectOption('2');
    await sheet().getByRole('button',{name:'Undo to selected point'}).click();
    await sheet().getByText('Undid 2 edits.',{exact:true}).waitFor();
    assert.equal(await p.evaluate(()=>window.__app.notes.comment(0x100000490n)),'first');
    await close();
    assert.ok(await p.evaluate(()=>window.__app.redoEdit()));
    await p.reload();await open(true);await show();
    await sheet().getByText('No snapshots yet.',{exact:true}).waitFor();await close();
    await open();await edit('changed again');
    await p.evaluate(()=>{
      const a=window.__app;a.setTextSize('xl');a.bookmarks.moveToFolder(0x100000490n,'Edited folder');
    });
    await show();
    // Delay exactly one snapshot-read digest, then leave and return to the
    // same connected sheet. Neither DOM attachment nor current visibility
    // alone can distinguish the stale restore from a newly confirmed one.
    await p.evaluate(() => {
      const proto = SubtleCrypto.prototype, original = proto.digest;
      proto.digest = function(...args) {
        proto.digest = original;
        return new Promise(resolve => { window.__releaseHistoryRead = resolve; })
          .then(() => original.apply(this, args));
      };
    });
    await sheet().getByRole('button',{name:'Restore',exact:true}).click();
    assert.ok(await sheet().getByRole('button',{name:'Delete',exact:true}).isDisabled());
    await p.getByRole('alertdialog').getByRole('button',{name:'OK',exact:true}).click();
    await p.waitForFunction(() => !!window.__releaseHistoryRead);
    try {
      const history = sheet();
      assert.ok(await history.getByRole('button',{name:'Restore',exact:true}).isDisabled());
      await p.evaluate(async () => {
        const {Sheet}=await import('/js/ui.js'); new Sheet('Regression child view');
      });
      await sheet().getByRole('button',{name:'Back',exact:true}).click();
    } finally {
      await p.evaluate(() => { window.__releaseHistoryRead?.(); delete window.__releaseHistoryRead; });
    }
    await sheet().getByRole('status').getByText(/file or history changed/i).waitFor();
    assert.equal(await p.evaluate(()=>window.__app.notes.comment(0x100000490n)),'changed again');
    await sheet().getByRole('button',{name:'Restore',exact:true}).click();
    await p.getByRole('alertdialog').getByRole('button',{name:'OK',exact:true}).click();
    await sheet().getByText('Restored and saved.',{exact:true}).waitFor();
    assert.deepEqual(await p.evaluate(()=>{
      const a=window.__app, addr=0x100000490n;
      return [a.notes.comment(addr),a.bookmarks.get(addr)?.folder,a.prefs.textSize,a.canUndoEdit()];
    }),['first','Saved folder','xl',false]);
    await sheet().getByRole('button',{name:'Delete',exact:true}).click();
    await p.getByRole('alertdialog').getByRole('button',{name:'OK',exact:true}).click();
    await sheet().getByText('No snapshots yet.',{exact:true}).waitFor();
  } finally {await ctx.close();}
}

async function run() {
  const server = http.createServer(serveSource);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, locale: 'ja-JP' });
  const page = await context.newPage();
  try {
    await verifyNamedHistory(browser, `http://127.0.0.1:${port}/`, true);
    await verifyNamedHistory(browser, `http://127.0.0.1:${port}/`);
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__app, null, { timeout: 10000 });
    await page.route('**/js/sample.js', route => route.fulfill({ status: 404, body: '' }));
    await page.evaluate(async () => {
      await window.__app.openFile(new File([], 'empty.bin'));
      await window.__app.openSample();
    });
    assert.equal(await page.locator('#overlays [role="alertdialog"]').count(), 1);
    const failureDialog = page.locator('#overlays [role="alertdialog"]');
    const sampleFailure = await failureDialog.locator('h3').innerText();
    const feedbackMetadata = await failureDialog.evaluate(dialog => {
      const heading = document.getElementById(dialog.getAttribute('aria-labelledby'));
      const message = document.getElementById(dialog.getAttribute('aria-describedby'));
      return [heading === dialog.querySelector('h3'), message === dialog.querySelector('p')];
    });
    assert.deepEqual(feedbackMetadata, [true, true]);
    assert.equal(await page.getByRole('alertdialog', { name: sampleFailure, exact: true }).count(), 1);
    assert.equal(sampleFailure, await page.evaluate(async () => (await import('/js/i18n.js')).t('err.openTitle')));
    await page.unroute('**/js/sample.js');
    await page.reload();
    await page.waitForFunction(() => !!window.__app);

    // REG-OPEN-FEEDBACK: a file can be dropped while an alert is open.
    // Only stale file errors should close, never another pending decision.
    const feedback = await page.evaluate(async () => {
      const { alertDialog, toast, menu, closeMenu } = await import('/js/ui.js');
      const app = window.__app;
      let confirmed = false;
      const decision = alertDialog('Keep this decision', 'Unrelated action', { onConfirm: () => { confirmed = true; } });
      const alerts = () => document.querySelectorAll('#overlays [role="alertdialog"]').length;
      const empty = new File([], 'empty.bin');
      await app.openFile(empty);
      await app.openFile(empty);
      const during = alerts();
      await new Promise(requestAnimationFrame);
      const upper = alertDialog('Another decision', 'Also unrelated', { onConfirm: () => { confirmed = true; } });
      const ids = [decision, upper].flatMap(dialog => [
        dialog.getAttribute('aria-labelledby'), dialog.getAttribute('aria-describedby'),
      ]);
      const refsDistinct = ids.every(Boolean) && new Set(ids).size === 4 &&
        [decision, upper].every(dialog => dialog.contains(document.getElementById(dialog.getAttribute('aria-labelledby'))) &&
          dialog.contains(document.getElementById(dialog.getAttribute('aria-describedby'))));
      await new Promise(requestAnimationFrame);
      await app.openSample();
      const after = alerts();
      const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      escape();
      const restored = !upper.isConnected && decision.contains(document.activeElement);
      const retained = decision.isConnected;
      escape();
      const dismissed = alerts() === 0;
      const currentSlice = app.currentSlice;
      app.currentSlice = function () {
        const slice = currentSlice.call(this);
        return slice && { ...slice, info: { ...slice.info, encrypted: true } };
      };
      try { await app.openSample(); } finally { app.currentSlice = currentSlice; }
      const encrypted = alerts();
      await app.openSample();
      const reopened = alerts();
      const opener = document.createElement('button');
      document.body.append(opener);
      opener.focus();
      await app.openFile(empty);
      await new Promise(requestAnimationFrame);
      alertDialog('Last decision', 'Keep opener', { onConfirm: () => { confirmed = true; } });
      await new Promise(requestAnimationFrame);
      await app.openSample();
      escape();
      const openerRestored = document.activeElement === opener;
      opener.remove();
      menu([{ label: 'Still open', action() {} }], 50, 50);
      await new Promise(requestAnimationFrame);
      const focused = document.activeElement;
      const expired = new AbortController();
      expired.abort();
      alertDialog('Stale error', 'Expired open', { signal: expired.signal });
      const menuKept = focused.closest('[role="menu"]') && focused === document.activeElement;
      closeMenu();
      for (let i = 0; i < 20; i++) toast('notice ' + i);
      const notices = [...document.querySelectorAll('#overlays .toast')].map(node => node.textContent);
      return { encrypted, reopened, during, after, menuKept, openerRestored, restored, retained, confirmed, dismissed, notices, refsDistinct };
    });
    assert.deepEqual(feedback, {
      encrypted: 1, reopened: 0, during: 2, after: 2, menuKept: true, openerRestored: true, restored: true, retained: true, confirmed: false, dismissed: true, notices: ['notice 19'], refsDistinct: true,
    });
    await page.waitForFunction(() => !!window.__app?.store?.get('fileInfo'), null, { timeout: 20000 });
    await page.waitForFunction(() => !!window.__app?.notes?.id, null, { timeout: 20000 });

    const result = await page.evaluate(async () => {
      const app = window.__app;
      await app.workspace.bind();
      if (!app.workspace.identity) throw new Error('workspace did not bind to sample');

      app.setLanguage('ja');
      app.setExplain(true);
      app.setTextSize('m');
      const scale = () => {
        const css = getComputedStyle(document.documentElement);
        return { code: parseFloat(css.getPropertyValue('--code-size')), line: parseFloat(css.getPropertyValue('--line-h')) };
      };
      const medium = scale();
      const initialOpenLabel = document.querySelector('#btn-open-2')?.textContent || '';

      const exported = await app.exportProjectFile();
      const baseProject = JSON.parse(await exported.text());
      const makeProjectFile = (settings, name) => {
        const project = structuredClone(baseProject);
        project.analysis = project.analysis || {};
        project.analysis.settings = settings;
        return new File([JSON.stringify(project)], name, { type: 'application/vnd.hex.project+json' });
      };

      await app.importProjectFile(makeProjectFile({ language: 'en', explain: false, textSize: 'xl' }, 'valid.hexproj'));
      const i18n = await import('/js/i18n.js');
      const root = document.documentElement;
      const valid = {
        prefs: { language: app.prefs.lang, explain: app.prefs.explain, textSize: app.prefs.textSize },
        activeLanguage: i18n.lang(),
        openLabel: document.querySelector('#btn-open-2')?.textContent || '',
        expectedOpenLabel: i18n.t('btn.open'),
        initialOpenLabel, medium, xl: scale(),
        explainAria: document.querySelector('#btn-explain')?.getAttribute('aria-pressed'),
        viewerShowNotes: app.viewer.showNotes,
        withNotes: root.classList.contains('with-notes'),
        sizeXl: root.classList.contains('size-xl'),
        otherSizes: ['s', 'm', 'l'].filter((size) => root.classList.contains(`size-${size}`)),
      };

      await app.importProjectFile(makeProjectFile({ language: 'fr', explain: 'false', textSize: 'xxl' }, 'invalid.hexproj'));
      const invalid = {
        prefs: { language: app.prefs.lang, explain: app.prefs.explain, textSize: app.prefs.textSize },
        activeLanguage: i18n.lang(),
        openLabel: document.querySelector('#btn-open-2')?.textContent || '',
        explainAria: document.querySelector('#btn-explain')?.getAttribute('aria-pressed'),
        viewerShowNotes: app.viewer.showNotes,
        withNotes: root.classList.contains('with-notes'),
        sizeXl: root.classList.contains('size-xl'),
      };
      return { valid, invalid };
    });

    assert.deepEqual(result.valid.prefs, { language: 'ja', explain: false, textSize: 'xl' });
    assert.equal(result.valid.activeLanguage, 'ja');
    assert.equal(result.valid.openLabel, result.valid.expectedOpenLabel);
    assert.equal(result.valid.openLabel, result.valid.initialOpenLabel);
    assert.equal(result.valid.explainAria, 'false');
    assert.equal(result.valid.viewerShowNotes, false);
    assert.equal(result.valid.withNotes, false);
    assert.equal(result.valid.sizeXl, true);
    assert.deepEqual(result.valid.otherSizes, []);
    assert.ok(result.valid.xl.code > result.valid.medium.code, 'XL must increase actual code font size');
    assert.ok(result.valid.xl.line > result.valid.medium.line, 'XL must increase actual disassembly line height');

    assert.deepEqual(result.invalid.prefs, { language: 'ja', explain: false, textSize: 'xl' });
    assert.equal(result.invalid.activeLanguage, 'ja');
    assert.equal(result.invalid.openLabel, result.valid.openLabel);
    assert.equal(result.invalid.explainAria, 'false');
    assert.equal(result.invalid.viewerShowNotes, false);
    assert.equal(result.invalid.withNotes, false);
    assert.equal(result.invalid.sizeXl, true);

    // REG-DELTA-REPLACE: an older file for the same binary used to silently
    // discard new work. Exercise the actual file picker and both dialog actions.
    const deltaJson = await page.evaluate(async () => {
      const app = window.__app;
      app.setLanguage('en'); // This separate scenario checks English copy; a project import must not select the locale.
      await app.analysisResumeReady;
      const addr = app.symbols.funcs[0];
      app.notes.setComment(addr, 'saved');
      app.notes.setName(addr, 'savedName');
      const { json } = await app.exportDeltaJson();
      app.notes.setName(addr, '');
      app.notes.setComment(addr, 'local');
      app.recordUndo({ type: 'comment', addr, before: 'old', after: 'local' });
      app.bookmarks.toggle(addr);
      app.patches.addDisabled(0n, [1], [1]);
      window.__hexUi.router.navigate('/advanced');
      return json;
    });
    const readEdits = () => page.evaluate(() => {
      const app = window.__app;
      const addr = app.symbols.funcs[0];
      return [app.notes.comment(addr), app.notes.nameOf(addr), app.bookmarks.has(addr),
        app.patches.totalSize, app.canUndoEdit(), app.canRedoEdit()];
    });
    const localEdits = ['local', null, true, 1, true, false];
    assert.deepEqual(await readEdits(), localEdits);
    // #10214: when removing a protected legacy session fails, the reset
    // must preserve live work and history, and must not claim success.
    await page.evaluate(() => {
      const app = window.__app;
      if (!app._currentDeltaKey()) throw new Error('missing delta key');
      app.deltaSession.remove = async () => false;
    });
    try {
      await page.locator('.ui-reset-file').click({ timeout: 5000 });
      await page.getByRole('alertdialog').getByRole('button', { name: 'Reset', exact: true }).click({ timeout: 4000 });
      await page.locator('.toast').filter({ hasText: /could not reset/i }).waitFor({ timeout: 3000 });
      assert.deepEqual(await readEdits(), localEdits);
      // REG-MESSAGE-PLAIN: "delta session" is our word, not the reader's. The
      // message still says that it failed and that nothing was lost.
      assert.match(await page.locator('.toast').innerText(), /could not reset\. your changes are still here/i);
    } finally {
      await page.evaluate(() => { delete window.__app.deltaSession.remove; });
    }
    const chooseDelta = async (raw = deltaJson) => {
      const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
      await page.getByText('Import changes (.json)', { exact: true }).click({ timeout: 5000 });
      await (await chooser).setFiles({ name: 'backup.hexdelta.json', mimeType: 'application/json', buffer: Buffer.from(raw) });
      const dialog = page.getByRole('alertdialog');
      await dialog.waitFor({ timeout: 4000 });
      return dialog;
    };
    // #10297: warn about the unknown target as well as any edit counts.
    const legacy = await chooseDelta(JSON.stringify({ ...JSON.parse(deltaJson), fingerprint:{} }));
    assert.match(await legacy.innerText(), /cannot verify.*file and slice/i);
    await legacy.getByRole('button', { name: 'Cancel' }).click();
    assert.deepEqual(await readEdits(), localEdits);
    const preview = await chooseDelta();
    const message = await preview.innerText();
    assert.match(message, /Add 1.*overwrite 1.*delete 2/i);
    assert.match(message, /bookmarks/i);
    assert.match(message, /patches/i);
    await preview.getByRole('button', { name: 'Cancel' }).click();
    assert.deepEqual(await readEdits(), localEdits);
    const guard = await page.evaluate(async json => {
      const app = window.__app;
      const refused = await app.importDeltaJson(json);
      const stale = await app.importDeltaJson(json, {
        confirmReplace() {
          app.notes.setComment(app.symbols.funcs[0], 'more recent');
          return true;
        },
      });
      return [refused.error, stale.error];
    }, deltaJson);
    assert.deepEqual(guard, ['delta-confirmation-required', 'delta-preview-changed']);
    assert.deepEqual(await readEdits(), ['more recent', null, true, 1, true, false]);
    // A synchronous refusal to save must not consume history or discard
    // the other categories that the user just reviewed.
    const saveFailure = await page.evaluate(async json => {
      const app = window.__app;
      const save = app.notes.save;
      try {
        app.notes.save = () => false;
        return (await app.importDeltaJson(json, { confirmReplace: () => true })).ok;
      } finally {
        app.notes.save = save;
      }
    }, deltaJson);
    assert.equal(saveFailure, false);
    assert.deepEqual(await readEdits(), ['more recent', null, true, 1, true, false]);
    const retry = await chooseDelta();
    await retry.getByRole('button', { name: 'Replace', exact: true }).click();
    await page.waitForFunction(() => !window.__app.canUndoEdit(), null, { timeout: 4000 });
    assert.deepEqual(await readEdits(), ['saved', 'savedName', false, 0, false, false]);

    // REG-IMPORT-HISTORY: editing A to B to C and reloading A must never
    // allow the old B/C to be replayed by either keyboard shortcut.
    const historyFile = await page.evaluateHandle(() => window.__app.exportProjectFile());
    // REG-COMMENT-UNDO-RECEIPT (#10285): edit through the real memo form and
    // wait for the primary save before applying history. The old synchronous
    // setters bypassed the editor's confirmation and replayed unconfirmed text.
    for (const after of ['B', 'C']) {
      await page.evaluate(async () => {
        const { showComment } = await import('/js/tools-base.js');
        showComment(window.__app, window.__app.symbols.funcs[0]);
      });
      const editor = page.locator('.sheet:not(.parked).sheet-form');
      await editor.locator('textarea').fill(after);
      await editor.getByRole('button', { name:'Save', exact:true }).click();
      await editor.waitFor({state:'detached'});
      await page.waitForFunction(after => {
        const app=window.__app, addr=app.symbols.funcs[0];
        return app.notes.comment(addr)===after && app.notes.confirmedComment(addr)===after;
      }, after);
    }
    const history = await page.evaluate(async file => {
      const app = window.__app;
      const addr = app.symbols.funcs[0];
      const state = () => [app.notes.comment(addr), app.canUndoEdit(), app.canRedoEdit()];
      const prepared = state();
      const undone = await app.undoEdit();
      const afterUndo = state();
      const redone = await app.redoEdit();
      const afterRedo = state();
      const undoneAgain = await app.undoEdit();
      const beforeImport = state();
      const badDelta = await app.importDeltaJson('{broken');
      let rejected = false;
      try { await app.importProjectFile(new Blob(['{broken'])); } catch { rejected = true; }
      const failed = state();
      await app.importProjectFile(file);
      return { prepared, undone, afterUndo, redone, afterRedo, undoneAgain, beforeImport,
        rejected, bad: badDelta.ok, failed, restored: state(), undo: await app.undoEdit(), redo: await app.redoEdit() };
    }, historyFile);
    await historyFile.dispose();
    assert.deepEqual(history, {
      prepared: ['C', true, false], undone: true, afterUndo: ['B', true, true],
      redone: true, afterRedo: ['C', true, false], undoneAgain: true, beforeImport: ['B', true, true],
      rejected: true, bad: false, failed: ['B', true, true],
      restored: ['saved', false, false], undo: false, redo: false,
    });

    // File-scoped UI should not confuse two distinct binaries with the same name.
    const lifecycle = await page.evaluate(async () => {
      const app = window.__app, router = window.__hexUi.router;
      const { buildSampleBinary } = await import('/js/sample.js');
      const { showNotes } = await import('/js/tools-base.js');
      const { closeAllSheets } = await import('/js/ui.js');
      app.setLanguage('en');
      const open = async (file) => {
        await app.openFile(file); await app.analysisResumeReady; await app.symbolsReady;
      };
      const bytes = buildSampleBinary();
      const a = new File([bytes, Uint8Array.of(1)], 'matching-name.bin');
      const b = new File([bytes, Uint8Array.of(2)], 'matching-name.bin');
      await open(a);
      // Recent investigations must follow the content identity, not the filename.
      const query = 'A-only documentation query';
      const visible = () => [...document.querySelectorAll('.ui-list-row-title')].some(n => n.textContent === query);
      const key = 'hex.ui.recentQueries:v2:' + app.backend.binaryId;
      sessionStorage.setItem(key, JSON.stringify([{ query }]));
      router.navigate('/investigate');
      const sawOwnHistory = visible();
      router.navigate('/code/' + app.symbols.funcs[0]);
      router.navigate('/settings');
      const info = document.querySelector('.ui-about-version');
      info.click();
      const dialog = document.querySelector('[role="alertdialog"]');
      const about = !!dialog?.textContent.includes('Capstone');
      dialog?.querySelector('button')?.click();
      await open(b);
      const historyEmpty = !router.canBack() && !router.canForward()
        && !router.historyEntries().back.length;
      router.navigate('/investigate');
      const queryIsolated = sawOwnHistory && !visible();
      const addr = app.symbols.funcs[0];
      const buttons = () => {
        showNotes(app);
        const row = [...document.querySelectorAll('.sheet:not(.parked) button')];
        const disabled = name => row.find(n => n.textContent === name)?.disabled;
        const result = [disabled('Export (backup)'), disabled('Clear all'), disabled('Import')];
        closeAllSheets();
        return result;
      };
      const empty = buttons();
      app.notes.setComment(addr, 'User annotation');
      const populated = buttons();
      const blob = await app.exportProjectFile();
      await app.openFile(new File([blob], 'saved.HEXPROJ'));
      const project = app.store.get('file') === b && app.notes.comment(addr) === 'User annotation'
        && document.querySelector('[role="alertdialog"]')?.textContent.includes('Import project');
      return { about, historyEmpty, queryIsolated, empty, populated, project };
    });
    assert.deepEqual(lifecycle, {
      about: true, historyEmpty: true, queryIsolated: true, empty: [true, true, false],
      populated: [false, false, false], project: true,
    });

    // REG-SAVED-PROTOTYPE-READBACK: a saved declaration is a user annotation,
    // not a reason to substitute every a1/a2 token in pseudo-C and its copy.
    await page.reload();
    await page.waitForFunction(() => !!window.__hexUi);
    const openPrototypeFile = () => page.evaluate(async () => {
      const app = window.__app;
      const bytes = (await import('/js/sample.js')).buildSampleBinary();
      await app.openFile(new File([bytes, Uint8Array.of(0x52, 0x42)], 'prototype-readback.bin'));
      await app.analysisResumeReady; await app.symbolsReady;
      await app.ensureFunctions(app.codeRegion());
    });
    await openPrototypeFile();
    const add = await page.evaluate(() => {
      const app = window.__app;
      const fn = app.symbols.functionList(app.codeRegion(), 20).find(f => f.name === '_add');
      app.v6.openTypeEditPopover({ va:fn.addr, kind:'function', name:fn.name });
      return String(fn.addr);
    });
    await page.locator('.hex-type-edit-input:visible').fill('int add(int left, int right)');
    await page.locator('.hex-btn-apply:visible').click();
    // REG-TYPE-PRIMARY-SAVE: the editor closes only once the type is saved,
    // and the type is still there after the page and the file open again.
    await page.locator('.hex-type-edit-popover').waitFor({state:'detached', timeout:5000});
    await page.reload();
    await page.waitForFunction(() => !!window.__hexUi);
    await openPrototypeFile();
    await page.evaluate(addr => window.__hexUi.router.navigate('/function/' + addr + '/pseudocode'), add);
    const notice = page.locator('.ui-user-prototype code');
    await notice.waitFor({state:'visible'});
    assert.equal(await notice.innerText(), 'int add(int left, int right)');
    assert.doesNotMatch(await page.locator('pre.ui-pseudocode').first().innerText(), /Saved declaration:|保存した宣言：/);

    // Self-authored inert symbol metadata; opening this sheet must not switch languages.
    await page.evaluate(async () => {
      window.__app.setLanguage('en');
      const {showCxxClasses} = await import('/js/tools-base.js');
      showCxxClasses({symbols:{names:['_ZTI4Unit'],addrs:[0x1000n]}});
    });
    const classSearch = page.getByPlaceholder('Filter by class name');
    await classSearch.waitFor({state:'visible'});
    await page.getByText('1 class', {exact:true}).waitFor();
    await page.getByText(/^No vtable found\s+·\s+RTTI present$/).waitFor();
    await classSearch.fill('no-matching-class');
    await classSearch.press('Enter');
    await page.getByText('0 classes', {exact:true}).waitFor();
    await classSearch.fill('Unit');
    await classSearch.press('Enter');
    await page.locator('.sheet:not(.parked)').getByText('Unit', {exact:true}).click();
    await page.getByText('No virtual method table was found for this class.', {exact:true}).waitFor();

    console.log(`project settings browser: PASS (${JSON.stringify(result.valid)})`);
  } finally {
    await context.close();
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
