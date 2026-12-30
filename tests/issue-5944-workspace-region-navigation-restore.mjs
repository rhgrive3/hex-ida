// Regression for #5944: project import must restore navigation.currentFunction
// through the app-level navigation so the owning region is selected — saved
// positions in secondary regions (e.g. __text_cold) were skipped because the
// restore only range-checked the fallback primary code region.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { applyWorkspaceProject } from '../js/workspace.js';
import { BookmarkStore } from '../js/cache/delta-session.js';

const TEXT = { id: 'text', section: '__text', vmAddr: 0x1000n, size: 0x100n };
const DATA = { id: 'data', section: '__data', exec: false, vmAddr: 0x5000n, size: 0x100n };
const COLD = { id: 'cold', section: '__text_cold', vmAddr: 0x3000n, size: 0x100n };

function makeApp({ withGoToAddress }) {
  const state = new Map([
    ['regions', [TEXT, COLD, DATA]],
    ['currentRegion', TEXT],
    ['currentAddress', null],
  ]);
  const app = {
    navigation: null,
    notes: { id: 'test-5944', names: new Map(), comments: new Map(), types: new Map(), vars: new Map(), structs: [], dirty: false, save: () => true, nameEntries: () => [] },
    patches: { list: () => [], add() {}, clear() {} },
    store: { get: (k) => state.get(k), set: (o) => { for (const [k, v] of Object.entries(o)) state.set(k, v); } },
    codeRegion: () => TEXT,
    viewer: {
      goToAddressCalls: [],
      goToAddress(addr) { this.goToAddressCalls.push(addr); return true; },
    },
    project: null,
  };
  if (withGoToAddress) {
    // Mimic js/app.js goToAddress: select the owning region, then navigate.
    app.selectedRegions = [];
    app.navigationOptions = [];
    app.goToAddress = (addr, opts = {}) => {
      app.navigationOptions.push(opts);
      const region = app.store.get('currentRegion');
      if (region && addr >= region.vmAddr && addr < region.vmAddr + region.size) {
        app.store.set({ currentAddress: addr });
        return app.viewer.goToAddress(addr);
      }
      const target = app.store.get('regions').find((r) => r.size > 0n && addr >= r.vmAddr && addr < r.vmAddr + r.size);
      if (target) {
        app.selectedRegions.push(target);
        app.store.set({ currentRegion: target, currentAddress: addr });
        return app.viewer.goToAddress(addr);
      }
      return false;
    };
  }
  return app;
}

const projectWith = (addr) => ({ user: {}, navigation: { currentFunction: addr } });

test('#5944 a saved position in a secondary region is restored with the region selected', () => {
  const app = makeApp({ withGoToAddress: true });
  applyWorkspaceProject(app, projectWith(0x3040n));
  assert.equal(app.store.get('currentAddress'), 0x3040n);
  assert.deepEqual(app.selectedRegions, [COLD], 'cold region must be selected');
  assert.deepEqual(app.viewer.goToAddressCalls, [0x3040n]);
});

test('#5944 a saved position in the primary region still restores through app navigation', () => {
  const app = makeApp({ withGoToAddress: true });
  applyWorkspaceProject(app, projectWith(0x1010n));
  assert.equal(app.store.get('currentAddress'), 0x1010n);
  assert.deepEqual(app.selectedRegions, [], 'no region switch needed');
  assert.deepEqual(app.viewer.goToAddressCalls, [0x1010n]);
});

test('#5944 an unmapped address stays silently skipped', () => {
  const app = makeApp({ withGoToAddress: true });
  applyWorkspaceProject(app, projectWith(0x9999n));
  assert.equal(app.store.get('currentAddress'), null);
  assert.deepEqual(app.viewer.goToAddressCalls, []);
});

test('#5944 legacy embedders without app.goToAddress keep the fallback path', () => {
  const app = makeApp({ withGoToAddress: false });
  applyWorkspaceProject(app, projectWith(0x1010n));
  assert.equal(app.store.get('currentAddress'), 0x1010n);
  assert.deepEqual(app.viewer.goToAddressCalls, [0x1010n]);
});

test('#5944 data region restore keeps the restored history cursor', () => {
  const app = makeApp({ withGoToAddress: true });
  app.navigation = { entries: [], index: -1, limit: 40 };
  const history = [{ addr: 0x1010n }, { addr: 0x5040n }];
  applyWorkspaceProject(app, { user: {}, navigation: { currentFunction: 0x5040n, history, cursorIndex: 1 } });
  assert.deepEqual(app.selectedRegions, [DATA]);
  assert.equal(app.store.get('currentAddress'), 0x5040n);
  assert.deepEqual(app.viewer.goToAddressCalls, [0x5040n]);
  assert.deepEqual(app.navigationOptions, [{ history: false }]);
  assert.deepEqual(app.navigation.entries, history);
  assert.equal(app.navigation.index, 1);
});


test('REG-WORKSPACE-BOOKMARK-PREFLIGHT rejects oversized notes before switching region or mutating state', () => {
  for (const field of ['navigation', 'user']) {
    const app = makeApp({ withGoToAddress: true });
    app.store.set({ currentAddress: 0x1010n });
    app.navigation = { entries: [{ addr: 0x1010n }], index: 0, limit: 40, bookmarks: [{ addr: 0x1010n }] };
    let saves = 0;
    app.notes.save = () => { saves++; return true; };
    app.notes.comments.set('4112', 'existing comment');
    const events = [];
    app.bookmarks = new BookmarkStore({ onChange: event => events.push(event) });
    app.bookmarks.restore([{ addr: 0x1010n, note: 'existing bookmark' }], { silent: true });
    const before = app.bookmarks.list();
    const project = { user: {}, navigation: { currentFunction: 0x5040n } };
    project[field].bookmarks = [{ addr: 0x5040n, note: '😀'.repeat(250) + 'a' }];
    assert.throws(() => applyWorkspaceProject(app, project), { code: 'DELTA_ANNOTATION_TOO_LONG' });
    assert.equal(app.store.get('currentRegion'), TEXT);
    assert.equal(app.store.get('currentAddress'), 0x1010n);
    assert.deepEqual(app.selectedRegions, []);
    assert.deepEqual(app.viewer.goToAddressCalls, []);
    assert.deepEqual(app.bookmarks.list(), before);
    assert.deepEqual(app.navigation.entries, [{ addr: 0x1010n }]);
    assert.equal(app.navigation.index, 0);
    assert.deepEqual(app.navigation.bookmarks, [{ addr: 0x1010n }]);
    assert.equal(app.notes.comments.get('4112'), 'existing comment');
    assert.equal(app.project, null);
    assert.equal(saves, 0);
    assert.deepEqual(events, []);
  }
});

test('REG-WORKSPACE-BOOKMARK-PREFLIGHT accepts the actual store selection and normalization rules', () => {
  const app = makeApp({ withGoToAddress: true });
  app.bookmarks = new BookmarkStore({ maxEntries: 2 });
  const oversized = 'a'.repeat(501);
  const note = '😀'.repeat(250);
  const project = { user: { bookmarks: [{ addr: 0x5040n, note: oversized }] }, navigation: {
    currentFunction: 0x5040n,
    bookmarks: [
      { addr: 0x1010n, note: oversized }, // outside the store tail cap
      { addr: 'invalid address', note: oversized }, // invalid address is skipped
      { addr: 0x5040n, note: ' ' + note + ' ' },
    ],
  } };
  assert.equal(applyWorkspaceProject(app, project), true);
  assert.equal(app.store.get('currentRegion'), DATA);
  assert.equal(app.store.get('currentAddress'), 0x5040n);
  assert.deepEqual(app.viewer.goToAddressCalls, [0x5040n]);
  assert.equal(app.bookmarks.count, 1);
  assert.equal(app.bookmarks.get(0x5040n).note, note);
  const fallback = { user: { bookmarks: [{ addr: 0x5040n, note: 'fallback' }] }, navigation: { bookmarks: [] } };
  assert.equal(applyWorkspaceProject(app, fallback), true);
  assert.equal(app.bookmarks.get(0x5040n).note, 'fallback');
  assert.equal(applyWorkspaceProject(app, { user: {}, navigation: { bookmarks: [] } }), true);
  assert.equal(app.bookmarks.count, 0);
});
