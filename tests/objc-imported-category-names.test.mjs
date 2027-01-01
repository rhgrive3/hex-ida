// REG-OBJC-IMPORTED-CATEGORY: bainary-test 0x1018c0eac is
// -[NSString(NJPurchaseAddition) JSONData]. The class of such a category is an
// import, so its pointer is a bind and not an address. The app never asked the
// loader for the name of that bind: 358 methods there had no name (395 in
// battlecats, 947 in YWP).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { FieldIndex, EMPTY_FIELDS } from '../js/fields.js';
import { buildObjcRuntimeIndex, buildObjcRuntimeModel, filterSharedImpNames } from '../js/objc.js';
import * as vendors from '../js/vendors.js';
import { libraryInfoAt } from '../js/analysis/library-code.js';

const CATLIST = 0x1000, CLASSLIST = 0x0800, IMP = 0x7000, BIND = 1n << 63n, SLICE = 3;
/** One category per row: { name, cls (raw class word), inst, meta } with selectors. */
function image(categories, localClass = null) {
  const mem = new Uint8Array(0x10000), view = new DataView(mem.buffer);
  let data = 0x2000, text = 0x9000, imp = IMP;
  const u64 = (at, v) => view.setBigUint64(at, BigInt(v), true);
  const str = value => { const at = text; mem.set(new TextEncoder().encode(value + '\0'), at); text += value.length + 1; return at; };
  const methods = selectors => {
    if (!selectors?.length) return 0;
    const at = data; data += 8 + 24 * selectors.length;
    view.setUint32(at, 24, true); view.setUint32(at + 4, selectors.length, true);
    selectors.forEach((s, i) => { u64(at + 8 + 24 * i, str(s)); u64(at + 16 + 24 * i, str('v@:' + '@'.repeat(s.split(':').length - 1))); u64(at + 24 + 24 * i, imp); imp += 0x10; });
    return at;
  };
  const storage = [];
  categories.forEach((c, i) => {
    const at = data; data += 64;
    u64(CATLIST + 8 * i, at); storage.push(BigInt(at + 8));
    u64(at, str(c.name)); u64(at + 8, c.cls);
    u64(at + 16, methods(c.inst)); u64(at + 24, methods(c.meta));
  });
  const regions = [
    { section: '__objc_catlist', vmAddr: BigInt(CATLIST), size: BigInt(8 * categories.length) },
    { section: '__text', vmAddr: BigInt(IMP - 0x100), size: 0x1000n, exec: true },
  ];
  if (localClass) {
    const ro = 0x0a00;
    u64(CLASSLIST, localClass.addr); u64(localClass.addr + 32, ro);
    view.setUint32(ro + 8, 32, true); u64(ro + 24, str(localClass.name));
    regions.push({ section: '__objc_classlist', vmAddr: BigInt(CLASSLIST), size: 8n });
  }
  return { mem, regions, storage };
}

// The real App.ensureObjc, on a backend that holds only this image.
const appSource = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const from = appSource.indexOf('  async ensureObjc(sliceIndex, options = {}) {');
const ensureObjc = appSource.slice(from, appSource.indexOf('\n  async ensureSwift(options = {}) {', from));
async function namesOf({ mem, regions }, resolvePointerImport, beginPointerImportPass) {
  class SymbolIndex { }
  const deps = {
    FieldIndex, EMPTY_FIELDS, buildObjcRuntimeModel, buildObjcRuntimeIndex, filterSharedImpNames, SymbolIndex,
    EMPTY_INDEX: null, recordFallback() {}, toast() {}, pick: (ja, en) => en, waitForInteractive: async () => {},
    appProducerAbortError: (signal, message) => signal?.reason ?? new Error(message),
    waitForAppProducer: state => state.promise,
  };
  const App = new Function(...Object.keys(deps), `return class {\n${ensureObjc}\n}`)(...Object.values(deps));
  const named = [], app = new App();
  app.backend = {
    gen: 1, beginPointerImportPass, ...(resolvePointerImport ? { resolvePointerImport } : {}),
    readAt: async (address, length) => ({ found: true, bytes: mem.slice(Number(address), Number(address) + length) }),
  };
  const state = { regions, sliceIndex: SLICE, fileInfo: { slices: { [SLICE]: { name: 'arm64', info: { textVM: 0n, pointerFormat: 6 } } } } };
  app.store = { get: key => state[key] ?? null };
  app.symbols = { addNames: list => (named.push(...list), list.length), addFunctions() {} };
  app.viewer = { setSymbols() {} };
  app.syncSymbolsStore = app.updateChrome = app.persistAnalysisSession = () => {};
  await app.ensureObjc(SLICE);
  return named.map(n => [Number(n.addr), n.name]);
}

const CATEGORIES = [
  { name: 'NJPurchaseAddition', cls: BIND, inst: ['JSONData', 'JSONDataWithOptions:error:'], meta: ['emptyJSON'] },
  { name: 'GZIP', cls: BIND | 1n, inst: ['gunzippedData'] },
];
const IMPORTS = ['_OBJC_CLASS_$_NSString', '_OBJC_CLASS_$_NSData'];
const loader = (storage, imports = IMPORTS) => async (raw, { address, sliceIndex }) => {
  assert.equal(sliceIndex, SLICE, 'the bind belongs to the slice on screen');
  const at = storage.indexOf(address);
  assert.ok(at >= 0 && raw === CATEGORIES[at].cls, 'the exact stored word is asked for');
  return imports[at];
};

test('REG-OBJC-IMPORTED-CATEGORY: methods of a category on an imported class get their names', async () => {
  const file = image(CATEGORIES);
  assert.deepEqual(await namesOf(file, loader(file.storage)), [
    [IMP, '-[NSString(NJPurchaseAddition) JSONData]'],
    [IMP + 0x10, '-[NSString(NJPurchaseAddition) JSONDataWithOptions:error:]'],
    [IMP + 0x20, '+[NSString(NJPurchaseAddition) emptyJSON]'],
    [IMP + 0x30, '-[NSData(GZIP) gunzippedData]'],
  ]);
});

test('REG-OBJC-IMPORTED-CATEGORY: a class the loader cannot name is not guessed', async () => {
  const file = image(CATEGORIES);
  for (const unknown of [null, '', '_NSStringFromClass', '_OBJC_METACLASS_$_NSString', '_OBJC_CLASS_$_']) {
    assert.deepEqual(await namesOf(file, loader(file.storage, [unknown, IMPORTS[1]])),
      [[IMP + 0x30, '-[NSData(GZIP) gunzippedData]']], String(unknown));
  }
  assert.deepEqual(await namesOf(file, async () => { throw new Error('worker failed'); }), []);
  assert.deepEqual(await namesOf(file, null), []);
});

test('REG-OBJC-IMPORTED-CATEGORY: a class of this image keeps its name and is not asked for', async () => {
  const file = image([{ name: 'Save', cls: 0x0900n, inst: ['store'] }], { addr: 0x0900, name: 'PlayerData' });
  assert.deepEqual(await namesOf(file, () => assert.fail('not a bind')), [[IMP, '-[PlayerData(Save) store]']]);
});

const SDK = ['-[UIView(FBViewpointOcclusionDetectingTrackable) vp_level]', '+[NSString(FBAdUtils) level]'];
const OWN = ['-[NSString(PlayerNames) nickname]', '-[NSUserDefaults(SaveData) coins]', '-[NSURL(METAURL) x]', 'attach(FBAdView)',
  'Shop::attach(FBAdView)', '-[PlayerShop attach]', '-[(FBAdUtils) x]', '-[NSString() x]'];
const fields = { classes: new Map(['FBAdView', 'FBAdRequest', 'FBInterstitialAd', 'FBViewpointManager', 'PlayerShop', 'NSObjectX'].map(n => [n, { name: n }])) };

test('REG-IMPORTED-CATEGORY-VENDOR: the category tells whose code extends a system class', () => {
  // battlecats, goal "anticheat": eleven UIView(FBViewpointOcclusionDetecting...)
  // methods matched "detect" and pushed the answers of the game off the list.
  const { autoVendorBatch, categoryFromSymbol, libraryClassesOf, vendorOfSymbol, vendorsOf } = vendors;
  const learned = vendorsOf(fields, { autoWasm: true });
  const names = [...SDK, ...OWN];
  // Mode 7 is the engine's rule for whole symbol names (auto-rank-run.js).
  const engine = autoVendorBatch(names, learned, 7).map(hit => hit?.vendor ?? null);
  assert.deepEqual(engine, names.map((_, i) => i < SDK.length ? 'Meta Audience Network' : null));
  assert.deepEqual(names.map(name => vendorOfSymbol(name, learned)?.vendor ?? null), engine);
  assert.equal(categoryFromSymbol(SDK[1]), 'FBAdUtils');

  const starter = libraryClassesOf(names.map(name => ({ name })), fields);
  assert.ok(starter.has('NSString(FBAdUtils)'));
  assert.ok(!starter.has('NSString(PlayerNames)') && !starter.has('PlayerShop'));

  const app = { fields: { ...fields, ownersOf: () => [] }, symbols: { gen: 1, renames: new Map(), nameAt: a => names[Number(a)] } };
  assert.ok(libraryInfoAt(app, 1n));
  assert.equal(libraryInfoAt(app, BigInt(SDK.length)), null, 'an own category stays visible');
});

test('REG-OBJC-IMPORT-PASS: both imported categories use one producer and release it', async () => {
  const file = image(CATEGORIES);
  const events = [];
  const single = loader(file.storage);
  const grouped = await namesOf(file, null, (sliceIndex, signal) => {
    events.push(['begin', sliceIndex, signal.aborted]);
    return {
      lookup(raw, address) {
        events.push(['lookup', address]);
        return single(raw, { address, sliceIndex });
      },
      release() { events.push(['end']); },
    };
  });
  assert.deepEqual(events, [['begin', SLICE, false], ...file.storage.map(addr => ['lookup', addr]), ['end']]);
  assert.deepEqual(grouped, await namesOf(file, single));
});
