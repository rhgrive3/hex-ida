import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  libraryIndexFor, libraryInfoAt, isFoldable, classifyClassName, recognitionVendorContext,
} from '../js/analysis/library-code.js';
import { queryFunctionsFast } from '../js/ui/explorer-index.js';
import { vendorOf } from '../js/vendors.js';

function fakeApp({ names = {}, owners = {}, classes = [], renames = {} } = {}) {
  const funcs = Object.keys({ ...names, ...owners }).map((k) => BigInt(k)).sort((a, b) => (a < b ? -1 : 1));
  const renameMap = new Map(Object.entries(renames).map(([k, v]) => [BigInt(k).toString(), v]));
  const sortedNames = funcs.filter((a) => names[`0x${a.toString(16)}`] != null);
  const symbols = {
    gen: 1,
    funcs,
    renames: renameMap,
    addrs: sortedNames,
    names: sortedNames.map((a) => names[`0x${a.toString(16)}`]),
    nameAt(addr) { return renameMap.get(addr.toString()) || names[`0x${addr.toString(16)}`] || null; },
  };
  const ownerMap = new Map(Object.entries(owners).map(([k, v]) => [BigInt(k).toString(), v.map((className) => ({ className }))]));
  const fields = {
    classes: new Map(classes.map((n) => [n, { name: n }])),
    ownersOf(addr) { return (ownerMap.get(BigInt(addr).toString()) || []).slice(); },
  };
  return { symbols, fields };
}

test('SDK Objective-C methods, C++ std and C libraries are folded; app code is not', async () => {
  const app = fakeApp({
    names: {
      '0x1000': '-[GADBannerView loadRequest:]',
      '0x1010': '-[PlayerWallet addCoins:]',
      '0x1020': 'std::__1::basic_string<char>::append(char const*)',
      '0x1030': 'sqlite3_open',
      '0x1040': 'sub_1040',
      '0x1050': '-[CDSoundEngine masterGain]',
    },
    owners: { '0x1000': ['GADBannerView'], '0x1010': ['PlayerWallet'], '0x1050': ['CDSoundEngine'] },
    classes: ['GADBannerView', 'GADRequest', 'GADAdLoader', 'PlayerWallet', 'CDSoundEngine'],
  });
  assert.equal(libraryInfoAt(app, 0x1000n)?.vendor, 'Google Mobile Ads');
  assert.equal(libraryInfoAt(app, 0x1010n), null);
  assert.equal(libraryInfoAt(app, 0x1020n)?.kind, 'stdlib');
  assert.equal(libraryInfoAt(app, 0x1030n)?.vendor, 'SQLite');
  assert.equal(libraryInfoAt(app, 0x1040n), null, 'unnamed functions are never guessed');
  assert.equal(libraryInfoAt(app, 0x1050n)?.vendor, 'CocosDenshion');

  const index = await libraryIndexFor(app);
  assert.deepEqual([...index.folded].sort(), ['4096', '4128', '4144', '4176']);
  assert.equal(index.foldedCount, 4);
  assert.equal(await libraryIndexFor(app), index, 'cached per symbols generation');
});

test('user-renamed functions and IMPs shared with app classes stay visible', () => {
  const app = fakeApp({
    names: { '0x2000': '-[GADBannerView foo]', '0x2010': '-[GADBannerView bar]' },
    owners: { '0x2000': ['GADBannerView'], '0x2010': ['GADBannerView', 'PlayerWallet'] },
    renames: { '0x2000': 'myRenamed' },
  });
  assert.equal(libraryInfoAt(app, 0x2000n), null);
  assert.equal(libraryInfoAt(app, 0x2010n), null);
});

test('low-confidence cluster prefixes are labelled but not folded', () => {
  const classes = Array.from({ length: 12 }, (_, i) => `ZQX${'Abcdefghijkl'[i]}Thing`);
  const app = fakeApp({ names: { '0x3000': `-[${classes[0]} run]` }, owners: { '0x3000': [classes[0]] }, classes });
  const info = libraryInfoAt(app, 0x3000n);
  assert.equal(info?.confidence, 'low');
  assert.equal(isFoldable(info), false);
  assert.equal(classifyClassName(app, 'PlayerWallet'), null);
});

test('recognition context reports a vendor only for folded code', () => {
  const app = fakeApp({ names: { '0x4000': '-[GADBannerView x]', '0x4010': '-[Hero hp]' }, owners: { '0x4000': ['GADBannerView'], '0x4010': ['Hero'] }, classes: ['GADBannerView', 'GADRequest', 'GADAdLoader', 'Hero'] });
  assert.equal(recognitionVendorContext(app, 0x4000n).vendor.classification, 'SDK');
  assert.deepEqual(recognitionVendorContext(app, 0x4010n), { notKnownVendor: true });
});

test('explorer fast query honours excludeSet', async () => {
  const app = fakeApp({ names: { '0x5000': 'a_fn', '0x5010': 'b_fn', '0x5020': 'c_fn' } });
  const all = await queryFunctionsFast(app, 'fn', { limit: 10 });
  const some = await queryFunctionsFast(app, 'fn', { limit: 10, excludeSet: new Set(['20496']) });
  assert.equal(all.total, 3);
  assert.equal(some.total, 2);
  assert.ok(!some.items.some((x) => x.addr === 0x5010n));
});

test('Meta FB-prefixed ad classes are not labelled Google Mobile Ads', () => {
  assert.equal(vendorOf('FBInterstitialAd')?.vendor, 'Meta Audience Network');
  assert.equal(vendorOf('FBAdView')?.vendor, 'Meta Audience Network');
  assert.equal(vendorOf('GADInterstitialAd')?.vendor, 'Google Mobile Ads');
});

test('renderExplorer hides and disables libraryChip when filterMode is saved or edited', () => {
  const productBase = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  // REG-INDEX-FOOT (tests/ui/index-table.browser.mjs): the toggle is no longer a
  // chip that is hidden and disabled beside the filters. It is made with the
  // foot of the list of all functions, and the two other lists return before
  // that line, so it cannot stand in them.
  const saved = productBase.indexOf("if (filterMode === 'saved') {");
  const edited = productBase.indexOf("if (filterMode === 'edited') {", saved);
  const chip = productBase.indexOf('ui-library-filter-chip');
  assert.ok(saved > 0 && edited > saved && chip > edited);
  assert.match(productBase.slice(saved, edited), /return;\s*\}\s*$/);
  assert.match(productBase.slice(edited, chip), /\n        return;\n      \}/);
  assert.equal(productBase.split('ui-library-filter-chip').length, 2, 'made in one place only');
});

test('same-file symbol checkpoint reopen reconstructs real IMP owner data before folding', async () => {
  const { SymbolIndex } = await import('../js/symbols.js');
  const { FieldIndex, EMPTY_FIELDS } = await import('../js/fields.js');
  const { captureAppAnalysisState, applyAppAnalysisState } = await import('../js/cache/analysis-resume.js');
  const regions = [{section:'__text', exec:true, vmAddr:0x1000n, size:0x100n},
    {section:'__objc_classlist', vmAddr:0x9000n, size:8n}];
  const names = ['sub_1000','sub_1010','sub_1020'];
  const addresses = [0x1000n,0x1010n,0x1020n];
  const symbols = new SymbolIndex({addrs:BigUint64Array.from(addresses), funcs:BigUint64Array.from(addresses),
    kinds:new Uint8Array(3), flags:new Uint8Array(3), names, regions, functionStartsComplete:true});
  const model = {classes:[{name:'GADBannerView',methods:addresses.map(addr=>({addr,sel:'draw'}))},
    {name:'PlayerWallet',methods:[{addr:0x1020n,sel:'run'}]}]};
  const fields = new FieldIndex(model);
  const notes = { nameEntries:() => [{addr:0x1010n,name:'myNote'}] };
  symbols.renameMany(notes.nameEntries());
  const store = {get:k => k === 'regions' ? regions : null};
  const original = {symbols,fields,notes,store};
  assert.deepEqual([...(await libraryIndexFor(original)).folded], ['4096']);
  const saved = structuredClone(captureAppAnalysisState(original,['symbols']));
  let reads = 0;
  const reopened = {fields:EMPTY_FIELDS,notes,store,async ensureObjcIndex() { reads++; this.fields=new FieldIndex(model); }};
  assert.equal(applyAppAnalysisState(reopened,saved),true);
  const result = await libraryIndexFor(reopened);
  assert.deepEqual([...result.folded],['4096'], 'stripped SDK owner folds; manual and shared-with-app stay visible');
  assert.equal(result.total,3);
  assert.equal(await libraryIndexFor(reopened),result);
  assert.equal(reads,1);
  reopened.fields=new FieldIndex({classes:[{name:'PlayerWallet',methods:[{addr:0x1000n,sel:'run'}]}]});
  assert.equal((await libraryIndexFor(reopened)).foldedCount,0,'real changes still refine the total');
});

test('replacing xref-derived class evidence invalidates folding even with same RTTI and symbol count', async () => {
  const app = fakeApp({names:{'0x1000':'sub_1000'}});
  let model = {owner:'PlayerWallet'};
  app.v6Workbench = {getWasmAnalysis:()=>model, getCxxRtti:()=>null,
    getFunctionEnrichment:()=>({cxxClass:{primaryOwner:model.owner}})};
  assert.equal((await libraryIndexFor(app)).foldedCount,0);
  model = {owner:'GADBannerView'};
  assert.equal((await libraryIndexFor(app)).foldedCount,1);
  model = {owner:'PlayerWallet'};
  assert.equal((await libraryIndexFor(app)).foldedCount,0);
});

test('temporary owner-loading failures label counts incomplete without retries on every query; cancelled/superseded waits never publish', async () => {
  const { EMPTY_FIELDS, FieldIndex } = await import('../js/fields.js');
  const setup = () => {
    const a = fakeApp({names:{'0x1000':'sub_1000'}});
    a.symbols.restoredWithoutObjcOwners=true; a.fields=EMPTY_FIELDS;
    a.store={get:k => k === 'regions' ? [{section:'__objc_classlist', size:8n}] : null};
    return a;
  };
  const app = setup(); let tries=0;
  app.ensureObjcIndex = async () => { tries++; throw Error('fixture offline'); };
  assert.equal((await libraryIndexFor(app)).ownerMetadataIncomplete,true);
  assert.equal((await libraryIndexFor(app)).ownerMetadataIncomplete,true);
  assert.equal(tries,1);
  app.fields = new FieldIndex({classes:[{name:'GADBannerView', methods:[{addr:0x1000n,sel:'draw'}]}]});
  const result=await libraryIndexFor(app); assert.equal(result.ownerMetadataIncomplete,false); assert.equal(result.foldedCount,1);
  for(const mode of ['abort','switch']) {
    const other=setup(); const ctrl=new AbortController();
    other.ensureObjcIndex=async()=>{ if(mode === 'abort') ctrl.abort(); else other.symbols={...other.symbols}; };
    await assert.rejects(libraryIndexFor(other,{signal:ctrl.signal}),{name:'AbortError'});
  }
});

test('owner producer adds an IMP to the same SymbolIndex before classification and cache publication', async () => {
  const {SymbolIndex}=await import('../js/symbols.js');
  const {FieldIndex,EMPTY_FIELDS}=await import('../js/fields.js');
  const app={symbols:new SymbolIndex({funcs:new BigUint64Array([4096n]),functionStartsComplete:true}),
    fields:EMPTY_FIELDS,store:{get:k=>k==='regions'?[{section:'__objc_classlist',size:8n}]:null}};
  app.symbols.restoredWithoutObjcOwners=true;
  app.ensureObjcIndex=async()=>{
    await Promise.resolve();
    app.fields=new FieldIndex({classes:[{name:'GADBannerView',methods:[{sel:'draw',addr:4112n}]}]});
    app.symbols.addFunctions([4112n],{source:'objc-runtime',confirmed:true,confidence:1});
  };
  const index = await libraryIndexFor(app);
  assert.equal(app.symbols.funcs.length,2);assert.equal(index.total,2);
  assert.deepEqual([...index.folded],['4112']);assert.equal(await libraryIndexFor(app),index);
});
test('a mid-scan symbol replacement cancels instead of returning a different file or slice',async()=>{
  const keys=Array.from({length:4200},(_,i)=>BigInt(i*4));
  const app={symbols:{funcs:keys,gen:1,nameAt:()=>null}};
  setTimeout(()=>{app.symbols={funcs:[24n],gen:1,nameAt:()=>null};},0);
  await assert.rejects(libraryIndexFor(app),{name:'AbortError'});
});

test('REG-EXPLORER-COUNT-STABILITY: concurrent libraryIndexFor deduplicates, isolates caller aborts, and invalidates on rename', async () => {
  const names = {};
  const owners = {};
  for (let i = 0; i < 4200; i++) {
    const addr = `0x${(0x10000 + i * 4).toString(16)}`;
    names[addr] = i % 2 === 0 ? '-[GADBannerView loadRequest:]' : `app_fn_${i}`;
    if (i % 2 === 0) owners[addr] = ['GADBannerView'];
  }
  const app = fakeApp({
    names,
    owners,
    classes: ['GADBannerView', 'GADRequest', 'GADAdLoader'],
  });
  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const pA = libraryIndexFor(app, { signal: ctrlA.signal });
  const pB = libraryIndexFor(app, { signal: ctrlB.signal });
  ctrlA.abort('explorer-closed');
  await assert.rejects(pA, (err) => err?.name === 'AbortError');
  const idxB = await pB;
  assert.equal(idxB.foldedCount, 2100);
  // Second open gets identical cached index without count drift.
  const idxC = await libraryIndexFor(app);
  assert.strictEqual(idxC, idxB);
  assert.equal(idxC.foldedCount, 2100);
  // User rename invalidates cache even without bumping symbols.gen.
  app.symbols.renames.set(String(0x10000), 'myCustomBanner');
  const idxAfterRename = await libraryIndexFor(app);
  assert.equal(idxAfterRename.foldedCount, 2099);
});

test('REG-EXPLORER-COUNT-STABILITY: explorerHideLibrary persists through App.setUiResume and delta-session round-trip', async () => {
  const { App } = await import('../js/app.js');
  const { serializeDeltaJson, parseDeltaJson } = await import('../js/cache/delta-session.js');
  const fake = Object.create(App.prototype);
  fake.uiResume = { explorerFilter: 'all', explorerSort: 'address', explorerHideLibrary: true, lastFunctionTab: null };
  fake._applyingDelta = false;
  let deltaSaveCalls = 0;
  fake.scheduleDeltaSave = () => { deltaSaveCalls += 1; };

  assert.equal(fake.setUiResume({ explorerHideLibrary: false }), true);
  assert.equal(fake.uiResume.explorerHideLibrary, false);
  assert.equal(deltaSaveCalls, 1);
  // Calling again with same value is a no-op.
  assert.equal(fake.setUiResume({ explorerHideLibrary: false }), false);
  assert.equal(deltaSaveCalls, 1);

  const fp = { sha256: 'a'.repeat(64), name: 'app.bin', size: 1024, sliceIndex: 0 };
  const serialized = serializeDeltaJson({
    fingerprint: fp,
    delta: {},
    resume: { explorerFilter: 'all', explorerSort: 'address', explorerHideLibrary: false, lastFunctionTab: null },
  });
  const parsed = parseDeltaJson(serialized);
  assert.equal(parsed?.ok, true);
  assert.equal(parsed?.record?.resume?.explorerHideLibrary, false);

  const serializedDefault = serializeDeltaJson({
    fingerprint: fp,
    delta: {},
    resume: { explorerFilter: 'all', explorerSort: 'address', lastFunctionTab: null },
  });
  const parsedDefault = parseDeltaJson(serializedDefault);
  assert.equal(parsedDefault?.ok, true);
  assert.equal(parsedDefault?.record?.resume?.explorerHideLibrary, true);

  // Restoring a delta record must notify existing sidebar/Explorer listeners without scheduling a redundant save.
  let emitted = null;
  fake._emitUiResumeChanged = () => { emitted = { ...fake.uiResume }; };
  fake.notes = null;
  fake.bookmarks = null;
  fake.patches = null;
  fake.store = { get: () => null, set: () => {} };
  fake.backend = { gen: 1 };
  fake.navigation = null;
  fake.v6 = null;
  fake.updateChrome = () => {};
  const saveCallsBeforeApply = deltaSaveCalls;
  fake._applyDeltaRecord(parsed.record, { restoreNavigation: false });
  assert.equal(fake.uiResume.explorerHideLibrary, false);
  assert.equal(emitted?.explorerHideLibrary, false);
  assert.equal(deltaSaveCalls, saveCallsBeforeApply);
});


test('same-length replacement of the function list does not reuse the earlier count', async () => {
  const app = fakeApp({ names: {'0x1000':'sqlite3_open', '0x1010':'player_fn'} });
  app.symbols.funcs = [0x1000n];
  assert.equal((await libraryIndexFor(app)).foldedCount, 1);
  app.symbols.funcs = [0x1010n];
  const fresh = await libraryIndexFor(app);
  assert.equal(fresh.total, 1);
  assert.equal(fresh.foldedCount, 0);
  assert.equal(await libraryIndexFor(app), fresh);
});

test('abort only detaches that caller and a short scan can restore a previous key', async () => {
  const app = fakeApp({ names: {'0x1000':'sqlite3_open', '0x1010':'player_fn'} });
  let calls = 0;
  const original = app.symbols.nameAt;
  app.symbols.nameAt = (addr) => { calls++; return original(addr); };
  const oldFuncs = [0x1000n];
  app.symbols.funcs = oldFuncs;
  const abort = new AbortController();
  const stopped = libraryIndexFor(app, {signal:abort.signal});
  const same = libraryIndexFor(app);
  abort.abort();
  await assert.rejects(stopped, {name:'AbortError'});
  assert.equal((await same).foldedCount, 1);
  assert.equal(calls, 1, 'only one producer ran');
  app.symbols.funcs = [0x1010n];
  assert.equal((await libraryIndexFor(app)).foldedCount, 0);
  app.symbols.funcs = oldFuncs;
  assert.equal((await libraryIndexFor(app)).foldedCount, 1);
  assert.equal(calls, 3);
});

test('REG-ENRICHMENT-RMW-SCAN: classifying a whole file never scans the read-modify-write hits per function', async () => {
  const { V6Workbench } = await import('../js/ui/v6-workbench-bridge.js');
  const names = {};
  for (let i = 0; i < 400; i++) names[`0x${(0x10000 + i * 0x40).toString(16)}`] = `sub_${i}`;
  const app = fakeApp({ names });
  const bridge = new V6Workbench(app);
  let reads = 0;
  const hits = Array.from({ length: 1000 }, (_, i) => ({ get va() { reads++; return 0x10000 + i * 16 + (i % 3) * 4; } }));
  bridge.ingestWasmAnalysis({
    rmw: { hits, textVa: 0x10000 },
    // Known ends, as the real cross-reference pass reports them.
    xrefLinks: { byFunction: new Map(Object.keys(names).map((va) => [va, { start: va, end: Number(va) + 0x40 }])) },
    cxxRtti: { byFunction: new Map([['0x10040', { primaryOwner: 'GADBannerView' }]]) },
  });
  app.v6Workbench = bridge;
  reads = 0;
  const index = await libraryIndexFor(app);
  assert.equal(index.foldedCount, 1);
  assert.equal(reads, 0, 'the class of a function does not need its hits');
  // The detail panel still gets the exact number for one function at a time.
  const expected = (start, end) => Array.from({ length: 1000 }, (_, i) => 0x10000 + i * 16 + (i % 3) * 4)
    .filter((va) => va >= start && va < end).length;
  for (const start of [0x10000, 0x10040, 0x13e80, 0x20000]) {
    const { wasmHints } = bridge.getFunctionEnrichment(BigInt(start), { funcEnd: start + 0x40 });
    assert.equal(wasmHints.rmwHitCount, expected(start, start + 0x40));
  }
  assert.ok(reads <= 3000, `${reads} reads: the hits are sorted once, not per function`);
});

test('last consumer abort stops libraryIndexFor without processing remaining chunks', async () => {
  const TOTAL = 32768;
  const funcs = Array.from({ length: TOTAL }, (_, i) => BigInt(0x10000 + i * 4));
  let processed = 0;
  const app = fakeApp({ names: {} });
  app.symbols.funcs = funcs;
  const ctrl1 = new AbortController();
  const ctrl2 = new AbortController();
  app.symbols.nameAt = () => {
    processed += 1;
    if (processed === 100) ctrl1.abort();
    if (processed === 200) ctrl2.abort();
    return 'sub_1000';
  };
  const p1 = libraryIndexFor(app, { signal: ctrl1.signal });
  const p2 = libraryIndexFor(app, { signal: ctrl2.signal });
  await assert.rejects(p1, { name: 'AbortError' });
  await assert.rejects(p2, { name: 'AbortError' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(processed, 4096, 'producer must stop at the first yield boundary once no consumers remain');
});

test('aborting outer observer propagates to restarted child scan via childController', async () => {
  const TOTAL = 9000;
  const funcs = Array.from({ length: TOTAL }, (_, i) => BigInt(0x10000 + i * 4));
  let processed = 0;
  const app = fakeApp({ names: {} });
  app.symbols.funcs = funcs;
  const ctrl = new AbortController();
  app.symbols.nameAt = () => {
    processed += 1;
    if (processed === 100) app.symbols.gen += 1; // trigger isStale() -> restart() at 4096
    if (processed === 4200) ctrl.abort(); // abort during restarted child scan
    return 'sub_1000';
  };
  await assert.rejects(libraryIndexFor(app, { signal: ctrl.signal }), { name: 'AbortError' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(processed, 8192, 'restarted child scan must stop at its first yield boundary on outer abort');
});

test('REG-REPEAT-FUNCTION-QUERY: folded addresses are looked up only for matches, including exact 64-bit keys', async () => {
  const { libraryQueryFilter } = await import('../js/ui/product-base.js');
  const app = fakeApp({ names: {
    '0x20000000000000': '-[PlayerWallet hit]',
    '0x20000000000001': '-[GADBannerView hit]',
    '0x20000000000002': '-[GADBannerView miss]',
    '0x20000000000003': '-[PlayerWallet hitAgain]',
  } });
  const { folded } = await libraryIndexFor(app);
  const page = { offset: 1, limit: 1 };
  const expected = await queryFunctionsFast(app, 'hit', { ...page, excludeSet: folded });
  assert.equal(expected.excludedCount, 1);
  assert.equal(expected.total, 2);
  assert.deepEqual(expected.items.map(row => row.addr), [0x20000000000003n]);
  const seen = [];
  const lookup = {
    size: folded.size,
    [Symbol.iterator]() { throw Error('unexpected full library scan'); },
    has(key) { seen.push(key); return folded.has(key); },
  };
  const actual = await queryFunctionsFast(app, 'hit', { ...page, ...libraryQueryFilter('hit', lookup) });
  assert.deepEqual(actual, expected);
  assert.deepEqual(seen.sort(), ['9007199254740992', '9007199254740993', '9007199254740995']);
  assert.equal((await queryFunctionsFast(app, 'hit', libraryQueryFilter('hit', null))).total, 3);
  assert.deepEqual(await queryFunctionsFast(app, '', libraryQueryFilter('', folded)),
    await queryFunctionsFast(app, '', { excludeSet: folded }));
});

test('REG-REPEAT-FOLDED-KEYS: refresh filtered priority results without repeating decimal conversions', async () => {
  const { libraryQueryFilter } = await import('../js/ui/product-base.js');
  const funcs = [0x20000000000000n, 0x20000000000001n, 0x20000000000002n];
  const app = { symbols:{ funcs, addrs:funcs, names:funcs.map((_, i) => 'f' + i + '.cxx_destruct') } };
  const folded = new Set([funcs[1].toString()]);
  const find = savedSet => queryFunctionsFast(app, '.cxx_destruct', {
    ...libraryQueryFilter('.cxx_destruct', folded), sort:'priority', savedSet,
  });
  const first = await find([funcs[2]]);
  assert.deepEqual(first.items.map(row => row.addr), [funcs[2], funcs[0]]);
  folded.clear();
  folded.add(funcs[2].toString());
  const original = BigInt.prototype.toString;
  let conversions = 0;
  BigInt.prototype.toString = function(radix) {
    if (radix === undefined || radix === 10) conversions++;
    return original.call(this, radix);
  };
  try {
    const again = await find([funcs[0]]);
    assert.deepEqual(again.items.map(row => row.addr), [funcs[0], funcs[1]]);
    assert.equal(again.total, 2);
    assert.equal(again.excludedCount, 1);
    assert.equal(conversions, 0);
  } finally {
    BigInt.prototype.toString = original;
  }
});
