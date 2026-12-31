import assert from 'node:assert/strict';
import { SymbolIndex } from '../../js/symbols.js';
import { queryFunctions, queryFunctionsFast, queryStrings, functionSizeLookup } from '../../js/ui/explorer-index.js';

const functions = Array.from({ length:601 }, (_, i) => ({ address:BigInt(0x1000 + i * 4), name:`function_${i}`, size:4n }));
let snapshots = 0;
const requests = [];
const app = { analysisQueries:{
  async snapshot() { return { id:++snapshots }; },
  async functions(snapshot, filter, page) {
    requests.push({ snapshot, filter, page });
    if (requests.length === 1) throw Object.assign(new Error('lazy discovery advanced identity'), { code:'analysis-snapshot-stale' });
    const source = filter.address != null ? functions.filter(row => row.address === filter.address) : functions;
    const value = source.slice(page.offset, page.offset + page.limit);
    return { value, completeness:'partial', status:{ reason:'function-discovery-incomplete' },
      page:{ ...page, returned:value.length, total:null, next:page.offset + value.length < source.length ? page.offset + value.length : null } };
  },
} };
const first = await queryFunctions(app, '', { limit:200 });
assert.equal(first.length, 200);
assert.equal(snapshots, 2, 'first-use stale snapshots are replaced with a fresh canonical snapshot');
assert.equal(first.queryPage.next, 200);
assert.equal(first.completeness, 'partial', 'paging does not promote source completeness');
assert.equal(first[0].size, 4n, 'function sizes reach the view');
const second = await queryFunctions(app, '', { offset:first.queryPage.next, limit:200 });
const third = await queryFunctions(app, '', { offset:second.queryPage.next, limit:200 });
const last = await queryFunctions(app, '', { offset:third.queryPage.next, limit:200 });
assert.deepEqual([...first, ...second, ...third, ...last].map(row => row.addr), functions.map(row => row.address), 'all 601 functions are reachable without gaps or duplicates');
assert.equal(last.queryPage.next, null);
const exact = await queryFunctions(app, 'sub_1004');
assert.equal(exact[0].addr, 0x1004n);

let retries = 0;
const stale = { analysisQueries:{ async snapshot(){ return {}; }, async functions(){ retries++; throw Object.assign(new Error('stale'), {code:'analysis-snapshot-stale'}); } } };
await assert.rejects(queryFunctions(stale, ''), /stale/);
assert.equal(retries, 2, 'identity churn cannot create an unlimited retry loop');
const broken = { analysisQueries:{ async snapshot(){ return {}; }, async functions(){ throw new Error('producer failure'); } } };
await assert.rejects(queryFunctions(broken, ''), /producer failure/);
const aborted = new AbortController();
const cancelling = { analysisQueries:{ async snapshot(){ return {}; }, async functions(){ aborted.abort(); throw Object.assign(new Error('stale'), {code:'analysis-snapshot-stale'}); } } };
await assert.rejects(queryFunctions(cancelling, '', {signal:aborted.signal}), error => error.name === 'AbortError');

const strings = Array.from({length:1500}, (_, i) => ({addr:BigInt(i), text:i % 2 ? `needle-${i}` : `other-${i}`}));
Object.defineProperty(strings, 'complete', {value:false});
const collected = [];
let offset = 0;
do {
  const page = await queryStrings(strings, 'needle', {offset, limit:200});
  collected.push(...page);
  assert.equal(page.complete, false, 'partial collection disclosure survives every filtered page');
  assert.equal(page.queryPage.total, null, 'partial collections never advertise a global total');
  offset = page.queryPage.next;
} while (offset != null);
assert.deepEqual(collected, strings.filter(row => row.text.includes('needle')), 'every filtered string remains reachable');
assert.equal(await queryStrings(strings, ''), strings, 'the unfiltered list retains its lazy bounded DOM source');
console.log('ok — explorer paging, bounded stale recovery and source completeness');

// REG-FILTER-WORDS: "AppController did" found nothing in bainary-test. Words in
// any order match after every whole-query match; one missing word is no match.
{
  const names = ['-[AppController application:didFinishLaunchingWithOptions:]', '-[AppController applicationDidBecomeActive:]', 'AppController did it', '-[RootViewController didReceiveMemoryWarning]', '-[AppController window]'];
  const wordApp = { symbols:{ funcs:names.map((_, i) => BigInt(0x1000 + i * 4)), addrs:names.map((_, i) => BigInt(0x1000 + i * 4)), names } };
  const found = (await queryFunctionsFast(wordApp, 'AppController did', { sort:'address' })).items.map((row) => row.name);
  assert.deepEqual(found, [names[2], names[0], names[1]]);
  assert.equal((await queryFunctionsFast(wordApp, 'AppController nothing')).items.length, 0);
}

// REG-EXPLORER-SIZE: the full list supplies the next start, even when its
// row is hidden, on another page, or excluded by the user's search.
{
  const base = 0x20000000000001n;
  const starts = [base + 80n, base, base + 8n, base + 40n, base + 88n];
  const symbols = { gen:1, funcs:starts, addrs:starts, names:['small', 'first', 'gap', 'exact', 'tail'],
    funcEnds:[null, null, null, base + 72n, null] };
  const regions = [{vmAddr:base, size:'0x60', exec:true}];
  const view = { symbols, store:{get:key => key === 'regions' ? regions : null} };
  const rows = async (options, q = '') => (await queryFunctionsFast(view, q, options)).items;
  assert.deepEqual((await rows({sort:'size'})).map(r=>[r.name, r.size, r.estimatedSize]), [
    ['exact',32n,undefined], ['gap',null,32n], ['first',null,8n], ['small',null,8n], ['tail',null,undefined],
  ]);
  // REG-EXPLORER-DIRECTION: flip the numeric order only. Known extents
  // still precede tied estimates and the unknown tail stays at the bottom.
  assert.deepEqual((await rows({sort:'size-asc'})).map(r=>r.name), ['first','small','exact','gap','tail']);
  assert.deepEqual((await rows({sort:'size-asc',offset:1,limit:2})).map(r=>r.name), ['small','exact']);
  assert.deepEqual((await rows({})).map(r=>r.addr), [base,base+8n,base+40n,base+80n,base+88n]);
  assert.equal((await rows({sort:'size', excludeSet:new Set([base + 40n]), limit:1}))[0].estimatedSize, 32n);
  assert.equal((await rows({sort:'size'},'gap'))[0].estimatedSize, 32n);
  assert.deepEqual((await rows({sort:'priority', savedSet:new Set([base + 88n]), editedSet:new Set([base])})).map(r=>r.name),
    ['tail','first','gap','exact','small']);
  regions[0].size = 20n;
  assert.equal((await rows({},'gap'))[0].estimatedSize, 12n, 'in-place region change clamps a cached gap');
  regions[0] = {vmAddr:base.toString(), size:16, exec:true};
  assert.equal((await rows({},'gap'))[0].estimatedSize, 8n);
  assert.equal((await rows({},'small'))[0].estimatedSize, undefined, 'unmapped start');
  symbols.gen++;
  symbols.funcEnds[2] = base + 12n;
  assert.deepEqual((await rows({},'gap'))[0], {addr:base+8n, name:'gap', size:4n});
}
{
  const symbols = { funcs:[0x100000n, 0n, 0x100100n, 0x100201n, 0x100302n, 0x200303n] };
  const priority = await queryFunctionsFast({symbols}, '', {sort:'priority'});
  assert.deepEqual(priority.items.map(r=>r.estimatedSize), [1048576n,257n,257n,256n,undefined,undefined]);
  assert.equal(priority.items[0].addr, 0n);
  assert.equal(priority.items[1].addr, 0x100100n, 'fractional priority distinguishes 257 B from 256 B');
  const nested = { symbols:{funcs:[0n,8n,8n,24n,64n],functionRegions:[{start:8n,end:16n},{start:0n,end:48n}]} };
  assert.deepEqual((await queryFunctionsFast(nested, '')).items.map(r=>r.estimatedSize),
    [8n,8n,8n,24n,undefined], 'duplicate starts share the next distinct bound and nested regions expire');
  nested.symbols.funcs = [0n,4n,12n];
  assert.deepEqual((await queryFunctionsFast(nested, '')).items.map(r=>r.estimatedSize), [4n,8n,undefined]);
  assert.deepEqual((await queryFunctionsFast({symbols:{funcs:[0n,1n],funcEnds:[2n**60n,2n**60n+2n]}}, '', {sort:'size'})).items.map(r=>r.addr),
    [1n,0n], 'exact spans above Number.MAX_SAFE_INTEGER remain distinguishable');
  assert.deepEqual((await queryFunctionsFast({symbols:{funcs:[0n,1n],funcEnds:[2n**60n+2n,2n**60n+1n]}}, '', {sort:'size-asc'})).items.map(r=>r.addr), [1n,0n]);
}
{
  const canonical = {analysisQueries:{
    async snapshot() { return {}; },
    async functions(_, filter) {
      const value = [{address:12n,name:'hit2'}, {address:4n,name:'hit1'}, {address:5n,name:'other'}];
      return {value:filter.text ? value.filter(r=>r.name.includes(filter.text)) : value, completeness:'complete'};
    },
  }};
  for (const sort of ['size', 'priority']) {
    const page = await queryFunctionsFast(canonical, '', {sort,limit:1});
    assert.deepEqual(page.items, [{addr:5n,name:'other',size:null,estimatedSize:7n}]);
    assert.equal((await queryFunctionsFast(canonical, 'hit', {sort})).items[0].estimatedSize, undefined,
      'filtered canonical rows cannot establish adjacency');
  }
}

// REG-EXPLORER-CROSS-SECTION: exact extents must fit in the code section,
// even inside a larger overlapping segment. Unknowns do not win size-sort.
{
  const first = 0x1010n, second = 0x1020n, third = 0x1100n, orphan = 0x2000n;
  const regions = [
    {vmAddr:0x1000n, size:0x200n, exec:true},
    {vmAddr:first, size:0x20n, exec:true},
  ];
  const store = {get:key => key === 'regions' ? regions : null};
  const starts = [first, second, third, orphan], sizes = [0x100n, 0x10n, 0x20n, 0x400n];
  const fromSymbolIndex = {store, symbols:{
    funcs:starts, addrs:starts, names:['cross', 'at-end', 'within', 'out-of-map'],
    _functionEnd:i=>starts[i] + sizes[i],
    functionAt(addr) {
      const i = starts.indexOf(addr);
      return i < 0 ? null : {start:addr, end:addr + sizes[i], index:i};
    },
  }};
  const fromQuery = {store, analysisQueries:{
    async snapshot() { return {}; },
    async functions() {
      return {value:starts.map((address,i)=>({address, size:sizes[i]})), completeness:'complete'};
    },
  }};
  const expected = [[third, 0x20n], [second, 0x10n], [first, null], [orphan, null]];
  for (const source of [fromSymbolIndex, fromQuery]) {
    const {items} = await queryFunctionsFast(source, '', {sort:'size'});
    assert.deepEqual(items.map(row=>[row.addr,row.size]), expected);
    assert.equal(items.find(row=>row.addr===first).estimatedSize, undefined, 'do not turn a rejected extent into a fabricated size');
  }
  assert.equal((await queryFunctions(fromQuery, 'cross'))[0].size, null, 'filtered canonical path validates size too');
  const lookup = functionSizeLookup(fromSymbolIndex);
  assert.deepEqual(lookup(first), {size:null});
  assert.deepEqual(lookup(second), {size:0x10n});
  assert.deepEqual(lookup(orphan), {size:null});
}

// #10247: a rejected declaration and an absent declaration both produce
// a null effective end in SymbolIndex. Only the latter admits a gap estimate.
{
  const funcs = [0x1010n, 0x1020n, 0x1028n];
  const regions = [{vmAddr:0x1010n, size:0x20n, exec:true}];
  const symbols = new SymbolIndex({ funcs, regions, funcEnds:BigUint64Array.of(0x1110n, 0n, 0x1030n) });
  const source = {symbols, store:{get:key => key === 'regions' ? regions : null}};
  assert.equal(symbols.functionAt(funcs[0]).end, null);
  const {items} = await queryFunctionsFast(source, '', {sort:'size'});
  assert.equal(items.at(-1).addr, funcs[0]);
  assert.equal(items.at(-1).estimatedSize, undefined);
  assert.equal(items.find(row => row.addr === funcs[1]).estimatedSize, 8n);
  const lookup = functionSizeLookup(source);
  assert.deepEqual(lookup(funcs[0]), {size:null});
  assert.deepEqual(lookup(funcs[1]), {size:null, estimatedSize:8n});
  assert.deepEqual(lookup(funcs[2]), {size:8n});
  const page = await queryFunctions({...source, analysisQueries:{
    async snapshot() { return {}; },
    async functions() { return {value:funcs.map(address => ({address})), completeness:'complete'}; },
  }}, '');
  assert.equal(page[0].estimatedSize, undefined);
  assert.equal(page[1].estimatedSize, 8n);
}

// REG-EXPLORER-SIZE: page tails and duplicate labels must agree with the
// full sort. The lookahead is evidence only, never another result row.
{
  const starts = [0x1000n, 0x1000n, 0x1008n, 0x1010n];
  let generation = 0;
  let stale = true;
  const canonical = {analysisQueries:{
    async snapshot() { return {generation:++generation}; },
    async functions(snapshot, filter, {offset,limit}) {
      assert.equal(snapshot.generation, generation);
      if (offset === 1 && stale) {
        stale = false;
        throw Object.assign(new Error('stale lookahead'), {code:'analysis-snapshot-stale'});
      }
      const value = starts.slice(offset, offset + limit).map(address => ({address}));
      const end = offset + value.length;
      return { value, completeness:'complete', page:{offset,limit,returned:value.length,
        total:starts.length,next:end < starts.length ? end : null} };
    },
  }};
  const first = await queryFunctions(canonical, '', {limit:1});
  assert.equal(generation, 2, 'stale lookahead retries the whole snapshot');
  assert.deepEqual(first.queryPage, {offset:0,limit:1,returned:1,total:4,next:1});
  assert.equal(first.length, 1);
  assert.equal(first[0].estimatedSize, 8n);
  const full = await queryFunctionsFast(canonical, '', {sort:'size'});
  assert.deepEqual(full.items.map(r=>r.estimatedSize), [8n,8n,8n,undefined]);
  for (const offset of [0,1,2,3]) {
    const page = await queryFunctionsFast(canonical, '', {offset,limit:1});
    assert.equal(page.total, starts.length);
    assert.deepEqual(page.items, full.items.slice(offset,offset+1));
  }
}

// REG-EXPLORER-IMPORTS: the hybrid Mach-O view owns the paths and the
// selected platform slice owns the imports, including addressless names.
{
  const { externalItems, classItems } = await import('../../js/ui/product-base.js');
  const paths = ['/System/A', '/System/B'];
  const slice = {info:{dylibs:paths},offset:0n};
  const file = {slices:[slice]};
  const imports = [
    {name:'_ambiguous', library:paths[0], sites:[{address:0x10n}]},
    {name:'_ambiguous', library:paths[1], sites:[{address:0x20n}]},
    {name:'_unique',library:paths[0],sites:[]},
    {name:'_addressless', library:paths[1]},
  ];
  const platformInfo = {normalizedDyldTruth:true,platform:{selectedSliceIndex:0},productDescriptor:{imports}};
  const view = {backend:{platformInfo},store:{get:k=>k==='fileInfo'?file:0},currentSlice:()=>slice,
    symbols:{imports:[{name:'_unique',addr:0x40n},{name:'_local',addr:0x50n}]}};
  assert.deepEqual(externalItems(view, 'ambiguous').map(i=>[i.library,i.addr]), [[paths[0],0x10n],[paths[1],0x20n]]);
  assert.deepEqual(externalItems(view, 'unique').map(i=>[i.library,i.addr]), [[paths[0],0x40n]]);
  assert.equal(externalItems(view, 'addressless')[0].addr,null);
  assert.equal(externalItems(view, 'local')[0].library,null);
  platformInfo.platform.selectedSliceIndex = 1;
  assert.equal(externalItems(view, 'ambiguous').length,0,'a different slice must not supply imports');
  delete platformInfo.platform.selectedSliceIndex;
  file.slices.push({info:{}});
  assert.equal(externalItems(view, 'ambiguous').length,0,'fat files require a known source slice');
  const classes = new Map([['RootVC',{methods:Array(13),classMethods:Array(2)}],['Other',{methods:Array(1)}]]);
  assert.deepEqual(classItems({fields:{classes}},'').map(c=>c.methods),[15,1]);
}

// #10273: __data can inherit the enclosing segment's execute flag.
{
  const regions = [{ vmAddr:0n, size:1024n, exec:true }, { section:'__data', vmAddr:512n, size:200n, exec:true }];
  const source = { store:{ get:k => k === 'regions' ? regions : null },
    symbols:{funcs:[8n, 512n], funcEnds:[12n, 712n]} };
  for (const sort of ['size','size-asc','priority']) {
    const ranked = await queryFunctionsFast(source,'',{sort});
    assert.deepEqual(ranked.items.map(x => x.addr),[8n]);
    assert.equal(ranked.excludedCount,0,'data is not a hidden library');
  }
  assert.equal((await queryFunctionsFast(source,'')).items.length,2);
}

// REG-EXPLORER-STRING-CACHE: a shortened collection used to retain all
// discarded rows. A warm scan also queued a promise per row.
{
  const { stringQueryIndexStats } = await import('../../js/ui/explorer-index.js');
  const { createHook } = await import('node:async_hooks');
  const rows = Array.from({ length: 5000 }, (_, i) => ({ text: 'Label-' + i }));
  await queryStrings(rows, 'missing');
  const before = stringQueryIndexStats(rows);
  let promises = 0;
  const hook = createHook({ init(_id, type) { if (type === 'PROMISE') promises++; } });
  hook.enable();
  try {
    const page = await queryStrings(rows, 'label-4999');
    assert.equal(page[0], rows[4999]);
  } finally { hook.disable(); }
  assert.ok(promises < 50, `warm scan created ${promises} promises for 5000 rows`);

  const controller = new AbortController();
  const pending = queryStrings(rows, 'missing', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  Object.defineProperty(rows[4000], 'text', { get() {
    queueMicrotask(() => { rows.length = 1; });
    return 'Label-4000';
  } });
  const concurrent = queryStrings(rows, 'label', { limit: rows.length });
  assert.deepEqual(Array.from(await concurrent), [rows[0]]);
  assert.equal(stringQueryIndexStats(rows).normalizedRows, 1);
  const single = [{ text: rows[0].text }];
  await queryStrings(single, 'label');
  assert.deepEqual(stringQueryIndexStats(rows), stringQueryIndexStats(single));
  assert.ok(stringQueryIndexStats(rows).estimatedHeapBytes < before.estimatedHeapBytes);
  rows[0] = { text: 'Label-0' };
  rows.push({ text: 'new caption' });
  assert.equal((await queryStrings(rows, 'label'))[0], rows[0]);
  assert.equal((await queryStrings(rows, 'CAPTION'))[0], rows[1]);
  assert.equal((await queryStrings(rows, 'label-1')).length, 0);
  delete rows[0];
  assert.equal((await queryStrings(rows, 'label-0')).length, 0);
  rows.pop();
  await queryStrings(rows, '');
  assert.equal(stringQueryIndexStats(rows).estimatedHeapBytes, 64);
}

// REG-EXPLORER-STRING-CACHE: continueStrings can append to a warm array
// and update completeness across chained microtasks. Publish a consistent page.
{
  const rows = Object.assign([{ text: 'old-0' }, { text: 'old-1' }], { complete: false });
  await queryStrings(rows, '針');
  const pending = queryStrings(rows, '針');
  queueMicrotask(() => queueMicrotask(() => {
    rows.push({ text: '新しい針' });
    rows.complete = true;
  }));
  const page = await pending;
  assert.deepEqual(Array.from(page), [rows[2]]);
  assert.equal(page.complete, true);
  assert.equal(page.queryPage.total, 1);

  const controller = new AbortController();
  const cancelled = queryStrings(rows, 'old-1', { signal: controller.signal, limit: 1 });
  queueMicrotask(() => queueMicrotask(() => controller.abort()));
  await assert.rejects(cancelled, { name: 'AbortError' });

  // Lazy labels can queue work while the final batch itself is being read.
  const duringRead = fn => Object.defineProperty(rows[0], 'text', {
    configurable: true,
    get() {
      queueMicrotask(() => queueMicrotask(fn));
      return 'old-0';
    },
  });
  duringRead(() => rows.push({ text: 'late' }));
  assert.deepEqual(Array.from(await queryStrings(rows, 'late')), [rows[3]]);
  const lateAbort = new AbortController();
  duringRead(() => lateAbort.abort());
  await assert.rejects(queryStrings(rows, 'missing', { signal: lateAbort.signal }), { name: 'AbortError' });
}

// PR #10291: edits queued during a warm scan must affect membership, page
// boundaries and the returned row identities, even with no length change.
{
  const rows = [{ text: 'hit' }, { text: 'miss' }, { text: 'hit' }, { text: 'hit' }];
  await queryStrings(rows, 'warm');
  const first = queryStrings(rows, 'hit', { limit: 1 });
  queueMicrotask(() => {
    rows[0].text = 'gone';
    rows[1] = { text: 'hit' };
  });
  const page = await first;
  assert.equal(page[0], rows[1]);
  assert.equal(page.queryPage.next, 1);
  const rest = queryStrings(rows, 'hit', { offset: 1 });
  queueMicrotask(() => {
    rows[0].text = 'hit';
    rows[2] = { text: 'hit' };
    rows[3].text = 'gone';
  });
  const result = await rest;
  assert.deepEqual(Array.from(result), rows.slice(1, 3));
  assert.equal(result[1], rows[2]);
  assert.equal(result.queryPage.total, 3);

  const replaced = queryStrings(rows, 'hit', { limit: 1 });
  queueMicrotask(() => { rows[0] = { text: 'hit', address: 7n }; });
  assert.equal((await replaced)[0], rows[0]);

  const pending = queryStrings(rows, 'hit');
  await Promise.resolve();
  delete rows[0];
  rows[1].text = 'gone';
  // A second scan can see the new text and update the shared cache first.
  const other = queryStrings(rows, 'gone');
  assert.deepEqual(Array.from(await pending), [rows[2]]);
  assert.deepEqual(Array.from(await other), [rows[1], rows[3]]);
}

// PR #10291: validation must not trigger another append by rereading
// a lazy label. Exercise both own and inherited text getters.
for (const inherited of [false, true]) {
  const rows = [{ text: 'hit' }, { text: 'hit' }];
  await queryStrings(rows, 'warm');
  let reads = 0;
  const owner = inherited ? {} : rows[0];
  if (inherited) rows[0] = Object.create(owner);
  Object.defineProperty(owner, 'text', { get() {
    reads++;
    queueMicrotask(() => {
      rows[1].text = 'gone';
      rows.push({ text: 'hit' });
    });
    return 'hit';
  } });
  const result = await queryStrings(rows, 'hit');
  assert.equal(reads, 1);
  assert.equal(result.queryPage.total, 2);
  assert.deepEqual(Array.from(result), [rows[0], rows[2]]);
}

// PR #10291: after a trim the surviving lazy label must be read afresh.
{
  let label = 'hit';
  const rows = [{ get text() { return label; } }, { text: 'tail' }];
  await queryStrings(rows, 'warm');
  const pending = queryStrings(rows, 'hit');
  queueMicrotask(() => { label = 'gone'; rows.pop(); });
  assert.equal((await pending).length, 0);
}

// REG-FUNCTION-SEARCH-WORKER: opening the 174,698-row Functions view
// used to leave every new word to a full scan on the UI thread. A blocked
// module worker must still leave the two matching addresses in order.
{
  const previous = globalThis.Worker;
  const starts = Array.from({length:32768}, (_, i) => BigInt(i + 1));
  const names = starts.map((_, i) => i === 1 || i === 32767 ? 'setPosterImage' : 'other');
  let launches = 0;
  globalThis.Worker = class {
    constructor() { launches++; throw new Error('worker blocked'); }
  };
  try {
    const view = {symbols:{ funcs:starts, addrs:starts, names, gen:1 }};
    await queryFunctionsFast(view, '');
    const result = await queryFunctionsFast(view, 'setPosterImage');
    assert.deepEqual(result.items.map(row => row.addr), [2n, 32768n]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(launches, 1, 'prepare one optional worker for the large index');
  } finally {
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  }
}

// Run the production module in a separate realm, including buffer transfer.
{
  const { Worker } = await import('node:worker_threads');
  const { Store } = await import('../../js/state.js');
  const previous = globalThis.Worker;
  const store = new Store();
  const funcs = BigUint64Array.from({length:32768}, (_, i) => BigInt(i + 1));
  const names = Array.from(funcs, addr => addr === 3n || addr === 32768n ? 'setPosterImage' : 'other');
  const symbols = new SymbolIndex({funcs, addrs:funcs, names});
  const view = {store, symbols};
  const finished = Promise.withResolvers();
  const batches = [];
  let launches = 0;
  const bridge = `
    import { parentPort, workerData } from 'node:worker_threads';
    globalThis.self = globalThis;
    self.postMessage = (data, transfer) => {
      parentPort.postMessage(data, transfer);
      if (!data.part.ends.buffer.detached) throw Error('offset buffer was copied');
    };
    await import(workerData);
    parentPort.on('message', data => self.onmessage({ data }));
  `;
  globalThis.Worker = class {
    constructor(url, options) {
      launches++;
      assert.equal(options.type, 'module');
      this.thread = new Worker(new URL('data:text/javascript,' + encodeURIComponent(bridge)), {workerData:url.href});
      this.thread.on('message', data => this.onmessage?.({data}));
      this.thread.on('error', error => { this.onerror?.({error}); finished.reject(error); });
    }
    postMessage(data) {
      batches.push(data.names.length);
      this.thread.postMessage(data);
    }
    terminate() { this.thread.terminate().then(finished.resolve, finished.reject); }
  };
  const includes = String.prototype.includes;
  try {
    await queryFunctionsFast(view, '');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(launches, 1);
    await finished.promise;
    assert.equal(store.listeners.size, 0, 'the completed build releases its subscription');
    assert.deepEqual(batches, [8192,8192,8192,8192]);
    let visits = 0;
    String.prototype.includes = function(word, ...args) {
      if (this === 'other' && (word === 'poster' || word === 'absent')) visits++;
      return includes.call(this, word, ...args);
    };
    const matches = async word => (await queryFunctionsFast(view, word)).items.map(row => row.addr);
    assert.deepEqual(await matches('Poster'), [3n, 32768n]);
    assert.deepEqual(await matches('absent'), []);
    assert.equal(visits, 0, 'the completed candidate index avoids scanning unrelated rows');
    symbols.rename(3n, 'removed');
    symbols.rename(9n, 'setPosterImage');
    assert.deepEqual(await matches('Poster'), [9n, 32768n], 'recheck old hits and merge edited rows');
    assert.deepEqual(await matches('removed'), [3n], 'a formerly absent word can be found');
    assert.equal(launches, 1, 'two renames reuse one completed build');
    // REG-INFERRED-CANDIDATE-POSITION: the worker narrowed 32,768 rows
    // to three. The inferred name still belongs to the original slot.
    const cards = new Map([[19000n, { nameEn:'getCoinField', confidence:'high' }]]);
    view.v6Workbench = {getSemanticNames:() => cards, getSemanticName:addr => cards.get(addr)};
    assert.deepEqual(await matches('coinfield'), [19000n]);
    cards.set(19000n, { nameEn:'getPoster', confidence:'high' });
    const updated = new Map(cards);
    view.v6Workbench = {getSemanticNames:() => updated, getSemanticName:addr => updated.get(addr)};
    assert.deepEqual(await matches('coinfield'), [], 'old suggestions do not survive a new analysis');
    assert.deepEqual(await matches('poster'), [9n, 32768n, 19000n], 'real hits rank before suggestions');
  } finally {
    String.prototype.includes = includes;
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  }
}

// A partial or obsolete worker reply can never establish a miss.
{
  const { Store } = await import('../../js/state.js');
  const { prepareFunctionSearch, functionSearchCandidates, clearFunctionSearch } = await import('../../js/ui/function-search-client.js');
  const { buildFunctionSubstrings, MAX_SUBSTRING_ROWS } = await import('../../js/ui/function-substrings.js');
  const previous = globalThis.Worker;
  const store = new Store();
  const view = {store, symbols:{gen:1}};
  const entries = new Array(32768).fill({nameLower:'other'});
  entries[32767] = {nameLower:'_z', demangledLower:'poster'};
  const index = {entries, gen:1};
  const workers = [];
  globalThis.Worker = class {
    constructor() { workers.push(this); this.sent = []; }
    postMessage(message) { this.sent.push(message); }
    terminate() { this.closed = true; }
  };
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const lookup = signal => functionSearchCandidates(index, 'poster', signal);
  const reply = message => ({ data:{start:message.start, part:buildFunctionSubstrings(message.names, message.demangled)} });
  try {
    prepareFunctionSearch(view, {entries:new Array(MAX_SUBSTRING_ROWS + 1)});
    await turn();
    assert.equal(workers.length, 0);
    const controller = new AbortController();
    prepareFunctionSearch(view, index, controller.signal);
    await turn();
    const first = workers.at(-1);
    assert.equal(lookup(), null);
    assert.equal(first.sent.length, 1, 'the next batch waits for an acknowledgement');
    first.onmessage(reply(first.sent[0]));
    assert.equal(first.sent.length, 2);
    assert.equal(lookup(), null);
    controller.abort();
    assert.ok(first.closed);
    assert.equal(store.listeners.size, 0);
    prepareFunctionSearch(view, index);
    await turn();
    const old = workers.at(-1);
    const late = old.onmessage;
    store.set({file:{}});
    assert.ok(old.closed);
    assert.equal(store.listeners.size, 0);
    prepareFunctionSearch(view, index);
    await turn();
    late(reply(old.sent[0]));
    const next = workers.at(-1);
    const corrupt = reply(next.sent[0]);
    corrupt.data.part.ends[1] = 3;
    next.onmessage(corrupt);
    assert.ok(next.closed);
    assert.equal(lookup(), null);
    prepareFunctionSearch(view, index);
    await turn();
    const last = workers.at(-1);
    for (let i = 0; i < 4; i++) last.onmessage(reply(last.sent[i]));
    assert.ok(last.closed);
    assert.deepEqual(lookup(), Uint32Array.of(32767));
    assert.throws(() => lookup(controller.signal), {name:'AbortError'});
    assert.deepEqual(lookup(), Uint32Array.of(32767), 'one abort does not poison another reader');
    view.symbols.gen++;
    assert.equal(lookup(), null, 'the caller has not refreshed the changed generation');
    prepareFunctionSearch(view, index);
    await turn();
    const broken = workers.at(-1);
    broken.onmessageerror();
    assert.ok(broken.closed);
    assert.equal(store.listeners.size, 0);
    assert.equal(lookup(), null);
  } finally {
    clearFunctionSearch(view);
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  }
}
