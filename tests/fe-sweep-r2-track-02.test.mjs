import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { ProductWorkspace, applyWorkspaceProject } from '../js/workspace.js';
import { Store } from '../js/state.js';
import { PatchSet } from '../js/patch.js';
import { setLang, t } from '../js/i18n.js';

test('R2-T2-01: onKey during fileLoading does not preventDefault inside input/textarea/contentEditable', () => {
  const store = new Store();
  store.set({ fileLoading: true });
  const fakeApp = { store };

  for (const target of [
    { tagName: 'INPUT' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true },
  ]) {
    for (const ev of [
      { key: 'g', target },
      { key: ' ', target },
      { key: 'ArrowDown', target },
      { key: 'a', metaKey: true, target },
    ]) {
      let prevented = false;
      ev.preventDefault = () => { prevented = true; };
      App.prototype.onKey.call(fakeApp, ev);
      assert.equal(prevented, false, `typing key ${ev.key} in ${target.tagName} must not be prevented while fileLoading`);
    }
  }

  let preventedOutside = false;
  App.prototype.onKey.call(fakeApp, {
    key: 'g',
    target: { tagName: 'DIV' },
    preventDefault: () => { preventedOutside = true; },
  });
  assert.equal(preventedOutside, true, 'non-typing app shortcut must still be prevented while fileLoading');
});

test('R2-T2-02: ProductWorkspace.diff serializes 3+ concurrent callers with distinct options via while(this.busy)', async () => {
  let active = 0;
  let maxActive = 0;
  const gates = [];
  const fakeApp = {
    symbols: { funcs: [], nameAt: () => null, functionStartsComplete: true },
    ensureRecognition: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => gates.push(resolve));
      active--;
      throw new Error('stop-before-worker');
    },
  };
  const ws = new ProductWorkspace(fakeApp, { storage: null });
  ws.identity = { hash: 'h1', metadata: { architecture: 'arm64', sliceIndex: 0 } };
  ws.baseline = {
    hash: 'h0',
    architecture: 'arm64',
    info: { name: 'base' },
    functions: { complete: true, total: 0, count: 0, evidenceProfile: 'compact', truncationReason: null },
  };
  // Force ensureRecognition to complete cleanly and stub runDiffInWorker path by rejecting after gate
  fakeApp.ensureRecognition = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => gates.push(resolve));
    active--;
  };
  // Use AbortController on baseline reset after each step? Even simpler: let each call fail at baseline check
  // after its own ensureRecognition gate by using distinct thresholds and checking maxActive.
  const calls = [
    ws.diff({ threshold: 0.5 }).catch(() => 'done1'),
    ws.diff({ threshold: 0.7 }).catch(() => 'done2'),
    ws.diff({ threshold: 0.8 }).catch(() => 'done3'),
  ];

  // Wait until call 1 enters ensureRecognition
  for (let i = 0; i < 10 && gates.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gates.length, 1, 'only first diff should be running initially');
  assert.equal(maxActive, 1);

  // Release call 1; call 2 and call 3 wake up, and ONLY ONE of them may enter ensureRecognition next
  gates.shift()();
  for (let i = 0; i < 15 && gates.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(maxActive, 1, 'second and third callers must NOT run concurrently');

  // Drain remaining gates
  while (gates.length || active > 0) {
    if (gates.length) gates.shift()();
    await new Promise((r) => setTimeout(r, 5));
  }
  await Promise.all(calls);
  assert.equal(maxActive, 1, 'at most one diff task may run at a time');
});

test('R2-T2-03: applyWorkspaceProject clears stale bookmarks on empty import and falls back to user.bookmarks', () => {
  function makeNotes() {
    return {
      id: 'n1',
      names: new Map(),
      comments: new Map(),
      types: new Map(),
      vars: new Map(),
      structs: [],
      dirty: false,
      nameEntries: () => [],
      save: () => true,
    };
  }

  let restoredBookmarks = [{ addr: 0x1000n, label: 'old' }];
  const app = {
    notes: makeNotes(),
    patches: new PatchSet(),
    navigation: { entries: [], index: -1, bookmarks: [{ addr: 0x1000n, label: 'old' }], limit: 50, snapshot: () => ({}), onChange: () => {} },
    bookmarks: {
      list: () => restoredBookmarks.slice(),
      restore: (items) => { restoredBookmarks = items.slice(); },
    },
    store: { get: () => null, set: () => {} },
  };

  // Case A: empty bookmarks clears prior bookmarks
  applyWorkspaceProject(app, {
    user: { names: [], comments: [], types: [], vars: [], structs: [], patches: [], bookmarks: [] },
    navigation: { history: [], bookmarks: [] },
  });
  assert.deepEqual(restoredBookmarks, [], 'empty imported bookmarks must clear existing bookmarks');
  assert.deepEqual(app.navigation.bookmarks, []);

  // Case B: navigation.bookmarks is [] but user.bookmarks has entries -> must restore user.bookmarks
  const userBm = [{ addr: 0x2000n, label: 'from-user' }];
  applyWorkspaceProject(app, {
    user: { names: [], comments: [], types: [], vars: [], structs: [], patches: [], bookmarks: userBm },
    navigation: { history: [], bookmarks: [] },
  });
  assert.deepEqual(restoredBookmarks, userBm, 'non-empty user.bookmarks must not be shadowed by empty navigation.bookmarks');
  assert.deepEqual(app.navigation.bookmarks, userBm);
});

test('R2-T2-04: End/Shift+End and status counters use totalRowsBig and guard empty regions', () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    querySelector: () => null,
    getElementById: () => ({ classList: { contains: () => false } }),
  };
  try {
  const store = new Store();
  store.set({ currentRegion: { id: 'r0', name: '__text', vmAddr: 0x1000n, size: 0x1000n }, fileLoading: false });
  const bigTotal = BigInt(Number.MAX_SAFE_INTEGER) + 100n;
  const calls = [];
  const fakeApp = {
    store,
    dom: { addrCur: { textContent: '' }, stRight: { textContent: '' } },
    viewer: {
      totalRows: Number.MAX_SAFE_INTEGER,
      totalRowsBig: bigTotal,
      goToRow: (r, where) => calls.push(['goToRow', r, where]),
      extendToRow: (r) => calls.push(['extendToRow', r]),
    },
  };

  App.prototype.onKey.call(fakeApp, { key: 'End', shiftKey: false, target: { tagName: 'DIV' }, preventDefault() {} });
  App.prototype.onKey.call(fakeApp, { key: 'End', shiftKey: true, target: { tagName: 'DIV' }, preventDefault() {} });
  assert.deepEqual(calls, [
    ['goToRow', bigTotal - 1n, 'top'],
    ['extendToRow', bigTotal - 1n],
  ]);

  setLang('en');
  App.prototype.onTopChange.call(fakeApp, bigTotal - 2n, 0x1000n);
  assert.equal(
    fakeApp.dom.stRight.textContent,
    t('status.rowOf', { cur: (bigTotal - 1n).toLocaleString(), total: bigTotal.toLocaleString() }),
  );

  // REG-HEX-WORDS: the last line can contain fewer than four words.
  fakeApp.viewer.wordsPerLine = 4;
  App.prototype.onTopChange.call(fakeApp, bigTotal - 1n, 0x1000n);
  const lines = ((bigTotal + 3n) / 4n).toLocaleString();
  assert.equal(fakeApp.dom.stRight.textContent, t('status.rowOf', { cur: lines, total: lines }));

  // Empty region must not pass -1 to goToRow/extendToRow
  calls.length = 0;
  fakeApp.viewer.totalRows = 0;
  fakeApp.viewer.totalRowsBig = 0n;
  App.prototype.onKey.call(fakeApp, { key: 'End', shiftKey: false, target: { tagName: 'DIV' }, preventDefault() {} });
  App.prototype.onKey.call(fakeApp, { key: 'End', shiftKey: true, target: { tagName: 'DIV' }, preventDefault() {} });
  assert.deepEqual(calls, []);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('R2-T2-05: applyLabels preserves saveFailed badge after language switch even when stRight was cleared', () => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    querySelectorAll: () => [],
    title: '',
  };
  try {
    setLang('en');
    const stRight = { textContent: '', title: '' };
    const fakeApp = {
      prefs: { explain: true },
      store: { get: () => null, set: () => {} },
      dom: {
        explain: { setAttribute() {} },
        stRight,
        integrityBanner: { hidden: true },
      },
      _saveErrorActive: true,
      _saveErrorBadgeText: '自動保存に失敗',
      _lastSaveError: new Error('quota'),
      _lastSaveErrorMessage: '',
      updateChrome() { stRight.textContent = ''; },
      _renderAutoAnalysisStatus() {},
      currentSlice() { return null; },
    };
    App.prototype.applyLabels.call(fakeApp);
    assert.equal(stRight.textContent, t('status.saveFailed'));
    assert.equal(fakeApp._saveErrorBadgeText, t('status.saveFailed'));
  } finally {
    globalThis.document = prevDoc;
  }
});

test('R2-T2-06: _applyUndoEntry preserves patch label and reason on removal and overwrite undo', () => {
  const prevDoc = globalThis.document;
  const fakeNode = () => ({ className: '', textContent: '', setAttribute() {}, append() {}, remove() {}, classList: { add() {}, remove() {} } });
  globalThis.document = {
    getElementById: () => fakeNode(),
    createElement: () => fakeNode(),
  };
  try {
  const patches = new PatchSet();
  const store = new Store();
  const fakeApp = {
    patches,
    store,
    viewer: { invalidate() {} },
    updateChrome() {},
  };

  // Case 1: undo removal of a patch that had label & reason
  const removedEntry = {
    type: 'patch',
    action: 'remove',
    offset: 0x10n,
    before: {
      offset: 0x10n,
      before: new Uint8Array([0x01, 0x02, 0x03, 0x04]),
      after: new Uint8Array([0x1f, 0x20, 0x03, 0xd5]),
      addr: 0x1000n,
      text: 'nop',
      label: 'bypass-check',
      reason: 'test-reason',
    },
    after: null,
  };
  const ok1 = App.prototype._applyUndoEntry.call(fakeApp, removedEntry, 'undo');
  assert.equal(ok1, true);
  const restored1 = patches.list().find((p) => p.offset === 0x10n);
  assert.equal(restored1.label, 'bypass-check');
  assert.equal(restored1.reason, 'test-reason');
  assert.equal(restored1.addr, 0x1000n);
  assert.equal(restored1.text, 'nop');

  // Case 2: undo overwrite where prevPatch only had label & reason (no addr/text)
  const overwriteEntry = {
    type: 'patch',
    offset: 0x20n,
    before: new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]),
    after: new Uint8Array([0x11, 0x22, 0x33, 0x44]),
    prevPatch: {
      before: new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]),
      after: new Uint8Array([0x55, 0x66, 0x77, 0x88]),
      label: 'orig-label',
      reason: 'orig-reason',
    },
    meta: { label: 'new-label', reason: 'new-reason' },
  };
  const ok2 = App.prototype._applyUndoEntry.call(fakeApp, overwriteEntry, 'undo');
  assert.equal(ok2, true);
  const restored2 = patches.list().find((p) => p.offset === 0x20n);
  assert.equal(restored2.label, 'orig-label');
  assert.equal(restored2.reason, 'orig-reason');
  } finally {
    globalThis.document = prevDoc;
  }
});
