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

