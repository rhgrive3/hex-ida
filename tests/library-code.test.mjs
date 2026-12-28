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
  assert.match(
    productBase,
    /const libraryFilterApplicable = filterMode === 'all';[\s\S]*?libraryChip\.hidden = !libraryFilterApplicable;[\s\S]*?libraryChip\.disabled = !libraryFilterApplicable;/
  );
  assert.match(productBase, /const setHideLibrary = \(next\) => \{\s*\n\s*if \(filterMode !== 'all'\) return;/);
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
