/* What the reader has done to the sidebar, and the shortcut that hides it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PRIMARY_NAV } from '../../js/ui/registry.js';
import {
  PLACES, SECTIONS, SOURCE_LIST_KEY, WIDTH_MAX, WIDTH_MIN, defaultSourceList, moveItem, readSourceList, resetSourceList, retrySourceList, saveSourceList,
} from '../../js/ui/source-list-layout.js';

class Store {
  constructor(value = null) { this.value = value; this.writes = 0; }
  getItem(key) { assert.equal(key, SOURCE_LIST_KEY); return this.value; }
  setItem(key, value) { assert.equal(key, SOURCE_LIST_KEY); this.value = value; this.writes++; }
  removeItem(key) { assert.equal(key, SOURCE_LIST_KEY); this.value = null; }
}

test('the sidebar is a view over PRIMARY_NAV: its four places stand first and are on', () => {
  assert.equal(PRIMARY_NAV.length, 4);
  assert.deepEqual(PLACES.slice(0, 4).map(({ id, route }) => [id, route]), PRIMARY_NAV.map(({ routeId, route }) => [routeId, route]));
  assert.deepEqual(defaultSourceList().places.filter(({ on }) => on).map(({ id }) => id), PRIMARY_NAV.map(({ routeId }) => routeId));
  assert.equal(new Set([...PLACES, ...SECTIONS].map(({ id }) => id)).size, PLACES.length + SECTIONS.length);
  for (const place of PLACES) assert.ok(place.ja && place.en && place.icon && (place.route || place.command), place.id);
});

test('order, switches, width and visibility come back as they were left', () => {
  const store = new Store();
  assert.deepEqual(readSourceList(store), defaultSourceList());
  const places = moveItem(defaultSourceList().places, 'results', -3).map((item) => (item.id === 'explorer' ? { ...item, on: false } : item));
  saveSourceList(store, { places });
  saveSourceList(store, { open: false });
  saveSourceList(store, { width: 300, map: false });
  const list = readSourceList(store);
  assert.deepEqual(list.places.slice(0, 4), [{ id: 'results', on: true }, { id: 'investigate', on: true }, { id: 'code', on: true }, { id: 'explorer', on: false }]);
  assert.deepEqual([list.open, list.width, list.map], [false, 300, false]);
  assert.deepEqual(resetSourceList(store), defaultSourceList());
  assert.equal(store.value, null);
});

test('REG-SOURCE-LIST-STORE: unreadable data is refused and never overwritten', () => {
  const good = JSON.stringify({ version: 1, list: defaultSourceList() });
  const bad = {
    'cut off': good.slice(0, -4),
    'newer version': good.replace('"version":1', '"version":2'),
    'unknown place': good.replace('"code"', '"teleport"'),
    'same place twice': good.replace('"id":"code"', '"id":"results"'),
    'text for a switch': good.replace('"on":true', '"on":"yes"'),
    'extra field': good.replace('"open":true', '"open":true,"more":1'),
    'width out of range': good.replace('"width":null', `"width":${WIDTH_MAX + 1}`),
    'far too long': good + ' '.repeat(5000),
    null: 'null',
  };
  for (const [name, value] of Object.entries(bad)) {
    const store = new Store(value);
    assert.throws(() => readSourceList(store), /invalid/, name);
    assert.throws(() => saveSourceList(store, { open: false }), /invalid/, name);
    assert.equal(store.value, value, `${name}: kept`);
    assert.equal(store.writes, 0, name);
  }
  // Only on request, and then it works again.
  const store = new Store(bad['newer version']);
  resetSourceList(store);
  saveSourceList(store, { open: false });
  assert.equal(readSourceList(store).open, false);
});

test('a change is checked before it is stored', () => {
  const store = new Store();
  for (const change of [{ width: 12 }, { width: 250.5 }, { open: 1 }, { places: [{ id: 'nowhere', on: true }] }, { sections: null }, { other: 1 }]) {
    assert.throws(() => saveSourceList(store, change), /invalid/, JSON.stringify(change));
  }
  assert.equal(store.writes, 0);
  saveSourceList(store, { width: WIDTH_MIN });
  assert.equal(readSourceList(store).width, WIDTH_MIN);
});

test('an item added by a later version of the app joins with its default', () => {
  const list = defaultSourceList();
  const store = new Store(JSON.stringify({ version: 1, list: { ...list, places: list.places.slice(1, 4), sections: list.sections.slice(1) } }));
  const read = readSourceList(store);
  assert.deepEqual(read.places.map(({ id }) => id), ['code', 'explorer', 'results', 'investigate', ...list.places.slice(4).map(({ id }) => id)]);
  assert.deepEqual(read.sections.at(-1), list.sections[0]);
});

test('moving stops at both ends and leaves the source alone', () => {
  const items = [{ id: 'a', on: true }, { id: 'b', on: true }, { id: 'c', on: false }];
  assert.deepEqual(moveItem(items, 'c', -1).map(({ id }) => id), ['a', 'c', 'b']);
  assert.deepEqual(moveItem(items, 'a', 9).map(({ id }) => id), ['b', 'c', 'a']);
  assert.equal(moveItem(items, 'a', -1), items);
  assert.equal(moveItem(items, 'x', 1), items);
  assert.deepEqual(items.map(({ id }) => id), ['a', 'b', 'c']);
});

test('REG-SOURCE-LIST-ALTGR: ⌃⌘S and Ctrl+Alt+S hide the sidebar, AltGr+S types a letter', async () => {
  const { isSourceListShortcut } = await import('../../js/ui/source-list.js');
  const key = (over) => ({ code: 'KeyS', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, getModifierState: () => false, ...over });
  assert.equal(isSourceListShortcut(key({ ctrlKey: true, metaKey: true })), true);
  assert.equal(isSourceListShortcut(key({ ctrlKey: true, altKey: true })), true);
  assert.equal(isSourceListShortcut(key({ ctrlKey: true, altKey: true, getModifierState: (name) => name === 'AltGraph' })), false);
  // Save, the slice panel (Shift+S) and the plain letter are other people's.
  for (const other of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, {}, { ctrlKey: true, metaKey: true, shiftKey: true }, { ctrlKey: true, metaKey: true, code: 'KeyD' }]) {
    assert.equal(isSourceListShortcut(key(other)), false, JSON.stringify(other));
  }
});

test('REG-SOURCE-LIST-NO-STORAGE: a browser that blocks storage still gets the column', async () => {
  const { storageOf } = await import('../../js/ui/source-list.js');
  const own = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } });
    const storage = storageOf();
    assert.deepEqual(readSourceList(storage), defaultSourceList());
    assert.throws(() => saveSourceList(storage, { width: 300 }), /storage-unavailable/, 'nobody is told that it was kept');
    resetSourceList(storage);
    const kept = { getItem: () => null, setItem() {}, removeItem() {} };
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: kept });
    assert.equal(storageOf(), kept);
  } finally {
    if (own) Object.defineProperty(globalThis, 'localStorage', own); else delete globalThis.localStorage;
  }
});

// REG-JAN01-R08: retrying a failed collection does not overwrite a peer's
// different committed edit to that collection.
test('pending field retry preserves a peer collection and admits disjoint changes', () => {
  const store = new Store();
  const before = readSourceList(store);
  const local = before.places.map(x=>x.id==='help'?{...x,on:true}:x);
  const peer = before.places.map(x=>x.id==='settings'?{...x,on:true}:x);
  saveSourceList(store,{places:peer,width:300});
  const retry=retrySourceList(store,{places:local,map:false},{places:before.places});
  assert.deepEqual(retry.blocked,['places']);
  assert.deepEqual(readSourceList(store).places,peer);
  assert.equal(readSourceList(store).map,false);
  assert.equal(readSourceList(store).width,300);
  const next=retrySourceList(store,{open:false},{open:true});
  assert.deepEqual(next.blocked,[]);
  assert.equal(readSourceList(store).open,false);
  const writes=store.writes;
  assert.deepEqual(retrySourceList(store,{open:false},{open:true}).blocked,[]);
  assert.equal(store.writes,writes,'already confirmed value does not need another write');
});

// REG-JAN01-REV03: returning a failed whole collection to the exact original
// basis withdraws the edit, not the newer peer collection.
test('undoing a pending collection leaves the latest peer collection visible', () => {
  const store = new Store();
  const before = readSourceList(store);
  const peer = before.places.map(x=>x.id==='settings'?{...x,on:true}:x);
  saveSourceList(store,{places:peer});
  const writes=store.writes;
  const result=retrySourceList(store,{places:before.places},{places:before.places});
  assert.deepEqual(result.blocked,[]);
  assert.deepEqual(result.list.places,peer);
  assert.deepEqual(readSourceList(store).places,peer);
  assert.equal(store.writes,writes,'withdrawing pending work does not write peer state');
});
