import test from 'node:test';
import assert from 'node:assert/strict';
import { scanUtf16Buffer } from '../js/binary/strings.js';
import { queryFunctionsFast, queryStrings } from '../js/ui/explorer-index.js';
import { createMultiRegionSearchPager } from '../js/ui/panels/search.js';
import { CodeViewer } from '../js/viewer.js';

test('Goal 1: scanUtf16Buffer detects UTF-16LE/BE without ASCII or NOP false positives', () => {
  const ascii = Buffer.from('HelloASCII\0\0', 'utf8');
  const u16le = Buffer.from('UTF16LE_Secret\0', 'utf16le');
  // Swap bytes for UTF-16BE since Node Buffer('utf16be') is not standard
  const rawBe = Buffer.from('UTF16BE_Token\0', 'utf16le');
  for (let i = 0; i + 1 < rawBe.length; i += 2) {
    const tmp = rawBe[i]; rawBe[i] = rawBe[i + 1]; rawBe[i + 1] = tmp;
  }
  const nops = Buffer.from([0x1f, 0x20, 0x03, 0xd5, 0x1f, 0x20, 0x03, 0xd5, 0xc0, 0x03, 0x5f, 0xd6]);
  const sep = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  const buf = new Uint8Array(Buffer.concat([ascii, sep, u16le, sep, rawBe, sep, nops]));
  const excludeRanges = [[0, 10]]; // 'HelloASCII'
  const hits = scanUtf16Buffer(buf, { minLength: 4, utf16: 'both', excludeRanges });
  assert.ok(hits.some((h) => h.text === 'UTF16LE_Secret' && h.encoding === 'utf16le'));
  assert.ok(hits.some((h) => h.text === 'UTF16BE_Token' && h.encoding === 'utf16be'));
  assert.equal(hits.length, 2, 'should not emit duplicate wrong-endian or NOP/ASCII false positives');
});

test('Goal 1: queryStrings preserves scannedRegions and totalRegions metadata', async () => {
  const rows = [
    { addr: 0x1000n, text: 'alpha_str' },
    { addr: 0x1020n, text: 'beta_str' },
  ];
  rows.complete = false;
  rows.truncated = true;
  rows.truncationReason = 'input-budget';
  rows.scannedBytes = 1024;
  rows.scannedRegions = 15;
  rows.totalRegions = 15;
  rows.unscannedRegions = [];

  const res = await queryStrings(rows, 'beta', { offset: 0, limit: 10 });
  assert.equal(res.length, 1);
  assert.equal(res[0].text, 'beta_str');
  assert.equal(res.scannedRegions, 15);
  assert.equal(res.totalRegions, 15);
  assert.equal(res.complete, false);
});

test('Goal 3: queryFunctionsFast chunks index build, sorts size without BigInt comparator, and counts excludedCount', async () => {
  const funcs = [0x1000n, 0x1100n, 0x1200n, 0x1300n];
  const funcEnds = [0x1040n, null, 0x1280n, 0x1310n];
  const symbols = {
    gen: 1,
    funcs,
    addrs: funcs,
    names: ['fn_small', 'fn_unknown', 'fn_large', 'lib_fn'],
    funcEnds,
  };
  const excludeSet = new Set([0x1300n]);
  const res = await queryFunctionsFast({ symbols }, '', {
    offset: 0,
    limit: 10,
    sort: 'size',
    excludeSet,
  });
  assert.equal(res.excludedCount, 1);
  assert.equal(res.total, 3);
  assert.deepEqual(res.items.map((x) => x.name), ['fn_large', 'fn_small', 'fn_unknown']);
  assert.equal(res.items[2].size, null);
});

test('Goal 4: CodeViewer._rebase maps large scrollbar jumps across the full binary range', () => {
  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevDoc = globalThis.document;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '24' });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.document = { documentElement: { style: { setProperty() {} } } };
  try {
  const vp = {
    clientHeight: 600,
    scrollTop: 0,
    addEventListener() {},
    removeEventListener() {},
  };
  const rowsEl = { style: { height: '0px' }, children: [] };
  const viewer = new CodeViewer({
    viewport: vp,
    rows: rowsEl,
    backend: { peek() { return null; }, want() {}, wantRange() {} },
  });
  viewer.rowH = 24;
  viewer.region = { id: 'r0', vmAddr: 0x1000n, size: 4_000_000n, exec: true };
  viewer._setTotalRows(1_000_000n);
  viewer._recomputeWindow(false);

  const windowPx = viewer.windowRows * viewer.rowH;
  const maxScroll = windowPx - vp.clientHeight;
  // Jump native scrollbar to 100% (bottom)
  vp.scrollTop = maxScroll;
  viewer._rebase();
  assert.equal(viewer.baseRow, viewer.maxBase, 'jumping scrollbar to 100% must reach maxBase');
  const endTop = viewer.topRow();
  assert.ok(endTop >= viewer.totalRows - viewer.visibleRows() - 1, `expected endTop near totalRows, got ${endTop}`);

  // Jump native scrollbar back to 0% (top)
  vp.scrollTop = 0;
  viewer._rebase();
  assert.equal(viewer.baseRow, 0, 'jumping scrollbar to 0% must reach baseRow 0');
  assert.equal(viewer.topRow(), 0);
  } finally {
    if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = prevGetComputedStyle;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('Goal 5: createMultiRegionSearchPager iterates across multiple code and data regions', async () => {
  const regions = [
    { id: 'r1', name: '__text', section: '__text', size: 100n, exec: true },
    { id: 'r2', name: '__cstring', section: '__cstring', size: 100n, exec: false },
  ];
  const queries = {
    async search(_snap, query) {
      if (query.regionId === 'r1') {
        return { value: [{ addr: 0x1000n, text: 'hit1' }], page: { next: null }, completeness: 'complete' };
      }
      return { value: [{ addr: 0x2000n, text: 'hit2' }], page: { next: null }, completeness: 'complete' };
    },
  };
  const pager = createMultiRegionSearchPager(queries, { snapshotId: 's1' }, regions, { kind: 'hex', hex: '41' });
  const res = await pager.next();
  assert.equal(res.done, true);
  assert.equal(res.value.length, 2);
  assert.equal(res.value[0].regionName, '__text');
  assert.equal(res.value[1].regionName, '__cstring');
});
