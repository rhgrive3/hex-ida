import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { applyWorkspaceProject } from '../js/workspace.js';
import { PatchSet } from '../js/patch.js';

function makeFakeNotes() {
  return {
    id: 'test-notes-r5',
    names: new Map(),
    comments: new Map(),
    types: new Map(),
    vars: new Map(),
    structs: [],
    dirty: false,
    nameEntries: () => [],
    save: () => true,
  };
}

test('R5-T2-01: _applyDeltaRecord restores raw-binary lastAddress and Mach-O raw region with lastAddress', () => {
  const rawRegion = { id: 'raw', name: 'Whole file (raw)', vmAddr: 0n, size: 0x4000n, zerofill: false };

  // Case 1: Raw binary (regions = []) with lastAddress + lastRegionId = 'raw'
  const rawState = {
    regions: [],
    fileInfo: { raw: rawRegion },
    currentRegion: rawRegion,
  };
  const selected1 = [];
  const jumped1 = [];
  const fakeRawApp = {
    store: {
      get: (k) => rawState[k],
      set: (patch) => Object.assign(rawState, patch),
    },
    selectRegion(region) {
      selected1.push(region);
      rawState.currentRegion = region;
    },
    goToAddress(addr, opts) {
      jumped1.push({ addr, opts, region: rawState.currentRegion });
      return true;
    },
    updateChrome() {},
  };

  assert.equal(
    App.prototype._applyDeltaRecord.call(
      fakeRawApp,
      { delta: {}, resume: { lastAddress: 0x1000n, lastRegionId: 'raw' } },
      { restoreNavigation: true },
    ),
    true,
  );
  assert.equal(selected1.length, 0, 'already on raw region, no redundant selectRegion');
  assert.deepEqual(jumped1, [{ addr: 0x1000n, opts: { history: false }, region: rawRegion }]);

  // Case 2: Mach-O binary where user was viewing raw region (even when offset overlaps or does not overlap __text)
  const textRegion = { id: 'sec-0', name: '__text', vmAddr: 0x1000n, size: 0x800n, zerofill: false };
  const machoState = {
    regions: [textRegion],
    fileInfo: { raw: rawRegion },
    currentRegion: textRegion,
  };
  const selected2 = [];
  const jumped2 = [];
  const fakeMachoApp = {
    store: {
      get: (k) => machoState[k],
      set: (patch) => Object.assign(machoState, patch),
    },
    selectRegion(region) {
      selected2.push(region);
      machoState.currentRegion = region;
    },
    goToAddress(addr, opts) {
      jumped2.push({ addr, opts, region: machoState.currentRegion });
      return true;
    },
    updateChrome() {},
  };

  // Subcase 2a: offset 0x200n is outside __text (0x1000..0x1800) but inside raw (0..0x4000)
  App.prototype._applyDeltaRecord.call(
    fakeMachoApp,
    { delta: {}, resume: { lastAddress: 0x200n, lastRegionId: 'raw' } },
    { restoreNavigation: true },
  );
  assert.deepEqual(selected2, [rawRegion]);
  assert.deepEqual(jumped2, [{ addr: 0x200n, opts: { history: false }, region: rawRegion }]);

  // Subcase 2b: offset 0x1100n overlaps __text, but lastRegionId === 'raw' must keep raw
  selected2.length = 0;
  jumped2.length = 0;
  machoState.currentRegion = textRegion;
  App.prototype._applyDeltaRecord.call(
    fakeMachoApp,
    { delta: {}, resume: { lastAddress: 0x1100n, lastRegionId: 'raw' } },
    { restoreNavigation: true },
  );
  assert.deepEqual(selected2, [rawRegion]);
  assert.deepEqual(jumped2, [{ addr: 0x1100n, opts: { history: false }, region: rawRegion }]);

  // Subcase 2c: out-of-range lastAddress still falls back to restoring lastRegionId === 'raw'
  selected2.length = 0;
  jumped2.length = 0;
  machoState.currentRegion = textRegion;
  App.prototype._applyDeltaRecord.call(
    fakeMachoApp,
    { delta: {}, resume: { lastAddress: 0x999999n, lastRegionId: 'raw' } },
    { restoreNavigation: true },
  );
  assert.deepEqual(selected2, [rawRegion]);
  assert.equal(jumped2.length, 0);

  // Subcase 2d: Mach-O zerofill address without lastRegionId must NOT fall back to raw
  const bssRegion = { id: 'bss', name: '__bss', vmAddr: 0x2000n, size: 0x100n, zerofill: true };
  machoState.regions = [textRegion, bssRegion];
  machoState.currentRegion = textRegion;
  selected2.length = 0;
  jumped2.length = 0;
  App.prototype._applyDeltaRecord.call(
    fakeMachoApp,
    { delta: {}, resume: { lastAddress: 0x2010n } },
    { restoreNavigation: true },
  );
  assert.equal(selected2.length, 0);
  assert.equal(jumped2.length, 0);
});

test('R5-T2-02: applyWorkspaceProject restores navigation.currentFunction for raw binaries without leaking into Mach-O zerofill', () => {
  const rawRegion = { id: 'raw', name: 'Whole file (raw)', vmAddr: 0n, size: 0x4000n, zerofill: false };

  // Case 1: Raw binary (regions = [])
  const rawState = {
    regions: [],
    fileInfo: { raw: rawRegion },
    currentRegion: rawRegion,
  };
  const jumped1 = [];
  const selected1 = [];
  const fakeRawApp = {
    notes: makeFakeNotes(),
    patches: new PatchSet(),
    store: { get: (k) => rawState[k] },
    selectRegion(region) {
      selected1.push(region);
      rawState.currentRegion = region;
    },
    goToAddress(addr, opts) {
      jumped1.push({ addr, opts });
      return true;
    },
  };

  applyWorkspaceProject(fakeRawApp, {
    user: { names: [], comments: [], types: [], vars: [], structs: [], patches: [] },
    navigation: { currentFunction: 0x1200n, history: [] },
  });
  assert.equal(selected1.length, 0);
  assert.deepEqual(jumped1, [{ addr: 0x1200n, opts: { history: false } }]);

  // Case 2: Mach-O binary with zerofill address whose numeric value falls inside raw.size must still be skipped
  const textRegion = { id: 'text', name: '__text', vmAddr: 0x1000n, size: 0x100n, zerofill: false };
  const bssRegion = { id: 'bss', name: '__bss', vmAddr: 0x2000n, size: 0x100n, zerofill: true };
  const machoState = {
    regions: [textRegion, bssRegion],
    fileInfo: { raw: rawRegion },
    currentRegion: textRegion,
  };
  const jumped2 = [];
  const fakeMachoApp = {
    notes: makeFakeNotes(),
    patches: new PatchSet(),
    store: { get: (k) => machoState[k] },
    selectRegion() {},
    goToAddress(addr, opts) {
      jumped2.push({ addr, opts });
      return true;
    },
  };

  applyWorkspaceProject(fakeMachoApp, {
    user: { names: [], comments: [], types: [], vars: [], structs: [], patches: [] },
    navigation: { currentFunction: 0x2010n, history: [] },
  });
  assert.equal(jumped2.length, 0, 'zerofill address in Mach-O must not fall back to fileInfo.raw');
});
