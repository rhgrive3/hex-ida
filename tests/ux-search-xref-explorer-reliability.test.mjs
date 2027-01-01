import '../docs/audit/repro-pr-9993-explorer-labels.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { scanUtf16Buffer } from '../js/binary/strings.js';
import { queryFunctions, queryFunctionsFast, queryStrings } from '../js/ui/explorer-index.js';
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
  // REG-EXPLORER-SIZE: the old "unknown" fixture actually has a bounded
  // 256-byte gap. It sorts above 128 B, but has no recorded extent.
  const bounded = await queryFunctionsFast({ symbols }, '', { sort: 'size', excludeSet });
  assert.deepEqual(bounded.items.map(x => [x.name, x.size, x.estimatedSize]), [
    ['fn_unknown', null, 256n], ['fn_large', 128n, undefined], ['fn_small', 64n, undefined],
  ]);
  // Retain the unknown-last case with a gap beyond the 1 MiB estimate limit.
  symbols.funcs = symbols.addrs = [0x1000n, 0x1100n, 0x101200n, 0x101300n];
  symbols.funcEnds = [0x1040n, null, 0x101280n, 0x101310n];
  symbols.gen++;
  excludeSet.add(0x101300n);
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
  assert.equal(res.items[2].estimatedSize, undefined);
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


test('#9993: malformed canonical function rows do not crash or claim completeness', async () => {
  const app = {analysisQueries:{
    snapshot:async()=>({}),
    functions:async()=>({value:[null,{address:'bad'},{address:false},{address:2**53},{address:'0x20',name:'good'},{address:9007199254740993n,name:'exact'}],completeness:'complete',status:{completeness:'complete'},page:{returned:6,total:6,next:null}})
  }};
  const rows = await queryFunctions(app,'');
  assert.deepEqual(rows.map(r=>[r.addr,r.name]),[[32n,'good'],[9007199254740993n,'exact']]);
  assert.equal(rows.completeness,'partial');
  assert.equal(rows.queryStatus.completeness,'partial');
  assert.equal(rows.queryPage.returned,2);
  assert.equal(rows.queryPage.total,null);
});

test('#9993: nonmonotonic function lists keep names, sizes and address order', async () => {
  const symbols = {gen:1, funcs:[30n,10n,20n], addrs:[10n,20n,30n], names:['ten','twenty','thirty'], funcEnds:[34n,13n,22n]};
  const result = await queryFunctionsFast({symbols},'',{sort:'address'});
  assert.deepEqual(result.items.map(r=>[r.addr,r.name,r.size]),[[10n,'ten',3n],[20n,'twenty',2n],[30n,'thirty',4n]]);
  assert.deepEqual(symbols.funcs,[30n,10n,20n]);
  const again = await queryFunctionsFast({symbols},'',{sort:'name'});
  assert.equal(again.total,3);
});

test('#9993: string search sees edited text, replacement rows and blank-page metadata', async () => {
  const row = {text:'alpha'};
  const rows = [row];
  rows.scannedRegions=1; rows.totalRegions=2; rows.complete=false;
  assert.equal((await queryStrings(rows,'alpha')).length,1);
  row.text='beta';
  assert.equal((await queryStrings(rows,'alpha')).length,0);
  assert.equal((await queryStrings(rows,'beta'))[0],row);
  const replacement={text:'beta'};
  rows[0]=replacement;
  assert.equal((await queryStrings(rows,'beta'))[0],replacement);
  const page=await queryStrings(rows,'',{offset:1,limit:1});
  assert.equal(page.length,0);
  assert.deepEqual(page.queryPage,{offset:1,limit:1,returned:0,total:null,next:null});
  assert.equal(page.scannedRegions,1);
  assert.equal(page.totalRegions,2);
  assert.equal(page.complete,false);
});


test('#9993 batch 5: DataView symbol storage uses canonical query and typed arrays stay indexed', async () => {
  let calls=0;
  const app={symbols:{funcs:new DataView(new ArrayBuffer(8))},analysisQueries:{
    snapshot:async()=>({id:'fixture'}),
    functions:async()=>{calls++;return {value:[{address:'0x20000000000001',name:'exact'}],completeness:'complete',page:{offset:0,limit:120,returned:1,total:1,next:null}};}
  }};
  const fallback=await queryFunctionsFast(app,'');
  assert.equal(calls,1);
  assert.deepEqual(fallback.items,[{addr:0x20000000000001n,name:'exact',size:null}]);
  assert.equal(fallback.complete,true);
  app.symbols={gen:1,funcs:new BigUint64Array([0x20000000000001n]),addrs:new BigUint64Array([0x20000000000001n]),names:['exact'],funcEnds:new BigUint64Array([0x20000000000005n])};
  const indexed=await queryFunctionsFast(app,'');
  assert.equal(calls,1);
  assert.deepEqual(indexed.items,[{addr:0x20000000000001n,name:'exact',size:4n}]);
});

test('#9993 batch 9: independent label order cannot drop July, renames or first duplicate', async () => {
  for (const funcs of [[3,5,9,12], [9,3,12,5], [3,12,5,9]]) {
    const symbols = {funcs, addrs:[3,5,12,null,9,9], names:['May','June','March','skip','July','second'],
      renames:new Map([['5','Summer']]), funcEnds:funcs.map(id=>id+2)};
    const all = await queryFunctionsFast({symbols},'');
    assert.deepEqual(all.items.map(r=>[r.name,r.size]),[['May',2n],['Summer',2n],['July',2n],['March',2n]]);
    const july = await queryFunctionsFast({symbols},'july');
    assert.deepEqual(july.items.map(r=>r.addr),[9n]);
  }
});

test('#9993 batch 9: exact label wins over a matching ID and partial names before pages and filters', async () => {
  for (const numericName of ['Tea', null]) {
    const symbols = {funcs:[1n,0xabcdn,0xabcen,0xabcfn],addrs:[1n,0xabcdn,0xabcen,0xabcfn],
      names:['sub_abcde',numericName,'sub_abcd','sub_ABCD']};
    const query = options=>queryFunctionsFast({symbols},'sub_ABCD',options);
    const first = await query({limit:1});
    assert.equal(first.total,2);
    assert.deepEqual(first.items.map(r=>r.addr),[0xabcen]);
    assert.deepEqual((await query({limit:1,offset:1})).items.map(r=>r.addr),[0xabcfn]);
    assert.equal((await query({limit:1,offset:2})).items.length,0);
    const hidden = await query({excludeSet:new Set([0xabcen,0xabcfn])});
    assert.equal(hidden.total,0);
    assert.equal(hidden.excludedCount,2);
    symbols.names=['sub_abcde',numericName,'Monday','Tuesday'];
    symbols.gen=1;
    assert.deepEqual((await query({})).items.map(r=>r.addr),[0xabcdn]);
    symbols.funcs=[1n,0xabcen,0xabcfn];
    symbols.gen=2;
    assert.deepEqual((await query({})).items.map(r=>r.addr),[1n]);
  }
});

test('#9993 batch 9: interrupted label-order check must not publish stale captions', async () => {
  const addrs=Array.from({length:4200},(_,i)=>i+2);
  addrs.push(1);
  const symbols={gen:1,funcs:[1],addrs,names:addrs.map(n=>'Day '+n)};
  const old=queryFunctionsFast({symbols},'');
  Object.assign(symbols,{gen:2,funcs:[2],addrs:[2],names:['Today']});
  assert.deepEqual((await old).items.map(r=>r.name),['Today']);
  Object.assign(symbols,{gen:3,funcs:[1],addrs,names:addrs.map(n=>'Day '+n)});
  const controller=new AbortController();
  const cancelled=queryFunctionsFast({symbols},'',{signal:controller.signal});
  controller.abort();
  await assert.rejects(cancelled,{name:'AbortError'});
  assert.deepEqual((await queryFunctionsFast({symbols},'')).items.map(r=>r.name),['Day 1']);
});

test('#9993 batch 9: a generated label remains a prefix match only after exact matches miss', async () => {
  // The middle of sub_1AB is not a label prefix, and a named row is not sub_AB34.
  const ids = [1n, 0x1abn, 0xab12n, 0xab34n, 0xabffn];
  const symbols = { funcs: ids, addrs: ids, names: ['old_sub_ab', null, null, 'Citrus', null] };
  const page = options => queryFunctionsFast({ symbols }, '  Sub_aB  ', options);
  const first = await page({ limit: 1 });
  assert.equal(first.total, 3);
  assert.deepEqual(first.items.map(row => row.name), ['sub_AB12']);
  const later = await page({ offset: 1, limit: 2 });
  assert.deepEqual(later.items.map(row => row.name), ['sub_ABFF', 'old_sub_ab']);
  const filtered = await page({ filterSet: new Set(ids.slice(1)), excludeSet: new Set([0xab12n]) });
  assert.deepEqual([filtered.total, filtered.excludedCount], [1, 1]);
  assert.deepEqual(filtered.items.map(row => row.name), ['sub_ABFF']);

  symbols.renames = new Map([[1n, 'sub_AB']]);
  symbols.gen = 1;
  assert.deepEqual((await page({})).items.map(row => row.addr), [1n]);
  assert.equal((await page({ excludeSet: new Set([1n]) })).total, 0);
  symbols.renames.clear();
  symbols.funcs = [1n, 0xabn, ...ids.slice(1)];
  symbols.gen = 2;
  assert.deepEqual((await page({})).items.map(row => row.addr), [0xabn]);
});

test('REG-FILTER-LIBRARY-MATCHES: classify only matches, before counts and pagination', async () => {
  const symbols = { funcs:[10n,20n,30n,40n], addrs:[10n,20n,30n,40n],
    names:['other','matchOne','matchTwo','matchThree'], gen:1 };
  const visited = [];
  const result = await queryFunctionsFast({symbols}, 'match', {
    limit:1, excludeMatch:addr => { visited.push(addr); return addr===20n; },
  });
  assert.deepEqual(visited,[20n,30n,40n]);
  assert.equal(result.total,2);
  assert.equal(result.excludedCount,1);
  assert.deepEqual(result.items.map(x=>x.addr),[30n]);
});

test('REG-REPEAT-FUNCTION-QUERY: reuse text matches, never the filtered page or discovery state', async () => {
  let checks = 0;
  // Count real text comparisons without relying on wall-clock timings.
  class Label extends String {
    toLowerCase() { return this; }
    includes(word) { checks++; return super.includes(word); }
  }
  const funcs = [1n, 2n, 3n, 4n];
  const symbols = { funcs, addrs:funcs, gen:1, names:['hit', 'a hit', 'hit b', new Label('unrelated')] };
  const app = { symbols, functionsBusy:true };
  const query = opts => queryFunctionsFast(app, ' Hit ', opts);
  const first = await query({ limit:1, excludeSet:new Set([1n]) });
  assert.equal(first.complete, false);
  assert.equal(first.excludedCount, 1);
  assert.deepEqual(first.items.map(x=>x.addr), [3n]);
  first.items[0].name = 'changed by caller';
  app.functionsBusy = false;
  const before = checks;
  assert.ok(before > 0);
  const again = await query({ sort:'priority', savedSet:new Set([2n]), excludeMatch:addr=>addr===1n });
  assert.deepEqual(again.items.map(x=>[x.addr,x.name]), [[2n,'a hit'], [3n,'hit b']]);
  assert.equal(again.complete, true);
  assert.equal(again.excludedCount, 1);
  assert.deepEqual((await query({ offset:1, limit:1 })).items.map(x=>x.addr),[3n]);
  assert.deepEqual((await query({ filterSet:new Set([1n]) })).items.map(x=>x.addr),[1n]);
  assert.equal(checks, before, 'the second page and filter changes must not rescan unrelated labels');
  symbols.names[0] = 'other';
  symbols.gen++;
  assert.deepEqual((await query()).items.map(x=>x.addr),[3n,2n]);
  assert.ok(checks > before);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(query({ signal:controller.signal }), { name:'AbortError' });
  app.functionsBusy = true;
  assert.equal((await queryFunctionsFast(app, 'missing')).total, null);
  app.functionsBusy = false;
  assert.equal((await queryFunctionsFast(app, 'missing')).total, 0);
  app.symbols = { funcs:[5n], gen:2, addrs:[5n], names:['missing'] };
  assert.equal((await queryFunctionsFast(app, 'missing')).items[0].addr, 5n);
});

test('REG-REPEAT-FUNCTION-QUERY: a warm hit cannot escape an index switch or cancellation', async () => {
  const app = { symbols:{ funcs:[1n], addrs:[1n], names:['hit'] } };
  await queryFunctionsFast(app, 'hit');
  const old = queryFunctionsFast(app, 'hit');
  app.symbols = { funcs:[2n], addrs:[2n], names:['hit'] };
  await assert.rejects(old, { name:'AbortError' });
  assert.deepEqual((await queryFunctionsFast(app,'hit')).items.map(x=>x.addr), [2n]);
  const controller = new AbortController();
  await assert.rejects(queryFunctionsFast(app, 'hit', {
    signal:controller.signal, excludeMatch:() => { controller.abort(); return false; },
  }), { name:'AbortError' });
});

test('REG-REPEAT-FUNCTION-QUERY: a broad match must not truncate results at the retention limit', async () => {
  const funcs = Array.from({ length:4100 }, (_,i)=>BigInt(i+1));
  const app = { symbols:{ funcs, addrs:funcs, names:funcs.map(i=>'hit '+i) } };
  for (let i=0; i<2; i++) {
    const page = await queryFunctionsFast(app,'hit',{offset:4096});
    assert.equal(page.total, 4100);
    assert.deepEqual(page.items.map(x=>x.addr), funcs.slice(4096));
  }
});

test('REG-COLD-FUNCTION-QUERY: only matching rows need extents, using unfiltered bounds and original indices', async () => {
  const calls = [];
  const symbols = {
    funcs:[60n, 10n, 10n, 20n, 50n, 100n],
    addrs:[10n, 20n, 50n, 60n, 100n],
    names:['hitA', 'other', 'hitB', 'hitC', 'tail'],
    _functionEnd(i) { calls.push(i); return i === 0 ? 80n : null; },
  };
  const app = { symbols };
  const missing = await queryFunctionsFast(app, 'missing');
  assert.equal(missing.total, 0);
  assert.equal(calls.length, 0, 'a miss must not query any function end');
  const hidden = await queryFunctionsFast(app, 'hit', { sort:'size', excludeSet:new Set([50n]) });
  assert.equal(hidden.excludedCount, 1);
  assert.deepEqual(hidden.items.map(r => [r.addr, r.size, r.estimatedSize]), [
    [60n,20n,undefined], [10n,null,10n], [10n,null,10n],
  ]);
  assert.deepEqual(calls.slice().sort(), [0,1,2]);
  const full = await queryFunctionsFast(app, 'hit', { sort:'size-asc' });
  assert.deepEqual(full.items.map(r => r.addr), [10n,10n,50n,60n]);
  assert.deepEqual(calls.slice().sort(), [0,1,2,4]);
});

test('REG-COLD-FUNCTION-QUERY: address pages keep hidden neighbours across rank changes', async () => {
  const calls = [];
  const funcs = [10n, 20n, 30n, 50n, 80n];
  const symbols = {
    funcs, addrs:funcs, names:['unrelated', 'hitPart', 'skip', 'hit', null],
    _functionEnd(i) { calls.push(i); return null; },
  };
  const app = { symbols };
  const page = await queryFunctionsFast(app, 'hit', { limit:1 });
  assert.deepEqual(page.items, [{ addr:50n, name:'hit', size:null, estimatedSize:30n }]);
  assert.deepEqual(calls, [3]);
  const all = await queryFunctionsFast(app, 'hit');
  assert.deepEqual(all.items.map(r => [r.addr, r.estimatedSize]), [[50n,30n],[20n,10n]]);
  assert.deepEqual(calls, [3,1]);
  assert.equal((await queryFunctionsFast(app, 'sub_ 50')).items[0].name, 'sub_50');
  assert.equal((await queryFunctionsFast(app, '0x0050')).items[0].addr, 80n);
});

test('REG-COLD-FUNCTION-QUERY: deferred size ranking stops on cancellation or a file switch', async () => {
  const funcs = Array.from({ length:4100 }, (_,i) => BigInt(i + 1));
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let reads = 0;
    const app = { symbols:{
      funcs, addrs:funcs, names:funcs.map(() => 'hit'),
      _functionEnd(i) {
        if (++reads === 1) queueMicrotask(() => {
          if (cancel) controller.abort();
          else app.symbols = { funcs:[5000n], addrs:[5000n], names:['hit'] };
        });
        return funcs[i] + 1n;
      },
    } };
    await queryFunctionsFast(app, 'absent');
    assert.equal(reads, 0);
    await assert.rejects(queryFunctionsFast(app, 'hit', {
      sort:'size', signal:controller.signal,
    }), { name:'AbortError' });
    assert.equal(reads, 4096);
    const next = await queryFunctionsFast(app, 'hit', { sort:'size', limit:1 });
    assert.equal(next.total, cancel ? funcs.length : 1);
    assert.equal(next.items[0].addr, cancel ? 1n : 5000n);
  }
});

test('REG-SPARSE-NAME-PAGE: match the first real label, preserve neighbouring starts and fall back for other queries', async () => {
  const funcs = BigUint64Array.from({ length:40000 }, (_, i) => BigInt(i + 1) * 16n);
  const symbols = { gen:1, funcs, addrs:BigUint64Array.of(16n,16n,32n,48n,55n,80n),
    names:['one', 'shadow', 'Example', 'an example', 'example', '_ZN4Base3fooEi'] };
  const app = { symbols };
  const search = (q, extra) => queryFunctionsFast(app, q, extra);
  const page = await search('example', { offset:0, limit:1 });
  assert.equal(page.total, 2);
  assert.deepEqual(page.items, [{ addr:32n, name:'Example', size:null, estimatedSize:16n }]);
  assert.deepEqual((await search('example', { excludeSet:[32n] })).items.map(r => r.addr), [48n]);
  assert.equal((await search('shadow')).total, 0);
  assert.equal((await search('base::foo')).total, 1);
  assert.equal((await search('')).total, 40000);
  assert.equal((await search('sub_10')).items[0].addr, 16n);
  const miss = { symbols:{ ...symbols } };
  assert.equal((await queryFunctionsFast(miss, 'absent')).total, 0);
  miss.symbols.names[0] = 'absent';
  miss.symbols.gen++;
  assert.equal((await queryFunctionsFast(miss, 'absent')).items[0].addr, 16n);
});

test('REG-DELTA-EXPLORER: a single rename must not refold thousands of unrelated names', async () => {
  const { SymbolIndex } = await import('../js/symbols.js');
  const funcs = BigUint64Array.from({ length:5000 }, (_,i) => BigInt(i+1));
  const symbols = new SymbolIndex({ funcs, addrs:funcs.subarray(0,4999), names:Array.from(funcs.subarray(0,4999), i => 'item' + i) });
  let reads = 0;
  symbols.names = new Proxy(symbols.names, { get(target, key) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return target[key];
  } });
  const app = { symbols };
  const search = q => queryFunctionsFast(app, q);
  await search('');
  assert.ok(reads >= 4999);
  assert.equal((await search('newTitle')).items.length, 0);
  reads = 0;
  symbols.rename(42n, 'newTitle');
  assert.deepEqual((await search('newTitle')).items.map(r => r.addr), [42n]);
  assert.ok(reads < 4, 'a rename must not reread all labels: ' + reads);
  symbols.rename(42n, '');
  assert.equal((await search('newTitle')).items.length, 0);
  assert.equal((await search('item42')).items[0].addr, 42n);
  assert.equal(symbols.addNames([{addr:5000n, name:'newTitle'}]), 1);
  assert.equal((await search('newTitle')).items[0].addr, 5000n);
  symbols.renameMany(Array.from({ length:50 }, (_,i) => [BigInt(i+1), 'Batch']));
  assert.equal((await search('batch')).items.length, 50);
  symbols.renameMany([], { replace:true });
  assert.equal((await search('batch')).items.length, 0);
  assert.equal((await search('item42')).items[0].addr, 42n);
  const expected = await queryFunctionsFast({ symbols:{ ...symbols } }, 'newTitle');
  assert.deepEqual((await search('newTitle')).items, expected.items);
});

test('REG-SPARSE-NAME-PAGE: spare the 1,604 non-function names, compare full-width slots and keep duplicate starts', async () => {
  const start = 0x200000ffffffffn;
  const funcs = BigUint64Array.from({ length:32768 }, (_,i) => start + BigInt(Math.max(0,i-1)));
  const names = ['hidden', 'sample', 'a sample', '_ZN4Base3fooEi'];
  let touched = 0;
  Object.defineProperty(names, 0, { get() { touched++; return '_ZN4Data3fooEi'; } });
  const app = { symbols:{funcs, names, addrs:BigUint64Array.of(1n,start,start+1n,start+2n)} };
  const page = await queryFunctionsFast(app, 'sample');
  assert.deepEqual(page.items.map(r => [r.addr,r.estimatedSize]), [[start,1n],[start,1n],[start+1n,1n]]);
  assert.equal(touched, 0, 'an unrelated non-function label must not be folded');
  const other = { symbols:{...app.symbols} };
  assert.deepEqual((await queryFunctionsFast(other, 'base::foo')).items.map(r=>r.addr), [start+2n]);
  const unordered = { symbols:{ funcs, names:['above','late label'], addrs:BigUint64Array.of(start+99999n,start) } };
  assert.deepEqual((await queryFunctionsFast(unordered,'late')).items.map(r=>r.addr), [start,start]);
  const controller = new AbortController();
  const pending = queryFunctionsFast({ symbols:{...app.symbols} }, 'absent', { signal:controller.signal });
  controller.abort();
  await assert.rejects(pending, { name:'AbortError' });
});

test('REG-RETURN-TO-QUERY: returning to an earlier word reuses raw hits, never hidden counts or pages', async () => {
  let comparisons = 0;
  class Counted extends String {
    toLowerCase() { return this; }
    includes(q) { comparisons++; return super.includes(q); }
  }
  const funcs = [1n, 2n, 3n];
  const app = { symbols:{ funcs, addrs:funcs, names:['first', 'next', new Counted('unused')] } };
  const find = (q, options) => queryFunctionsFast(app, q, options);
  assert.equal((await find('first', { excludeSet:[1n] })).excludedCount, 1);
  assert.equal((await find('next')).total, 1);
  const before = comparisons;
  assert.deepEqual((await find('first')).items.map(r => r.addr), [1n]);
  assert.equal(comparisons, before);
  for (let i=0; i<9; i++) await find('absent' + i);
  const after = comparisons;
  await find('first');
  assert.ok(comparisons > after, 'the oldest query was evicted');
});
