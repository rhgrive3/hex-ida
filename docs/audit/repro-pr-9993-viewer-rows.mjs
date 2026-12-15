// #9993 C398–401: run CodeViewer row mapping, selection, scrolling and pointer
// handlers on synthetic rows and a fake viewport, bypassing the constructor.
// _render tests stub _ensurePool and _renderFixed; _paintFixedRow is exercised
// separately with _paintBase recording its inputs. No browser or backend.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeViewer } from '../../js/viewer.js';

const high = 2n ** 53n + 5n;
const make = (rows = 80n, width = 4) => {
  const view = Object.assign(Object.create(CodeViewer.prototype), {
    vp: { clientHeight: 120, scrollTop: 0, classList: { toggle() {} } },
    rowsEl: { style: {} }, rowH: 20, baseRow: 0, pool: [],
    region: { id: 'sheet', vmAddr: 100n, size: rows * BigInt(width) },
    fixedInstructionSize: () => width, isVariableAsm: () => false,
    architectureId: () => 'unknown', mode: 'asm', variableNavigation: 0,
    selAnchor: -1, selFocus: -1, markedRow: -1, rangeMode: false,
    invalidate() {}, onRangeChange() {}, onSelect() {},
  });
  view._setTotalRows(rows);
  view._recomputeWindow(false);
  return view;
};

test('398: finite scroll, truncated local rows and out-of-window empty render', () => {
  for (const n of [80n, high + 500000n]) {
    const v = make(n);
    v._ensurePool = n => { v.count = n; };
    v._renderFixed = (start, end) => { v.range = [start, end]; };
    v.onTopChange = row => { v.reported = row; };
    v.pageRow = n > 80n ? high - 5n : 0n;
    for (const y of [-4, NaN, 39.75]) {
      v.vp.scrollTop = y;
      v._render();
      assert.equal(BigInt(v.topRow()), v.pageRow + (y > 0 ? 1n : 0n));
      assert.equal(v.reported, v.topRow());
      assert.equal(v.count, 18);
    }
    assert.equal(v.rowAddress(4.75), 116n);
    assert.equal(v.rowAddress(NaN), null);
    assert.equal(v.clampRow(2.75), 2);
    v.vp.scrollTop = (v.windowRows + 20) * v.rowH;
    v._render();
    assert.equal(v.count, 0);
    assert.equal(v.range[0], v.range[1], 'no phantom row after resize');
  }
});

test('398/399: synthetic indexed and variable row labels have stable lookups', () => {
  const v = make();
  assert.equal(v.rowOfAddress(' 112 '), 3);
  assert.equal(v.rowOfAddress(104.5), null);
  assert.equal(v.rowOfAddress(''), null);
  assert.equal(v.goToAddress(null), false);
  assert.equal(v.goToAddress('unselected'), false);
  assert.equal(v.goToAddress('160'), true);
  assert.equal(v.topRow(), 13);
  v.isVariableAsm = () => true;
  v.variableRows = Array.from({length: 50}, (_, i) => ({address: 100n + 3n * BigInt(i), length: 3}));
  assert.equal(v.rowAddress(7.9), 121n);
  assert.equal(v.rowAddress(7n), 121n);
  assert.equal(v.rowAddress(Infinity), null);
  assert.equal(v._goToKnownVariableAddress(' '), false);
  assert.equal(v._goToKnownVariableAddress('124','top'), true);
  assert.equal(v.topRow(), 8);
});

test('399: blank row leaves focus unchanged and large text rows remain exact', () => {
  const v = make(high + 800n);
  v.goToRow(String(high), 'top');
  assert.equal(v.topRow(), high);
  v.goToRow('  ', 'top');
  v._goToRowPaged('not chosen', 'top');
  assert.equal(v.topRow(), high);
  assert.equal(v.rowAddress(String(high)), v.rowAddress(high));
  assert.equal(v.rowOfAddress(v.rowAddress(String(high))), high);
});

test('399: resize and scroll normalization avoid non-finite layout values', () => {
  for (const n of [1000000n, high + 800n]) {
    const v = make(n);
    v.vp.scrollTop = NaN;
    v._rebase();
    assert.equal(v.topRow(), 0);
    assert.equal(v.baseRow, 0);
    assert.equal(v.pageRow, 0n);
    v.vp.clientHeight = NaN;
    v.rowH = NaN;
    v._ensurePool = n => { v.count = n; };
    v._renderFixed = () => {};
    v.onTopChange = row => { v.reported = row; };
    v._render();
    assert.equal(v.reported, 0);
    assert.equal(v.topRow(), 0);
    assert.equal(v.count, 12);
  }
});

test('399/401: scrollbar endpoints and ordinary near-end recentering preserve exact page', () => {
  const v = make(high + 500000n);
  const maxPage = v.totalRowsBig - BigInt(v.windowRows);
  v.vp.scrollTop = v.windowRows * v.rowH - v.vp.clientHeight;
  v._rebase();
  assert.equal(v.pageRow, maxPage);
  assert.equal(v.topRow(), v.totalRowsBig - BigInt(v.visibleRows()));
  v.vp.scrollTop = 0;
  v._rebase();
  assert.equal(v.topRow(), 0);
  v.maxBase = 0;
  v.pageRow = maxPage - 4n;
  v.vp.scrollTop = v._settledScrollTop = v.windowRows * v.rowH - 440;
  const before = v.topRow();
  v._rebase();
  assert.equal(v.pageRow, maxPage, 'page can advance when no local base shift is available');
  assert.equal(v.topRow(), before);
});

test('400: unavailable rows are not row zero; finite integer overshoot clamps to the end', () => {
  for (const n of [80n, high + 200n]) {
    const v = make(n);
    assert.equal(v.rowAddress(null), null);
    assert.equal(v.rowAddress('42.75'), 268n);
    assert.equal(v.rowAddress('10.0'), 140n);
    assert.equal(v.rowAddress('1e2'), 500n);
    assert.equal(v.rowAddress(' '), null);
    assert.equal(v.rowAddress(false), null);
    assert.equal(v.clampRow(NaN), 0);
    assert.equal(v.clampRow(-Infinity), 0);
    // Current main and batches 4/5/8 treat non-finite input as missing.
    assert.equal(v.clampRow(Infinity), 0);
    assert.equal(BigInt(v.clampRow(10n ** 320n)), n - 1n);
  }
});

test('400: display text and paint cells agree for a short final row at different widths', () => {
  const bytes = new TextEncoder().encode('ABCDEFGHIJKLMNOPQ');
  for (const width of [2, 4, 8]) {
    const v = make(10n, width);
    const entry = {bytes};
    v.backend = { peek: (_id,_chunk,isLabel) => isLabel ? null : entry };
    v._paintBase = (_el,row,_y,label,cells) => { v.painted = [row,label,Array.from(cells)]; };
    for (let i = 0; i * width < bytes.length; i++) {
      const cells = [...bytes.slice(i * width,(i + 1) * width)];
      const visible = v.rowData(i);
      assert.equal(visible.bytes, cells.map(n => n.toString(16).toUpperCase()).join(' '));
      v._paintFixedRow({},i,entry,null,0);
      assert.deepEqual(v.painted, [i,100n + BigInt(i * width),cells]);
    }
  }
});

test('400: page selection crosses the numeric limit; short scrollbar stays on its track', () => {
  const v = make(high + 800n);
  v.beginRange(Number.MAX_SAFE_INTEGER);
  v.extendByRows(6.5);
  assert.deepEqual(v.selectionRange(), {start: Number.MAX_SAFE_INTEGER, end: high, count: 7n});
  assert.equal(v._rowPlus(high, NaN), high);
  v.track = {}; v.thumb = {style: {}};
  v._updateScrubber(12,6,high);
  assert.equal(v.thumb.style.top, '0px');
});

test('401: changing the row layout reports remapped selection or deselection once', () => {
  for (const row of [2,3]) {
    const v = make(80n,8);
    const selected = [];
    v.mode = 'hex';
    v.onSelect = row => selected.push(row);
    v.select(row, false);
    v.setMode('asm');
    assert.deepEqual(selected, [row === 2 ? 1 : -1]);
    assert.equal(v.selectedRow, selected[0]);
  }
});

test('400/401: leaving a row stops long press; an outside release cannot select a stale row', () => {
  const v = make();
  const saved = Object.getOwnPropertyDescriptor(globalThis,'window');
  const handlers = {}, outside = {}, selection = [];
  v.onSelect = row => selection.push(row);
  v.vp.addEventListener = (type, f) => { handlers[type] = f; };
  const target = {closest: q => q === '.row' ? {_row: 5} : null};
  const event = {pointerId: 1,pointerType:'touch',target,clientX:10,clientY:22};
  const timers = new Map();
  const original = [globalThis.setTimeout, globalThis.clearTimeout];
  try {
    globalThis.window = {addEventListener(type,f) { outside[type] = f; }};
    globalThis.setTimeout = f => { timers.set(1,f); return 1; };
    globalThis.clearTimeout = key => timers.delete(key);
    v._bindPointer();
    handlers.pointerdown(event);
    assert.equal(timers.size, 1);
    handlers.pointerleave(event);
    assert.equal(timers.size, 0);
    outside.pointerup({...event,target:null});
    handlers.pointerup(event);
    assert.deepEqual(selection, []);
    handlers.pointerdown(event);
    outside.pointercancel({...event,pointerId:2});
    handlers.pointerup(event);
    assert.deepEqual(selection, [5]);
    handlers.pointerdown(event);
    outside.pointercancel(event);
    assert.equal(timers.size, 0);
    handlers.pointerup(event);
    assert.deepEqual(selection, [5]);
  } finally {
    [globalThis.setTimeout,globalThis.clearTimeout] = original;
    if (saved) Object.defineProperty(globalThis,'window',saved);
    else delete globalThis.window;
  }
});

test('control: nonfinite inputs do not move an existing viewport or invent an indexed row', () => {
  for (const total of [1000000n, high + 800n]) {
    const v = make(total);
    v.goToRow(total - 100n, 'top');
    const expected = [v.topRow(), v.pageRow, v.baseRow, v.vp.scrollTop];
    for (const val of [Infinity, -Infinity, NaN]) {
      assert.equal(v.clampRow(val), 0);
      assert.equal(v.rowAddress(val), null);
      v.goToRow(val, 'top');
      assert.deepEqual([v.topRow(), v.pageRow, v.baseRow, v.vp.scrollTop], expected);
      v.vp.scrollTop = val;
      v._rebase();
      assert.deepEqual([v.pageRow, v.baseRow], expected.slice(1,3));
      v.vp.scrollTop = expected[3];
      assert.equal(v.topRow(), expected[0]);
    }
  }
});

test('control: an empty list hides recycled cells and emits no selection or position event', () => {
  const v = make(0n);
  v.pool = [{style:{display:'block'}}];
  v.onSelect = v.onTopChange = () => assert.fail('no active row');
  for (const row of [0, Infinity, -Infinity, 6n, high]) {
    v.select(row);
    v.goToRow(row);
    assert.equal(v.clampRow(row), 0);
    assert.equal(v.selectedRow, -1);
    assert.equal(v.selectionRange(), null);
  }
  v._rebase();
  v._render();
  assert.equal(v.pool[0].style.display, 'none');
  assert.equal(v.topRow(), 0);
});

test('control: ordinary lists retain scrollbar jumps to both ends', () => {
  const v = make(1000000n);
  v.vp.scrollTop = v.windowRows * v.rowH - v.vp.clientHeight;
  v._rebase();
  assert.equal(v.topRow(), v.totalRows - v.visibleRows());
  assert.equal(v.baseRow, v.maxBase);
  v.vp.scrollTop = 0;
  v._rebase();
  assert.equal(v.topRow(), 0);
});

test('399: partial row text is ignored, signed decimal and unsigned hexadecimal stay valid', () => {
  const v = make();
  v.goToRow('+12', 'top');
  assert.equal(v.topRow(), 12);
  v.goToRow('+0x1', 'top');
  assert.equal(v.rowOfAddress('-0x1'), null);
  assert.equal(v.topRow(), 12);
  v.goToRow('0xA', 'top');
  assert.equal(v.topRow(), 10);
});

test('control: a huge virtual extent still has a finite viewport at the last row', () => {
  const n = 1n << 61n;
  const v = make(n);
  v.goToRow(n - 1n, 'top');
  assert.equal(v.topRow(), n - BigInt(v.visibleRows()));
  assert.equal(v.rowOfAddress(v.rowAddress(n - 1n)), n - 1n);
  for (const value of [v.totalRows, v.windowRows, v.vp.scrollTop]) assert.ok(Number.isFinite(value));
});
