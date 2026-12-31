/*
 * REG-INDEX-VIEW: how the reader arranged the index lists is kept in this
 * browser. Data of another version, or damaged data, is not replaced because a
 * switch was pressed; only 「既定に戻す」 starts over, and it keeps the old text.
 * REG-INDEX-COLUMNS: titles and rows share one template, and the columns that
 * leave first on a narrow window are the ones a reader misses least.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INDEX_VIEW_KEY, INDEX_COLUMN_IDS, defaultIndexView, parseIndexView, readIndexView, saveIndexView, saveScopeColumns, resetIndexView, scopeColumns,
} from '../../js/ui/index-view.js';
import { fitColumns, indexRow } from '../../js/ui/index-columns.js';
import { BookmarkStore } from '../../js/cache/delta-session.js';

const storage = (entries = {}) => {
  const map = new Map(Object.entries(entries));
  return { getItem: key => map.has(key) ? map.get(key) : null, setItem: (key, value) => { map.set(key, String(value)); }, removeItem: key => { map.delete(key); }, map };
};

test('nothing saved gives the first view, and a change is read back', () => {
  const store = storage();
  assert.deepEqual(readIndexView(store), defaultIndexView());
  saveIndexView({ density: 'compact' }, store);
  saveScopeColumns('functions', { order: ['star', 'size', 'address', 'calls', 'pseudocode'], hidden: ['pseudocode'] }, store);
  const view = readIndexView(store);
  assert.equal(view.density, 'compact');
  assert.deepEqual(scopeColumns(view, 'functions'), { order: ['star', 'size', 'address', 'calls', 'pseudocode'], hidden: ['pseudocode'] });
  assert.deepEqual(scopeColumns(view, 'strings'), { order: INDEX_COLUMN_IDS.strings, hidden: [] }, 'another index is untouched');
});

test('a change never replaces data that cannot be read', () => {
  const wrong = {
    damaged: '{"version":1,"view":',
    newer: JSON.stringify({ version: 2, view: { ...defaultIndexView(), density: 'huge' } }),
    unknownColumn: JSON.stringify({ version: 1, view: { ...defaultIndexView(), columns: { functions: { order: ['address', 'size', 'calls', 'pseudocode', 'owner'], hidden: [] } } } }),
    missingColumn: JSON.stringify({ version: 1, view: { ...defaultIndexView(), columns: { functions: { order: ['address'], hidden: [] } } } }),
    unknownScope: JSON.stringify({ version: 1, view: { ...defaultIndexView(), columns: { constructor: { order: [], hidden: [] } } } }),
    extraField: JSON.stringify({ version: 1, view: { ...defaultIndexView(), zoom: 2 } }),
    tooLong: ' '.repeat(5000),
  };
  for (const [name, raw] of Object.entries(wrong)) {
    const store = storage({ [INDEX_VIEW_KEY]: raw });
    assert.throws(() => parseIndexView(raw), /invalid/, name);
    assert.deepEqual(readIndexView(store), defaultIndexView(), name);
    assert.throws(() => saveIndexView({ memo: false }, store), /invalid/, name);
    assert.throws(() => saveScopeColumns('data', { order: [...INDEX_COLUMN_IDS.data], hidden: [] }, store), /invalid/, name);
    assert.equal(store.map.get(INDEX_VIEW_KEY), raw, name);
    resetIndexView(store);
    assert.equal(store.map.get(INDEX_VIEW_KEY + '.unreadable'), raw, name + ': kept aside');
    assert.equal(saveIndexView({ memo: false }, store).memo, false, name);
  }
});

test('a view that is not valid is refused and nothing is written', () => {
  const store = storage();
  assert.throws(() => saveIndexView({ density: 'tiny' }, store), /invalid/);
  assert.throws(() => saveIndexView({ openSort: 'random' }, store), /invalid/);
  assert.throws(() => saveScopeColumns('functions', { order: ['address', 'address', 'size', 'calls', 'star'], hidden: [] }, store), /invalid/);
  assert.equal(store.map.size, 0);
  assert.throws(() => saveIndexView({ memo: false }, null), /storage/);
});

test('REG-INDEX-CELL-MAPS: naming virtual row cells does not materialize a dataset per cell', () => {
  let datasetReads = 0;
  const cell = () => ({
    get dataset() { datasetReads++; return {}; },
    setAttribute(key, value) { this[key] = value; },
  });
  const row = { classList: new Set() };
  const cells = { name: cell(), address: cell(), size: null, calls: cell(), pseudocode: cell(), star: cell() };
  assert.equal(indexRow(row, cells), row);
  assert.equal(datasetReads, 0);
  assert.ok(row.classList.has('ui-index-row'));
  for (const [name, node] of Object.entries(cells)) if (node) assert.equal(node['data-cell'], name);
});

test('columns leave in a fixed order when the window gets narrow', () => {
  const all = { ...defaultIndexView(), columns: { functions: { order: ['address', 'size', 'calls', 'pseudocode', 'star'], hidden: [] } } };
  assert.deepEqual(fitColumns('functions', all, 1200).shown, ['address', 'size', 'calls', 'pseudocode', 'star']);
  assert.deepEqual(fitColumns('functions', all, 620).shown, ['address', 'size', 'pseudocode', 'star'], 'callers go first');
  const phone = fitColumns('functions', all, 390);
  assert.equal(phone.stacked, true);
  assert.deepEqual(phone.shown, ['size', 'calls', 'pseudocode', 'star'], 'the address stands under the name');
  assert.deepEqual(fitColumns('functions', all, 320).shown, ['size', 'pseudocode', 'star']);
  const wanted = { ...all, columns: { functions: { order: ['star', 'address', 'size', 'calls', 'pseudocode'], hidden: ['address', 'calls'] } } };
  const own = fitColumns('functions', wanted, 390);
  assert.deepEqual(own.shown, ['star', 'size', 'pseudocode']);
  assert.equal(own.stacked, false, 'an address that was switched off does not come back under the name');
  assert.match(own.template, /^\[name\] minmax\(0, 1fr\) \[star\] \d+px \[size\] \d+px \[pseudocode\] \d+px$/);
  for (const scope of Object.keys(INDEX_COLUMN_IDS)) for (const width of [320, 390, 612, 964, 1600]) {
    const { template } = fitColumns(scope, defaultIndexView(), width);
    const used = [...template.matchAll(/\] (\d+)px/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    assert.ok(width - used >= 112, `${scope} at ${width}: ${template}`);
  }
});

test('REG-BOOKMARK-FOLDER: moving several bookmarks is one change', () => {
  const seen = [];
  const marks = new BookmarkStore({ onChange: event => seen.push(event) });
  marks.restore([{ addr: 1n, name: 'a', note: 'n' }, { addr: 2n, name: 'b' }, { addr: 3n, name: 'c' }]);
  seen.length = 0;
  assert.equal(marks.moveAllToFolder([1n, 2n, 99n], '戦闘'), 2, 'an address without a bookmark gets none');
  assert.equal(seen.length, 1);
  assert.equal(marks.get(1n).folder, '戦闘');
  assert.equal(marks.get(1n).note, 'n');
  assert.equal(marks.get(3n).folder, undefined);
  assert.equal(marks.moveAllToFolder([1n], 'a\nb'), 0, 'an invalid name moves nothing');
  assert.equal(marks.get(1n).folder, '戦闘');
  marks.moveAllToFolder([1n, 2n], '');
  assert.equal(marks.get(1n).folder, undefined);
});

test('REG-INDEX-INPUT-TURN: complete function names skip typing delay without losing IME, cancellation or rapid edits', async t => {
  const { bindIndexSearch } = await import('../../js/ui/primitives.js');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = Object.assign(new EventTarget(), { value: '' });
  const calls = [];
  const binding = bindIndexSearch(input, () => calls.push(input.value), 25, { eagerWholeInput: true });
  const edit = value => {
    input.value = value;
    input.dispatchEvent(new Event('input'));
  };
  edit('setPosterImage');
  await Promise.resolve();
  assert.deepEqual(calls, ['setPosterImage']);
  edit('setPosterImage');
  await Promise.resolve();
  assert.deepEqual(calls, ['setPosterImage', 'setPosterImage']);
  edit('setPosterImag');
  edit('setPosterIma');
  t.mock.timers.tick(24);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  assert.equal(calls.at(-1), 'setPosterIma');
  edit('');
  edit('.cxx_destruct');
  binding.cancel();
  await Promise.resolve();
  t.mock.timers.tick(25);
  assert.equal(calls.length, 3);
  edit('');
  edit('pending');
  input.dispatchEvent(new Event('compositionstart'));
  edit('変換');
  await Promise.resolve();
  t.mock.timers.tick(25);
  assert.equal(calls.length, 3);
  input.dispatchEvent(new Event('compositionend'));
  edit('変換');
  await Promise.resolve();
  t.mock.timers.tick(25);
  assert.deepEqual(calls.slice(3), ['変換']);
  const other = Object.assign(new EventTarget(), { value: '' });
  bindIndexSearch(other, () => calls.push(other.value), 80);
  other.value = 'setPosterImage';
  other.dispatchEvent(new Event('input'));
  await Promise.resolve();
  assert.equal(calls.length, 4);
  t.mock.timers.tick(80);
  assert.equal(calls.length, 5);
});

test('REG-INDEX-INPUT-DENSITY: read before replacing the list, expire across frames', async () => {
  const { indexHeightBeforeSearch } = await import('../../js/ui/dense-rows.js');
  const frames = [];
  const view = { requestAnimationFrame(fn) { frames.push(fn); } };
  let height = 24;
  const reads = [];
  const measure = () => { reads.push(height); return height; };
  const first = indexHeightBeforeSearch(view, measure);
  assert.deepEqual(reads, [24], 'read before showing the loading state');
  await Promise.resolve();
  assert.equal(first(), 24);
  assert.deepEqual(reads, [24], 'no computed style read on the dirty tree');
  frames.shift()();
  height = 44;
  assert.equal(first(), 44, 'an asynchronous response must respect a changed viewport');
  const hidden = indexHeightBeforeSearch({ ...view, document: { hidden: true } }, measure);
  assert.equal(frames.length, 0);
  height = 46;
  assert.equal(hidden(), 46);
});

test('REG-FUNCTION-WINDOW: a repeated 142-hit query can retain its visible rows only with identical actions and cells', async () => {
  const { functionWindow } = await import('../../js/ui/index-columns.js');
  const values = { file:{}, sliceIndex:0 };
  const app = { symbols:{}, store:{ get:key => values[key] } };
  const page = () => Object.assign(Array.from({ length:142 }, (_, i) => ({ addr:BigInt(i), name:'raw' + i })), {
    queryPage:{ offset:0, next:null },
  });
  const row = (item, index) => ({ title:'same display', memo:'', style:{}, index });
  const list = {
    items:page(), renderRow:row, rowHeight:24, first:0, last:32, renderedTop:0,
    root:{ scrollTop:0, dataset:{}, contains:() => false },
    window:{ children:Array.from({ length:32 }, (_, i) => ({
      firstElementChild:{ isEqualNode:n => n.index === i && !n.memo && n.style.height === '100%' },
    })) },
  };
  const q = '.cxx_destruct';
  const snapshot = functionWindow(app, q, list);
  assert.ok(snapshot);
  assert.equal(snapshot.available(list, q), true);
  assert.equal(snapshot.available(list, 'other'), false);
  list.root.scrollTop = 10;
  assert.equal(snapshot.available(list, q), false);
  list.root.scrollTop = 0;
  list.root.dataset.activeVirtualIndex = '1';
  assert.equal(snapshot.available(list, q), false);
  delete list.root.dataset.activeVirtualIndex;
  values.sliceIndex++;
  assert.equal(snapshot.available(list, q), false);
  values.sliceIndex--;
  const original = values.file;
  values.file = {};
  assert.equal(snapshot.refresh(page(), row, 24), false, 'file changed during query');
  values.file = original;
  const renamed = page();
  renamed[1].name = 'same pretty name, different bookmark action';
  assert.equal(snapshot.refresh(renamed, row, 24), false);
  const moved = page();
  moved[0].addr = 9n;
  assert.equal(snapshot.refresh(moved, row, 24), false);
  const more = page();
  more.queryPage.next = 142;
  assert.equal(snapshot.refresh(more, row, 24), false);
  assert.equal(functionWindow(app, q, { ...list, items:more }), null, 'old scroll handler owns its page');
  assert.equal(snapshot.refresh(page(), row, 44), false);
  assert.equal(snapshot.refresh(page(), (x,i) => ({ ...row(x,i), memo:i === 31 ? 'edited' : '' }), 24), false);
  assert.equal(list.renderRow, row, 'failure leaves the original renderer in place');
  const latest = page();
  latest[141].name = 'offscreen edit';
  const render = (x,i) => row(x,i);
  assert.equal(snapshot.refresh(latest, render, 24), true);
  assert.equal(list.items, latest);
  assert.equal(list.renderRow, render, 'scrolling uses the new renderer');
});
