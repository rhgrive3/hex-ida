import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { t, setLang } from '../js/i18n.js';
import { formatProjectError } from '../js/project/errors.js';
import { PatchSet } from '../js/patch.js';
import { BookmarkStore } from '../js/cache/delta-session.js';
import { App } from '../js/app.js';
import { NoteStore } from '../js/names.js';
import { isTruncatedWithoutFunctions } from '../js/ui/product-base.js';

const appSrc = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const productBaseSrc = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');

function makeClassList() {
  const set = new Set();
  return {
    add: (...cls) => { for (const c of cls) set.add(c); },
    remove: (...cls) => { for (const c of cls) set.delete(c); },
    toggle: (c, force) => { if (force === undefined) { if (set.has(c)) set.delete(c); else set.add(c); } else if (force) set.add(c); else set.delete(c); },
    contains: (c) => set.has(c),
  };
}

function makeMockStore(initial = {}) {
  const data = { ...initial };
  return {
    get: (k) => data[k],
    set: (patch) => Object.assign(data, patch),
    _data: data,
  };
}

test('i18n defines all Track 9 resilience keys in ja and en', () => {
  const keys = [
    'status.saveFailed',
    'err.fileLoading',
    'err.truncatedBannerTitle',
    'err.warningBannerTitle',
    'err.truncatedBannerDetail',
    'err.truncatedNoFunctions',
  ];
  for (const locale of ['ja', 'en']) {
    setLang(locale);
    for (const key of keys) {
      const value = t(key);
      assert.equal(typeof value, 'string');
      assert.ok(value.length > 0 && value !== key, `missing ${locale} translation for ${key}`);
    }
  }
  setLang('ja');
});

test('app.js preserves ProductWorkspace regex contracts and wires shared NotesIdbBackend', () => {
  assert.match(appSrc, /import\s*\{\s*isNotesIdbAvailable,\s*NotesIdbBackend\s*\}\s*from\s*'\.\/platform\/notes-idb\.js';/);
  assert.match(appSrc, /import\s*\{\s*formatProjectError\s*\}\s*from\s*'\.\/project\/errors\.js';/);
  assert.match(appSrc, /this\.notesIdb\s*=\s*isNotesIdbAvailable\(\)\s*\?\s*new NotesIdbBackend\(\)\s*:\s*null;/);
  assert.match(appSrc, /new ProductWorkspace\(this\)/);
  assert.match(appSrc, /this\.workspace\.setIdb\?\.\(this\.notesIdb\);/);
  assert.match(appSrc, /this\.workspace\.onAutosaveError\s*=\s*\(err\)\s*=>\s*this\._reportSaveError\(err\);/);
  assert.match(appSrc, /this\.workspace\.onAutosaveSuccess\s*=\s*\(\)\s*=>\s*this\._clearSaveError\(\);/);
  assert.match(appSrc, /workspace\?\.autosave\(/);
  assert.match(appSrc, /this\.workspace\?\.autosave\(\{\s*immediate:\s*true\s*\}\);/);
});

test('app.js replaces all 4 rename loops with _applySymbolRenames / renameMany', () => {
  assert.match(appSrc, /_applySymbolRenames\(entries,\s*\{\s*replace\s*=\s*false\s*\}\s*=\s*\{\}\)/);
  assert.match(appSrc, /this\.symbols\.renameMany\(entries,\s*\{\s*replace\s*\}\)/);
  const calls = appSrc.match(/this\._applySymbolRenames\(/g) || [];
  assert.ok(calls.length >= 5, `expected at least 5 _applySymbolRenames calls, got ${calls.length}`);
  assert.doesNotMatch(appSrc, /for\s*\(\s*const\s+\w+\s+of\s+(?:this\.)?notes\.nameEntries\(\)\s*\)\s*this\.symbols\.rename\(/);
});

test('app.js wires integrity banner and MH_OBJECT relocations in applySlice/openFile', () => {
  assert.match(appSrc, /integrityBanner:\s*\$\('integrity-banner'\)/);
  assert.match(appSrc, /this\.viewer\?\.setRelocations\?\.\(slice\?\.info\?\.relocations\s*\|\|\s*\[\],\s*\{\s*isRelocatableObject:\s*slice\?\.info\?\.filetype\s*===\s*1\s*\}\);/);
  const bannerCalls = appSrc.match(/this\._renderIntegrityBanner\(/g) || [];
  assert.ok(bannerCalls.length >= 2, 'expected _renderIntegrityBanner in both openFile and applySlice');
});

test('runtime: openFile openSeq race keeps fileLoading locked until latest open finishes, and onKey blocks shortcuts during fileLoading', async () => {
  const prevDoc = globalThis.document;
  const bodyClassList = makeClassList();
  const dispatched = [];
  globalThis.document = {
    body: { classList: bodyClassList },
    dispatchEvent: (ev) => dispatched.push(ev),
    getElementById: () => null,
  };
  try {
    const app = Object.create(App.prototype);
    app._openSequence = 0;
    app.store = makeMockStore({ fileLoading: false });
    app.dom = {
      app: { classList: makeClassList() },
      loading: { hidden: true },
      loadingText: { textContent: '' },
      integrityBanner: { hidden: true, textContent: '' },
    };
    const autosaveCalls = [];
    app.workspace = {
      autosave: (opts) => autosaveCalls.push(opts),
      invalidate: () => {},
      bind: async () => null,
    };
    app.flushDeltaSave = () => {};
    app.persistAnalysisSession = () => {};
    app.updateChrome = () => {};
    app.forgetSemantics = () => {};
    app.viewer = { setSymbols: () => {}, setRelocations: () => {}, invalidate: () => {} };
    app._resetDeltaReadiness = () => {};
    app._undoStack = [];
    app._redoStack = [];
    let disposedOldNotes = 0;
    app.notes = { dispose: () => { disposedOldNotes++; } };
    app.bookmarks = { clear: () => {} };
    app._createPatchSet = () => ({});
    app.applySlice = () => {};
    app.attachNotes = async () => null;
    app.analysisResume = { saveLastFile: async () => {}, updateLastFileMeta: async () => {} };
    app.restoreAnalysisSession = async () => false;
    app.restoreDeltaSession = async () => {};
    app._startV6AutoAnalysis = () => {};

    let resolveFirst, resolveSecond;
    let callCount = 0;
    app.backend = {
      gen: 0,
      binaryId: 'bin_sha256_' + 'a'.repeat(64),
      open: () => new Promise((resolve, reject) => {
        callCount++;
        if (callCount === 1) resolveFirst = { resolve, reject };
        else resolveSecond = { resolve, reject };
      }),
    };

    const f1 = { name: 'first.bin', size: 100 };
    const f2 = { name: 'second.bin', size: 200 };
    const p1 = app.openFile(f1);
    assert.equal(app.store.get('fileLoading'), true);
    assert.equal(app.dom.app.classList.contains('is-file-loading'), true);
    assert.equal(bodyClassList.contains('is-file-loading'), true);
    assert.deepEqual(autosaveCalls[0], { immediate: true });

    // onKey must block shortcuts while fileLoading is true
    let keyPrevented = false;
    app.onKey({
      defaultPrevented: false,
      key: 'f',
      metaKey: true,
      ctrlKey: false,
      target: null,
      preventDefault: () => { keyPrevented = true; },
    });
    assert.equal(keyPrevented, true, 'onKey must preventDefault and return while fileLoading is true');

    // Start second openFile while first is still pending
    const p2 = app.openFile(f2);
    assert.equal(app._openSequence, 2);

    // First fails as stale; its finally must NOT clear fileLoading because openSeq (1) !== _openSequence (2)
    resolveFirst.reject(Object.assign(new Error('stale'), { stale: true }));
    await p1;
    assert.equal(app.store.get('fileLoading'), true, 'stale first openFile must not unlock active second openFile');
    assert.equal(bodyClassList.contains('is-file-loading'), true);

    // Second succeeds and unlocks cleanly
    app.backend.gen = 2;
    resolveSecond.resolve({ name: 'second.bin', size: 200, slices: [] });
    await p2;
    assert.equal(app.store.get('fileLoading'), false);
    assert.equal(app.dom.app.classList.contains('is-file-loading'), false);
    assert.equal(bodyClassList.contains('is-file-loading'), false);
    assert.equal(disposedOldNotes, 1, 'previous NoteStore must be disposed before replacing with EMPTY_NOTES');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('runtime: _reportSaveError throttles toasts (10s), deduplicates #st-right badge, and _clearSaveError restores clean state', () => {
  setLang('ja');
  const prevDoc = globalThis.document;
  const toasts = [];
  const makeNode = (tag) => ({
    tagName: tag,
    className: '',
    textContent: '',
    classList: makeClassList(),
    setAttribute: () => {},
    append: (...nodes) => { for (const n of nodes) toasts.push(n); },
    remove: () => {},
    querySelector: () => null,
  });
  const overlays = makeNode('div');
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    body: overlays,
  };
  const app = Object.create(App.prototype);
  app._lastSaveErrorToastAt = 0;
  app._saveErrorActive = false;
  app._lastSaveErrorMessage = '';
  const stClass = makeClassList();
  app.dom = { stRight: { textContent: '1 / 100', title: '', classList: stClass } };

  const realNow = Date.now;
  let fakeNow = 20_000;
  Date.now = () => fakeNow;
  try {
    app._reportSaveError({ code: 'QUOTA_EXCEEDED' });
    assert.equal(app._saveErrorActive, true);
    assert.equal(stClass.contains('status-save-error'), true);
    assert.equal(app.dom.stRight.textContent, `1 / 100 · ${t('status.saveFailed')}`);
    assert.equal(app._lastSaveErrorToastAt, 20_000);
    assert.equal(toasts.length, 1);
    const firstToastText = toasts[0].textContent;
    assert.equal(firstToastText, formatProjectError({ code: 'QUOTA_EXCEEDED' }, 'ja'));
    assert.doesNotMatch(app.dom.stRight.title, /QUOTA_EXCEEDED/);

    // Calling again within 10s must NOT duplicate badge or update toast
    fakeNow = 25_000;
    app._reportSaveError({ code: 'TOO_LARGE' });
    assert.equal(app.dom.stRight.textContent, `1 / 100 · ${t('status.saveFailed')}`);
    assert.equal(app._lastSaveErrorToastAt, 20_000, 'toast must be throttled within 10s window');
    assert.equal(toasts[0].textContent, firstToastText, 'throttled call must not replace active toast');

    // Calling after 10s updates toast with the new formatted message
    fakeNow = 31_000;
    app._reportSaveError({ code: 'IDB_ERROR' });
    assert.equal(app._lastSaveErrorToastAt, 31_000, 'toast should fire again after 10s window');
    assert.equal(toasts[0].textContent, formatProjectError({ code: 'IDB_ERROR' }, 'ja'));

    // _clearSaveError restores clean status text and removes class
    app._clearSaveError();
    assert.equal(app._saveErrorActive, false);
    assert.equal(stClass.contains('status-save-error'), false);
    assert.equal(app.dom.stRight.textContent, '1 / 100');
    assert.equal(app.dom.stRight.title, '');
  } finally {
    Date.now = realNow;
    globalThis.document = prevDoc;
  }
});

test('runtime: _renderIntegrityBanner differentiates truncated vs warning-only titles, deduplicates warnings, and hides on clean files', () => {
  setLang('ja');
  const app = Object.create(App.prototype);
  const banner = { hidden: true, textContent: '', ownerDocument: null };
  app.dom = { integrityBanner: banner };

  // Truncated file -> truncatedBannerTitle
  app._renderIntegrityBanner({ truncated: true, warnings: ['seg overflow', 'seg overflow'] }, { info: { diagnostics: ['seg overflow', 'bad lc'] } });
  assert.equal(banner.hidden, false);
  assert.ok(banner.textContent.includes(t('err.truncatedBannerTitle')));
  assert.ok(banner.textContent.includes('seg overflow / bad lc'), 'warnings must be deduplicated');

  // Non-truncated file with warnings only -> warningBannerTitle
  app._renderIntegrityBanner({ truncated: false, warnings: ['non-fatal note'] }, null);
  assert.equal(banner.hidden, false);
  assert.ok(banner.textContent.includes(t('err.warningBannerTitle')));
  assert.ok(!banner.textContent.includes(t('err.truncatedBannerTitle')));

  // Clean file -> hidden
  app._renderIntegrityBanner({ truncated: false, warnings: [] }, { info: { diagnostics: [] } });
  assert.equal(banner.hidden, true);
  assert.equal(banner.textContent, '');
});

test('runtime: attachNotes disposes notes when hydrateFromIdb throws and remote-sync skips scheduleDeltaSave/autosave', async () => {
  const prevDoc = globalThis.document;
  globalThis.document = { dispatchEvent: () => {} };
  try {
    const file = new Blob([new Uint8Array([1, 2, 3, 4])]);
    file.name = 'test.bin';
    const info = { name: 'test.bin', size: 4, slices: [{ offset: 0n, size: 4n, info: { uuid: 'U1' } }] };

    // 1. hydrateFromIdb throws -> NoteStore is disposed before returning null
    let disposeCalls = 0;
    const origDispose = NoteStore.prototype.dispose;
    const origHydrate = NoteStore.prototype.hydrateFromIdb;
    NoteStore.prototype.dispose = function (...args) { disposeCalls++; return origDispose.apply(this, args); };
    NoteStore.prototype.hydrateFromIdb = async () => { throw new Error('idb-boom'); };
    try {
    const appFail = Object.create(App.prototype);
    appFail.store = makeMockStore({ file, sliceIndex: 0 });
    appFail.backend = { gen: 1, ensureBinaryId: async () => 'bin_sha256_' + '1'.repeat(64) };
    appFail.notes = null;
    appFail.notesIdb = {
      loadStore: async () => { throw new Error('idb-boom'); },
    };
    appFail._reportSaveError = () => {};
    appFail._clearSaveError = () => {};
    const resFail = await appFail.attachNotes(file, info, 0, 1);
    assert.equal(resFail, null, 'attachNotes must return null when hydrateFromIdb throws');
    assert.equal(appFail.notes, null, 'failed notes must not be assigned to app.notes');
    assert.equal(disposeCalls, 1, 'notes.dispose() must be called in catch when hydrateFromIdb throws');
    } finally {
      NoteStore.prototype.dispose = origDispose;
      NoteStore.prototype.hydrateFromIdb = origHydrate;
    }

    // 2. Successful attachNotes + remote-sync skips scheduleDeltaSave & workspace.autosave
    const appOk = Object.create(App.prototype);
    appOk.store = makeMockStore({ file, sliceIndex: 0 });
    appOk.backend = { gen: 1, ensureBinaryId: async () => 'bin_sha256_' + '2'.repeat(64) };
    appOk.notes = null;
    appOk.notesIdb = null;
    let deltaSaves = 0;
    let autosaves = 0;
    let renameManyCalls = 0;
    let invalidates = 0;
    appOk.scheduleDeltaSave = () => { deltaSaves++; };
    appOk.workspace = { autosave: () => { autosaves++; } };
    appOk.symbols = { renameMany: () => { renameManyCalls++; return 1; } };
    appOk.viewer = { setSymbols: () => {}, invalidate: () => { invalidates++; } };
    appOk.syncSymbolsStore = () => {};
    appOk.updateChrome = () => {};
    appOk._reportSaveError = () => {};
    appOk._clearSaveError = () => {};

    const attached = await appOk.attachNotes(file, info, 0, 1);
    assert.ok(attached, 'attachNotes must return attached NoteStore');
    const initialRenameMany = renameManyCalls;
    attached.onChange({ kind: 'remote-sync', remote: true });
    assert.equal(deltaSaves, 0, 'remote-sync must NOT trigger scheduleDeltaSave');
    assert.equal(autosaves, 0, 'remote-sync must NOT trigger workspace.autosave');
    assert.equal(renameManyCalls, initialRenameMany + 1, 'remote-sync must batch-update symbols via renameMany');
    assert.ok(invalidates >= 1, 'remote-sync must invalidate viewer');

    // Local change triggers both
    attached.onChange({ kind: 'name', remote: false });
    assert.equal(deltaSaves, 1);
    assert.equal(autosaves, 1);
    attached.dispose?.();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('runtime: isTruncatedWithoutFunctions avoids false positive before symbolsReady when canDisassemble is true', () => {
  const truncatedInfo = { truncated: true, slices: [{ info: { truncated: true } }] };

  // Still analyzing (canDisassemble: true, symbolsReady: false) -> must NOT block
  assert.equal(isTruncatedWithoutFunctions({
    store: makeMockStore({ fileInfo: truncatedInfo, sliceIndex: 0, canDisassemble: true, symbolsReady: false }),
    symbols: { functionCount: 0 },
  }), false);

  // Analysis finished (symbolsReady: true) with 0 functions -> MUST block
  assert.equal(isTruncatedWithoutFunctions({
    store: makeMockStore({ fileInfo: truncatedInfo, sliceIndex: 0, canDisassemble: true, symbolsReady: true }),
    symbols: { functionCount: 0 },
  }), true);

  // Cannot disassemble (canDisassemble: false) with 0 functions -> MUST block even if symbolsReady is false
  assert.equal(isTruncatedWithoutFunctions({
    store: makeMockStore({ fileInfo: truncatedInfo, sliceIndex: 0, canDisassemble: false, symbolsReady: false }),
    symbols: { functionCount: 0 },
  }), true);

  // Analysis finished with >0 functions -> must NOT block
  assert.equal(isTruncatedWithoutFunctions({
    store: makeMockStore({ fileInfo: truncatedInfo, sliceIndex: 0, canDisassemble: true, symbolsReady: true }),
    symbols: { functionCount: 3 },
  }), false);
});

test('product-base.js guards fileLoading, truncated-zero-function goals, and uses formatProjectError everywhere', () => {
  assert.match(productBaseSrc, /import\s*\{\s*formatProjectError\s*\}\s*from\s*'\.\.\/project\/errors\.js';/);
  assert.match(productBaseSrc, /function guardFileLoading\(app\)/);
  assert.match(productBaseSrc, /export function isTruncatedWithoutFunctions\(app\)/);
  assert.match(productBaseSrc, /function guardGoalAction\(app\)/);
  assert.match(productBaseSrc, /function buildTruncatedGoalWarning\(\)/);
  assert.match(productBaseSrc, /function requireFile\(app,\s*action\)\s*\{\s*if\s*\(guardFileLoading\(app\)\)\s*return null;/);
  assert.match(productBaseSrc, /function runInvestigation\(app,\s*query\)\s*\{\s*if\s*\(!guardGoalAction\(app\)\)\s*return null;/);

  const formatCalls = productBaseSrc.match(/formatProjectError\(/g) || [];
  assert.ok(formatCalls.length >= 6, `expected formatProjectError in all project/delta handlers, got ${formatCalls.length}`);

  const warnCalls = productBaseSrc.match(/buildTruncatedGoalWarning\(\)/g) || [];
  assert.ok(warnCalls.length >= 2, `expected buildTruncatedGoalWarning in quickstart & investigate, got ${warnCalls.length}`);

  // Verify formatProjectError hides raw codes
  const jaQuota = formatProjectError({ code: 'QUOTA_EXCEEDED' }, 'ja');
  assert.doesNotMatch(jaQuota, /QUOTA_EXCEEDED/);
  assert.match(jaQuota, /保存容量|書き出し/);
});

test('runtime: openFile unlocks fileLoading in finally even when setBusy or updateChrome throws before backend.open', async () => {
  const prevDoc = globalThis.document;
  const bodyClassList = makeClassList();
  globalThis.document = {
    body: { classList: bodyClassList },
    dispatchEvent: () => {},
    getElementById: () => null,
  };
  try {
    const app = Object.create(App.prototype);
    app._openSequence = 0;
    app.store = makeMockStore({ fileLoading: false });
    app.dom = {
      app: { classList: makeClassList() },
      loading: { hidden: true },
      loadingText: { textContent: '' },
    };
    app.workspace = { autosave: () => {} };
    app.flushDeltaSave = () => {};
    app.persistAnalysisSession = () => {};
    let busyCalls = 0;
    app.setBusy = (on) => {
      busyCalls++;
      if (on) throw new Error('setBusy-boom');
    };
    app.updateChrome = () => {};

    await assert.rejects(() => app.openFile({ name: 'bad.bin', size: 10 }), /setBusy-boom/);
    assert.equal(busyCalls, 2, 'finally must still call setBusy(false)');
    assert.equal(app.store.get('fileLoading'), false, 'fileLoading must be unlocked when setup throws');
    assert.equal(app.dom.app.classList.contains('is-file-loading'), false);
    assert.equal(bodyClassList.contains('is-file-loading'), false);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('runtime: _clearSaveError removes previously attached badge after language switch and openFile clears save error on new file', async () => {
  setLang('ja');
  const prevDoc = globalThis.document;
  const makeNode = (tag) => ({
    tagName: tag,
    className: '',
    textContent: '',
    classList: makeClassList(),
    setAttribute: () => {},
    append: () => {},
    remove: () => {},
    querySelector: () => null,
  });
  const overlays = makeNode('div');
  const bodyClassList = makeClassList();
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => (id === 'overlays' ? overlays : null),
    body: { ...overlays, classList: bodyClassList },
    dispatchEvent: () => {},
  };
  try {
    const app = Object.create(App.prototype);
    app._lastSaveErrorToastAt = 0;
    app._saveErrorActive = false;
    app._lastSaveErrorMessage = '';
    app._saveErrorBadgeText = '';
    const stClass = makeClassList();
    app.dom = {
      stRight: { textContent: '1 / 100', title: '', classList: stClass },
      app: { classList: makeClassList() },
      loading: { hidden: true },
      loadingText: { textContent: '' },
      integrityBanner: { hidden: true, textContent: '' },
    };

    // 1. Report error in ja, switch language to en, then clear -> ja badge must still be stripped
    app._reportSaveError({ code: 'QUOTA_EXCEEDED' });
    assert.equal(app.dom.stRight.textContent, `1 / 100 · ${t('status.saveFailed')}`);
    setLang('en');
    app._clearSaveError();
    assert.equal(app._saveErrorActive, false);
    assert.equal(app._saveErrorBadgeText, '');
    assert.equal(stClass.contains('status-save-error'), false);
    assert.equal(app.dom.stRight.textContent, '1 / 100');
    assert.equal(app.dom.stRight.title, '');

    // 2. Report error, then open a new file -> save error must be cleared during new file init
    app._reportSaveError({ code: 'IDB_ERROR' });
    assert.equal(app._saveErrorActive, true);
    assert.equal(stClass.contains('status-save-error'), true);

    app._openSequence = 0;
    app.store = makeMockStore({ fileLoading: false });
    app.workspace = { autosave: () => {}, invalidate: () => {}, bind: async () => null };
    app.flushDeltaSave = () => {};
    app.persistAnalysisSession = () => {};
    app.updateChrome = () => {};
    app.forgetSemantics = () => {};
    app.viewer = { setSymbols: () => {}, setRelocations: () => {}, invalidate: () => {} };
    app._resetDeltaReadiness = () => {};
    app._undoStack = [];
    app._redoStack = [];
    app.notes = { dispose: () => {} };
    app.bookmarks = { clear: () => {} };
    app._createPatchSet = () => ({});
    app.applySlice = () => {};
    app.attachNotes = async () => null;
    app.analysisResume = { saveLastFile: async () => {}, updateLastFileMeta: async () => {} };
    app.restoreAnalysisSession = async () => false;
    app.restoreDeltaSession = async () => {};
    app._startV6AutoAnalysis = () => {};
    app.backend = {
      gen: 1,
      binaryId: 'bin_sha256_' + 'c'.repeat(64),
      open: async () => ({ name: 'next.bin', size: 64, slices: [] }),
    };

    await app.openFile({ name: 'next.bin', size: 64 });
    assert.equal(app._saveErrorActive, false, 'openFile must clear previous file save error');
    assert.equal(stClass.contains('status-save-error'), false);
    assert.equal(app.dom.stRight.textContent, '1 / 100');
    assert.equal(app.dom.stRight.title, '');
  } finally {
    setLang('ja');
    globalThis.document = prevDoc;
  }
});

test('product-base.js capture-phase shortcut guards fileLoading and tools-base.js guards EMPTY_INDEX on notes import/clear', () => {
  assert.match(
    productBaseSrc,
    /const shortcut = \(event\) => \{\s*if \(isFileLoading\(app\)\) return;/,
    'capture-phase shortcut handler must block shortcuts during fileLoading',
  );

  const toolsBaseSrc = fs.readFileSync(new URL('../js/tools-base.js', import.meta.url), 'utf8');
  assert.match(toolsBaseSrc, /import\s*\{\s*EMPTY_INDEX\s*\}\s*from\s*'\.\/symbols\.js';/);
  const applyCalls = toolsBaseSrc.match(/app\._applySymbolRenames\(/g) || [];
  assert.ok(applyCalls.length >= 2, `expected _applySymbolRenames in both notes import and clear-all, got ${applyCalls.length}`);
  const emptyGuards = toolsBaseSrc.match(/app\.symbols\s*&&\s*app\.symbols\s*!==\s*EMPTY_INDEX/g) || [];
  assert.ok(emptyGuards.length >= 2, `expected EMPTY_INDEX guard in both fallback paths, got ${emptyGuards.length}`);
});

test('attached notes resume a failed delta restore once and keep intervening edits', async () => {
  const file = Object.assign(new Blob(['test']), { name:'recovery.bin' });
  const info = { name:file.name, size:4, slices:[] };
  const store = makeMockStore({ file, fileInfo:info, sliceIndex:0, currentAddress:1n });
  let offline = true, loads = 0, saves = 0;
  const restored = Promise.withResolvers();
  const applied = [], saved = [], errors = [];
  const app = Object.assign(Object.create(App.prototype), {
    store, backend:{gen:1,ensureBinaryId:async ()=>'bin_sha256_' + '1'.repeat(64)},
    notesIdb:{async loadStore() {
      if (offline) throw new Error('temporarily offline');
      return {found:true, meta:{revision:1}, entries:{comments:new Map([['7','primary']])}};
    }},
    _currentDeltaKey:()=> 'recovery', _isEphemeralMode:()=>false,
    _reportSaveError(){}, _clearSaveError(){}, _reportRestoreError:e=>errors.push(e),
    deltaSession:{
      async load() {
        loads++;
        return {savedCount:1,delta:{comments:{7:'stale'},bookmarks:[],projectAnnotations:['prior']},
          resume:{lastAddress:2n,explorerSort:'name'}};
      },
      async save(key, record) { saved.push(record); return true; },
    },
    scheduleDeltaSave() { if (this._isDeltaReady()) saves++; },
    _applyDeltaRecord(record, options) { applied.push({record,options}); restored.resolve(); },
  });
  const notes = await app.attachNotes(file,info,0,1);
  try {
    assert.ok(notes);
    assert.equal(await app.restoreDeltaSession(),null);
    assert.ok(errors.length);
    assert.equal(await app.flushDeltaSave(),false);
    assert.equal(saved.length,0);
    store.set({currentAddress:9n});
    app.projectAnnotations = ['new edit'];
    offline=false;
    await notes.hydrateFromIdb();
    await restored.promise;
    assert.equal(app._isDeltaReady(),true);
    assert.equal(applied.length,1);
    assert.equal(applied[0].options.restoreNavigation,false);
    assert.deepEqual(applied[0].record.delta.projectAnnotations,['prior','new edit']);
    assert.equal(applied[0].record.resume.explorerSort,'name');
    assert.equal(notes.comment(7n),'primary');
    assert.equal(saves,1);
    assert.equal(await app.flushDeltaSave(),true);
    assert.equal(saved[0].resume.lastAddress,9n);
    assert.equal(saved[0].delta.comments['7'],'primary');
    const previous=loads;
    await notes.hydrateFromIdb();
    assert.equal(loads,previous);
    assert.equal(applied.length,1);
  } finally { notes?.dispose(); }
});

test('pending restore replays individual edits and does not save a lossy patch merge', async () => {
  const store = makeMockStore({fileInfo:{name:'edits.bin',size:256},sliceIndex:0});
  const notes = {requiresAtomicMirrorSeed:true, needsMirrorSeedRecovery:true,
    async hydrateFromIdb() { return {error:new Error('offline')}; }};
  const patches = new PatchSet(), bookmarks = new BookmarkStore();
  const saved = [], errors = [];
  const backup = {
    patches:[{offset:16n,before:[0,0],after:[1,1]},{offset:48n,before:[0],after:[3]}],
    bookmarks:[{addr:16n},{addr:48n}],
    projectAnnotations:[{id:'prior'},{id:'edited',value:'old'},{id:'deleted'}],
    displayHints:{saved:'yes',deleted:'yes'},
  };
  const hints = {deleted:'yes'};
  const app = Object.assign(Object.create(App.prototype), {
    store,notes,patches,bookmarks,backend:{gen:1},_currentDeltaKey:()=> 'key',_isEphemeralMode:()=>false,
    projectAnnotations:[{id:'edited',value:'old'},{id:'deleted'}],
    v6:{exportV2DeltaFields:()=>({displayHints:{...hints}}),
      importV2DeltaFields(delta) { Object.assign(hints,delta.displayHints); }},
    _reportRestoreError:e=>errors.push(e),scheduleDeltaSave(){},updateChrome(){},
    deltaSession:{async load(){return {delta:backup};},async save(key,record){saved.push(record);return true;}},
  });
  patches.add(48n,[0],[3]);
  bookmarks.toggle(48n);
  assert.equal(await app.restoreDeltaSession(),null);
  assert.match(errors[0].message,/offline/);
  patches.clear();
  patches.add(32n,[0],[2]);
  patches.add(17n,[0],[7]);
  bookmarks.toggle(48n);
  bookmarks.toggle(32n);
  app.projectAnnotations[0].value = 'updated';
  app.projectAnnotations.splice(1,1,{id:'new'});
  delete hints.deleted;
  hints.live = 'yes';
  Object.assign(notes,{needsMirrorSeedRecovery:false,hasAuthoritativeNoteSnapshot:true});
  assert.equal(await app.restoreDeltaSession(),null);
  assert.match(errors[1].message,/overlaps/);
  assert.deepEqual(patches.list().map(p=>p.offset),[17n,32n]);
  assert.equal(await app.flushDeltaSave(),false);
  assert.equal(saved.length,0);
  patches.remove(17n);
  assert.ok(await app.restoreDeltaSession());
  assert.equal(await app.flushDeltaSave(),true);
  const {delta} = saved[0];
  assert.deepEqual(delta.patches.map(p=>[p.offset,p.after]),[[16n,[1,1]],[32n,[2]]]);
  assert.deepEqual(delta.bookmarks.map(b=>b.addr),[16n,32n]);
  assert.deepEqual(delta.projectAnnotations,[{id:'prior'},{id:'edited',value:'updated'},{id:'new'}]);
  assert.deepEqual(delta.displayHints,{saved:'yes',live:'yes'});
});

test('pending recovery on a later edit is coalesced and fenced by file and slice', async (t) => {
  t.mock.timers.enable({apis:['setTimeout']});
  const info = {}, notes = {requiresAtomicMirrorSeed:true, needsMirrorSeedRecovery:true,
    async hydrateFromIdb() { return {error:new Error('offline')}; }};
  const store=makeMockStore({fileInfo:info,sliceIndex:0});
  let loads=0;
  const app=Object.assign(Object.create(App.prototype), {
    notes,store,backend:{gen:1},_currentDeltaKey:()=> 'key',_isEphemeralMode:()=>false,
    deltaSession:{async load(){ loads++; return {delta:{},savedCount:0}; }},
    _reportRestoreError(){},_applyDeltaRecord(){},
  });
  await app.restoreDeltaSession();
  assert.equal(loads,1);
  assert.equal(app.scheduleDeltaSave(),false);
  assert.equal(app.scheduleDeltaSave(),false);
  store.set({sliceIndex:1});
  t.mock.timers.tick(400);
  assert.equal(loads,1);
  store.set({sliceIndex:0});
  notes.needsMirrorSeedRecovery=false;
  notes.hasAuthoritativeNoteSnapshot=true;
  // A blocked write still permits a read of the surviving fallback.
  app.deltaSession.isSaveBlocked = () => true;
  app.scheduleDeltaSave();
  app.scheduleDeltaSave();
  t.mock.timers.tick(400);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(loads,2);
  assert.equal(app._isDeltaReady(),true);
  assert.equal(app.scheduleDeltaSave(),false);
  assert.equal(app._deltaSaveTimer,null);
  assert.equal(await app.flushDeltaSave(),false);
  app._resetDeltaReadiness();
  assert.equal(app._pendingDeltaRecovery,null);
  assert.equal(app._deltaSaveTimer,null);
});

function mockHistoryDom() {
  const prevDoc=globalThis.document, prevRaf=globalThis.requestAnimationFrame;
  class HistoryNode {
    constructor(tag) {
      this.tag=tag; this.childNodes=[]; this.parent=null; this.classList=makeClassList();
      this.attributes=new Map(); this.listeners=new Map(); this.dataset={}; this.style={};
      this.value=''; this.disabled=false; this._text='';
    }
    get isConnected() { return this===overlay || !!this.parent?.isConnected; }
    get textContent() { return this._text+this.childNodes.map(n=>n.textContent).join(''); }
    set textContent(value) { this.replaceChildren(); this._text=String(value); }
    append(...nodes) {
      for(const node of nodes){node.remove();node.parent=this;this.childNodes.push(node);}
    }
    replaceChildren(...nodes) {
      for(const node of [...this.childNodes])node.remove();
      this._text='';this.append(...nodes);
    }
    remove() {
      if(!this.parent)return;
      this.parent.childNodes=this.parent.childNodes.filter(n=>n!==this);
      this.parent=null;
    }
    setAttribute(k,v){this.attributes.set(k,v);}
    removeAttribute(k){this.attributes.delete(k);}
    getAttribute(k){return this.attributes.get(k)??null;}
    addEventListener(k,fn){this.listeners.set(k,fn);}
    focus(){}
    click(){if(!this.disabled)this.listeners.get('click')?.();}
    querySelectorAll(tag){
      const match=node=>tag.startsWith('.')?(node.className||'').split(' ').includes(tag.slice(1)):node.tag===tag;
      return this.childNodes.flatMap(node=>[...(match(node)?[node]:[]),...node.querySelectorAll(tag)]);
    }
    querySelector(tag){return this.querySelectorAll(tag)[0]??null;}
  }
  const overlay=new HistoryNode('div');
  globalThis.document={activeElement:null,documentElement:new HistoryNode('html'),
    createElement:tag=>new HistoryNode(tag),createElementNS:(_ns,tag)=>new HistoryNode(tag),
    getElementById:id=>id==='overlays'?overlay:null,addEventListener(){},removeEventListener(){}};
  globalThis.requestAnimationFrame=()=>1;
  return {overlay,settle:()=>new Promise(resolve=>setImmediate(resolve)),restore:()=>{
    globalThis.document=prevDoc;
    globalThis.requestAnimationFrame=prevRaf;
  }};
}

// REG-SNAPSHOT-LOAD-RETRY: use the real history sheet with a synthetic
// workspace. No binary is loaded; the deferred IDB open/list is the only fake
// storage boundary. This lock regression also runs without Playwright.
test('runtime: failed initial snapshot load can be retried without losing the draft', async () => {
  const {openProjectHistory}=await import('../js/ui/project-history.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const {settle,restore}=mockHistoryDom();
  try {
    for(const failure of ['open','list','stale']){
      let attempts=0, transactions=0, current=true, first, releaseRetry;
      const cause=new Error('temporary connection problem');
      const db={transaction(){
        transactions++;
        if(failure==='list'&&transactions===1)throw cause;
        const tx={objectStore(){return {get(){
          const req={};
          queueMicrotask(()=>{req.result={versions:[]};req.onsuccess();tx.oncomplete();});
          return req;
        }};}};
        return tx;
      }};
      const workspace={
        historyBinding:()=>({owner:'synthetic',guard:()=>{
          if(!current)throw Object.assign(new Error('stale owner'),{code:'HEX_WORKSPACE_STALE'});
        }}),
        idb:{open(){
          attempts++;
          if(attempts===1)return new Promise((resolve,reject)=>{first=()=>failure==='list'?resolve(db):reject(cause);});
          return new Promise(resolve=>{releaseRetry=()=>resolve(db);});
        }},
      };
      try {
        const sheet=openProjectHistory({workspace},(_ja,en)=>en), body=sheet.body;
        const button=label=>body.querySelectorAll('button').find(b=>b.textContent===label);
        const name=body.querySelector('input'), save=button('Save current state');
        const status=body.querySelectorAll('p').find(n=>n.getAttribute('role')==='status');
        name.value='draft while waiting';name.listeners.get('input')();
        assert.equal(save.disabled,true);
        first();await settle();
        assert.equal(status.textContent,'Operation failed: temporary connection problem');
        assert.equal(save.disabled,true);
        assert.equal(name.value,'draft while waiting');
        const retry=button('Retry loading snapshots');
        assert.ok(retry,`missing Retry after ${failure} failure`);
        assert.equal(retry.disabled,false);
        if(failure==='stale'){
          current=false;retry.click();await settle();
          assert.match(status.textContent,/file or history changed/i);
          assert.equal(button('Retry loading snapshots'),undefined);
          assert.equal(save.disabled,true);
          assert.equal(attempts,1);
          assert.equal(name.value,'draft while waiting');
          continue;
        }
        retry.click();
        assert.equal(retry.disabled,true);
        assert.equal(save.disabled,true);
        retry.click();
        assert.equal(attempts,2,'disabled retry must not start another operation');
        releaseRetry();await settle();
        assert.equal(button('Retry loading snapshots'),undefined);
        assert.equal(status.textContent,'');
        assert.equal(save.disabled,false);
        assert.equal(name.value,'draft while waiting');
        assert.match(body.textContent,/No snapshots yet\./);
      } finally {closeAllSheets();}
    }
  } finally {restore();}
});

// REG-SNAPSHOT-RECOVERY-FEEDBACK: exercise the actual confirmation and
// named-version read/verify path. Only the browser storage boundary is fake.
test('runtime: named snapshot recovery errors are localized and preserve edits', async () => {
  const {openProjectHistory}=await import('../js/ui/project-history.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const {packVersion,readVersion}=await import('../js/project/named-versions.js');
  const owner='synthetic-notes',key=(kind,id='')=>JSON.stringify(['hex.named-versions.v1',owner,kind,id]);
  const text=note=>JSON.stringify({format:'hexproj',binary:{hash:owner,embedded:false},user:{comments:[note]}});
  const bad=await packVersion(text('snapshot note')), good=await packVersion(text('backup note'));
  const snapshot={id:'target',name:'Target',at:1,refs:bad.refs,manifestDigest:bad.manifestDigest};
  const backup={id:'backup',name:'Backup',at:2,refs:good.refs,manifestDigest:good.manifestDigest};
  const [damagedHash]=[...bad.unique].find(([,v])=>v==='["snapshot note"]');
  const cases=[
    ['missing','この保存世代は見つかりません。画面を開き直して一覧を更新してください。','This snapshot is no longer available. Reopen this panel to refresh the list.'],
    ['incomplete','保存世代のデータが不完全または破損しているため、復元できませんでした。現在の編集は変更していません。別の保存世代または .hexproj のバックアップを使ってください。','This snapshot is incomplete or damaged and could not be restored. Your current edits have not changed. Use another snapshot or a .hexproj backup.'],
    ['mark','保存世代のデータの破損を確認しましたが、保存領域にその情報を記録できませんでした。現在の編集は変更していません。ブラウザの保存領域を確認して再試行するか、別の保存世代または .hexproj のバックアップを使ってください。','The snapshot is damaged, but browser storage could not record the damage. Your current edits have not changed. Check browser storage and retry, or use another snapshot or a .hexproj backup.'],
  ];
  cases.push(['corrupt',...cases[1].slice(1)]);
  const observed=[];
  const {overlay,settle,restore}=mockHistoryDom();
  try {
    for(const locale of ['ja','en']) for(const [failure,ja,en] of cases){
      const records=new Map([[key('manifest'),{versions:[snapshot,backup]}]]);
      for(const [hash,payload] of [...bad.unique,...good.unique])records.set(key('part',hash),{payload});
      let writes=0,imports=0,flushes=0,live='unsaved note';
      const db={transaction(_store,mode){
        if(mode==='readwrite'&&failure==='mark')throw new Error('storage unavailable');
        const tx={abort(){aborted=true;queueMicrotask(()=>tx.onabort());},objectStore(){return store;}};
        let pending=0,aborted=false;
        const queue=fn=>{
          pending++;
          queueMicrotask(()=>{
            if(!aborted)fn();
            if(--pending===0&&!aborted)tx.oncomplete();
          });
        };
        const store={get(id){const req={};queue(()=>{req.result=structuredClone(records.get(id));req.onsuccess();});return req;},
          put(record){queue(()=>{writes++;records.set(record.projectKey,structuredClone(record));});}};
        return tx;
      }};
      const app={workspace:{historyBinding:()=>({owner,guard(){}}),idb:{open:async()=>db},
        flushAutosave:async()=>{flushes++;return true;}},
        importProjectFile:async raw=>{imports++;live=JSON.parse(raw).user.comments[0];}};
      try {
        const sheet=openProjectHistory(app,(j,e)=>locale==='ja'?j:e),body=sheet.body;
        const status=body.querySelectorAll('p').find(n=>n.getAttribute('role')==='status');
        const input=body.querySelector('input');
        await settle();
        input.value='next snapshot';
        const restoreLabel=locale==='ja'?'復元':'Restore';
        const restoreButton=body.querySelectorAll('button').find(b=>b.textContent===restoreLabel);
        assert.ok(restoreButton);
        // Simulate an external removal or corrupted stored part after listing.
        if(failure==='missing')records.set(key('manifest'),{versions:[backup]});
        else if(failure==='corrupt')records.set(key('part',damagedHash),{payload:'["tampered note"]'});
        else records.delete(key('part',damagedHash));
        restoreButton.click();
        const dialog=overlay.querySelectorAll('div').find(n=>n.getAttribute('role')==='alertdialog');
        assert.ok(dialog);
        dialog.querySelectorAll('button').at(-1).click();
        for(let i=0;i<500&&body.getAttribute('aria-busy')!==null;i++)await new Promise(r=>setTimeout(r,1));
        assert.equal(body.getAttribute('aria-busy'),null,'snapshot verification must finish');
        observed.push({locale,failure,message:status.textContent,expected:locale==='ja'?ja:en});
        assert.deepEqual([imports,flushes,live,input.value],[0,0,'unsaved note','next snapshot']);
        assert.equal(restoreButton.disabled,false);
        assert.equal(writes,['incomplete','corrupt'].includes(failure)?1:0,'only the existing damage marker may be written');
        assert.deepEqual(records.get(key('manifest')).versions,failure==='missing'?[backup]:[snapshot,backup]);
        assert.equal(await readVersion(db,owner,'backup',()=>{}),text('backup note'),'healthy saved data remains readable');
      } finally{closeAllSheets();}
    }
    assert.deepEqual(observed,observed.map(row=>({...row,message:row.expected})));
  } finally{restore();}
});

test('REG-NAMED-DB-REOPEN reacquires the connection and keeps failure feedback alongside Save', async()=>{
  const {openProjectHistory}=await import('../js/ui/project-history.js');
  const {createHexProject}=await import('../js/project/index.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const {settle,restore}=mockHistoryDom();
  const records=new Map();
  let opens=0,oldClosed=false;
  const db=closed=>({transaction(){
    if(closed&&oldClosed)throw new Error('connection closing');
    let pending=0;
    const tx={objectStore(){return store;}};
    const enqueue=fn=>{pending++;queueMicrotask(()=>{fn();if(--pending===0)tx.oncomplete();});};
    const store={get(k){const req={};enqueue(()=>{req.result=records.get(k);req.onsuccess();});return req;},
      put(v){enqueue(()=>records.set(v.projectKey,v));}};
    return tx;
  }});
  try {
    const workspace={historyBinding:()=>({owner:'ordinary',guard(){}}),idb:{async open(){opens++;return db(opens===1);}},
      snapshot:()=>createHexProject({binaryHash:'ordinary',comments:[{address:'1',value:'ordinary memo'}]})};
    const sheet=openProjectHistory({workspace},(_j,e)=>e);await settle();
    const body=sheet.body,save=body.querySelectorAll('button').find(b=>b.textContent==='Save current state');
    const status=body.querySelectorAll('p').find(n=>n.getAttribute('role')==='status');
    const list=body.querySelector('.ui-list');
    const nearby=body.childNodes.indexOf(status)<body.childNodes.indexOf(list);
    oldClosed=true;body.querySelector('input').value='draft after reconnect';save.click();
    for(let i=0;i<500&&body.getAttribute('aria-busy')!==null;i++)await new Promise(r=>setTimeout(r,1));
    assert.equal(status.textContent,'Saved.');
    assert.equal(body.querySelector('input').value,'');
    assert.equal(opens,2);
    assert.equal(nearby,true,'visible status must precede a potentially full named list');
  } finally {closeAllSheets();restore();}
});

test('REG-BULK-HISTORY-VISIBILITY closing a sheet after the first receipt completes the ordinary selected range', async()=>{
  const {openProjectHistory}=await import('../js/ui/project-history.js');
  const {closeAllSheets}=await import('../js/ui.js');
  const {settle,restore}=mockHistoryDom();
  try {
    let value='third',release, calls=0;
    const entries=[{type:'comment',addr:1n,before:'first',after:'second',_seq:1},{type:'comment',addr:1n,before:'second',after:'third',_seq:2}];
    const app={workspace:{historyBinding:()=>({owner:'ordinary',guard(){}})},notes:{comment:()=>value},_undoStack:entries.slice(),_redoStack:[],_undoLimit:20,_shouldUseTypeUndo:()=>false,
      undoEdit(){const entry=this._undoStack.at(-1);const commit=()=>{value=entry.before;this._undoStack.pop();this._redoStack.push(entry);return true;};if(++calls===1)return new Promise(r=>{release=()=>r(commit());});return commit();}};
    const sheet=openProjectHistory(app,(_j,e)=>e),body=sheet.body;
    body.querySelector('select').value='2';
    body.querySelectorAll('button').find(b=>b.textContent==='Undo to selected point').click();
    assert.equal(calls,1);
    sheet.close();await settle();release();await settle();
    assert.equal(value,'first');
    assert.equal(app._undoStack.length,0);
    assert.equal(app._redoStack.length,2);
  } finally {closeAllSheets();restore();}
});
