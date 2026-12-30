import test from 'node:test';
import assert from 'node:assert/strict';

import { App } from '../../js/app.js';
import { Store } from '../../js/state.js';
import { SymbolIndex } from '../../js/symbols.js';
import { AnalysisQueryAPI, createAppAnalysisQueryAdapter } from '../../js/analysis/query/index.js';

function makeElfRegions() {
  return [
    { id: 'r_init', name: '.init', section: '.init', exec: true, vmAddr: 0x1000n, size: 20n, fileOffset: 0x1000n },
    { id: 'r_plt', name: '.plt', section: '.plt', exec: true, vmAddr: 0x1100n, size: 256n, fileOffset: 0x1100n },
    { id: 'r_text', name: '.text', section: '.text', exec: true, vmAddr: 0x2000n, size: 0x40000n, fileOffset: 0x2000n },
    { id: 'r_fini', name: '.fini', section: '.fini', exec: true, vmAddr: 0x42000n, size: 16n, fileOffset: 0x42000n },
  ];
}

test('App.codeRegion selects .text over .init before symbols are loaded', () => {
  const app = Object.create(App.prototype);
  app.store = new Store();
  app.store.set({ regions: makeElfRegions() });
  app.symbols = null;
  const chosen = app.codeRegion();
  assert.equal(chosen?.section, '.text');
});

test('App.codeRegion selects the executable section with the most functions', () => {
  const regions = [
    { id: 'r_init', name: '.init', section: '.init', exec: true, vmAddr: 0x1000n, size: 20n, fileOffset: 0x1000n },
    { id: 'r_text', name: '.text', section: '.text', exec: true, vmAddr: 0x2000n, size: 0x1000n, fileOffset: 0x2000n },
    { id: 'r_hot', name: '.text.hot', section: '.text.hot', exec: true, vmAddr: 0x4000n, size: 0x2000n, fileOffset: 0x4000n },
  ];
  const app = Object.create(App.prototype);
  app.store = new Store();
  app.store.set({ regions });
  app.symbols = new SymbolIndex({
    regions,
    funcs: new BigUint64Array([0x1000n, 0x2000n, 0x4000n, 0x4040n, 0x4080n]),
  });
  const chosen = app.codeRegion();
  assert.equal(chosen?.section, '.text.hot');
});

test('App.pickDefaultRegion prefers .text over .init on ELF', () => {
  const app = Object.create(App.prototype);
  const chosen = app.pickDefaultRegion(makeElfRegions(), { raw: null });
  assert.equal(chosen?.section, '.text');
});

test('AnalysisQueryAPI freezes nested objects returned by adapter', async () => {
  const regions = makeElfRegions();
  const app = Object.create(App.prototype);
  app.store = new Store();
  app.store.set({ regions, architecture: 'arm64' });
  app.backend = { gen: 1, binaryId: 'bin_sha256_' + '0'.repeat(64) };
  app.viewer = { setSymbols() {} };
  app.syncSymbolsStore = () => {};
  app.persistAnalysisSession = () => {};
  app.symbols = new SymbolIndex({
    regions,
    funcs: new BigUint64Array([0x2000n]),
    addrs: new BigUint64Array([0x2000n]),
    names: ['test_fn'],
    kinds: new Uint8Array([0]),
    flags: new Uint8Array([0]),
  });
  app.symbols.functionStartsComplete = true;
  const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
  const snap = await api.snapshot();
  const res = await api.functions(snap, {}, { offset: 0, limit: 10 });
  assert.equal(Object.isFrozen(res.value), true);
  assert.equal(res.value.length, 1);
  assert.equal(res.value[0].name, 'test_fn');
});

// REG-CODE-REGION-STUBS: __objc_stubs of bainary-test-small holds 19,438 entries,
// more than __text has functions, so the file map showed a table of jumps.
test('the default code region is not a table of import stubs', () => {
  const region = (id, section, count, size = 0x1000n) => ({ id, section, name:section, vmAddr:BigInt(id) * 0x10000n, size, count });
  const pick = (regions, funcs = [1]) => App.prototype.codeRegion.call({
    programRegions:() => regions, store:{ get:() => null },
    symbols:{ funcs, functionCountIn:r => r.count },
  })?.section;
  for (const stubs of ['__objc_stubs', '__stubs', '__auth_stubs', '.plt', '.plt.sec']) {
    assert.equal(pick([region(1, '__text', 40), region(2, stubs, 900)]), '__text', stubs);
  }
  assert.equal(pick([region(1, '__text', 40), region(2, 'game_code', 900)]), 'game_code', 'control: other code still wins by functions');
  assert.equal(pick([region(1, '__text', 0), region(2, '__stubs', 5)]), '__stubs', 'nothing else has functions');
  assert.equal(pick([region(1, '__stubs', 0)], []), '__stubs');
});

// The same rule decides what a file shows first, before its symbols are read.
test('opening a file without __text starts at code, not at a larger stub table', () => {
  const region = (section, size, extra) => ({ id:section, section, name:'__TEXT,' + section, exec:true, vmAddr:0x1000n, size, ...extra });
  const first = regions => App.prototype.pickDefaultRegion(regions, { raw:null }).section;
  for (const table of [region('__stubs', 0x2000n), region('__picsymbolstub4', 0x2000n), region('custom', 0x2000n, { stubs:true })]) {
    assert.equal(first([region('game_code', 0x1000n), table]), 'game_code', table.section);
    assert.equal(first([table]), table.section, 'nothing else to open');
  }
  assert.equal(first([region('game_code', 0x1000n), region('custom', 0x2000n)]), 'custom', 'control: other code still wins by size');
  const ordinary = region('ordinary', 0x1000n);
  for (const flaggedText of [
    region('__text', 0x2000n, { stubs:true }),
    region('custom', 0x2000n, { name:'.text', stubs:true }),
  ]) {
    assert.equal(first([flaggedText, ordinary]), 'ordinary', 'explicit table metadata overrides the text label');
    assert.equal(first([flaggedText]), flaggedText.section, 'fallback retains the only available region');
  }
  assert.equal(first([ordinary, region('__text', 0x800n)]), '__text', 'ordinary text still has priority');
});
