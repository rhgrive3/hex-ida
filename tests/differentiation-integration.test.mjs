import test from 'node:test';
import assert from 'node:assert/strict';

import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { NoteStore } from '../js/names.js';
import { SymbolIndex } from '../js/symbols.js';
import { LRU } from '../js/lru.js';
import { createLivePropagationController } from '../js/analysis/live-propagation.js';
import { HexDbClient } from '../js/cache/hexdb/hexdb-client.js';
import { INTEROP_SCHEMA_ID } from '../js/ui/export-interop.js';
import { exportHtmlReport } from '../js/ui/html-report-exporter.js';

function createMemoryHexDb() {
  const store = new Map();
  let openedKey = null;
  return {
    async open({ binaryKey }) { openedKey = binaryKey; return { tier: 'memory', binaryKey }; },
    async get(shard, key) { return store.get(`${shard}::${key}`) ?? null; },
    async put(shard, key, bytes) { store.set(`${shard}::${key}`, new Uint8Array(bytes)); },
    async close() { openedKey = null; },
    async dispose() { openedKey = null; },
    get openedKey() { return openedKey; },
  };
}

function makeFakeDoc() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = listeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      return true;
    },
  };
}

test('Track A x V6Workbench: all 5 type-edit paths, rollback restoration, nested activeTx, and getWasmAnalysis', async () => {
  const events = [];
  const notes = new NoteStore();
  const app = {
    notes,
    symbols: new SymbolIndex({}),
    viewer: { setSymbols() {} },
  };
  const wb = new V6Workbench(app, {
    dispatchEvent(name, detail) {
      events.push({ name, detail });
    },
  });

  // 1. onCommit via typeEditController
  wb.typeEditController.openForTarget({ kind: 'function', va: '0x401000', currentType: null });
  wb.typeEditController.setDraft('int foo(int a)');
  wb.typeEditController.commit();
  assert.equal(notes.types.get('0x401000'), 'int foo(int a)');
  assert.equal(notes._localDirty.get('types:0x401000')?.value, 'int foo(int a)');
  assert.equal(events.length, 1);
  assert.equal(events[0].name, 'hex:type-changed');
  assert.equal(events[0].detail.action, 'commit');
  assert.equal(events[0].detail.addr, '0x401000');
  assert.equal(wb._syncingTypeTx, false);

  // 2. onUndo via typeEditController (deletes key when beforeType is null)
  wb.typeEditController.undo();
  assert.equal(notes.types.has('0x401000'), false);
  assert.equal(notes._localDirty.get('types:0x401000')?.deleted, true);
  assert.equal(events.length, 2);
  assert.equal(events[1].detail.action, 'undo');
  assert.deepEqual(events[1].detail.deletedKeys, ['0x401000']);

  // 3. onRedo via typeEditController
  wb.typeEditController.redo();
  assert.equal(notes.types.get('0x401000'), 'int foo(int a)');
  assert.equal(notes._localDirty.get('types:0x401000')?.value, 'int foo(int a)');
  assert.equal(events.length, 3);
  assert.equal(events[2].detail.action, 'redo');
  assert.deepEqual(events[2].detail.deletedKeys, []);

  // 4. V6Workbench.undoTypeEdit() & redoTypeEdit() (multi-key notesDelta)
  wb.typeTx.begin({ label: 'batch-type' });
  notes.types.set('0x402000', 'void *');
  notes.types.set('0x403000', 'uint32_t');
  wb.typeTx.recordDelta('notesDelta', { key: '0x402000', before: null, after: 'void *' });
  wb.typeTx.recordDelta('notesDelta', { key: '0x403000', before: '', after: 'uint32_t' });
  wb.typeTx.commit();

  events.length = 0;
  const undoRes = wb.undoTypeEdit();
  assert.equal(undoRes.ok, true);
  assert.equal(notes.types.has('0x402000'), false);
  assert.equal(notes.types.has('0x403000'), false);
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.bulk, true);
  assert.deepEqual([...events[0].detail.deletedKeys].sort(), ['0x402000', '0x403000']);

  events.length = 0;
  const redoRes = wb.redoTypeEdit();
  assert.equal(redoRes.ok, true);
  assert.equal(notes.types.get('0x402000'), 'void *');
  assert.equal(notes.types.get('0x403000'), 'uint32_t');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.bulk, true);
  assert.deepEqual(events[0].detail.deletedKeys, []);

  // 5. Nested activeTx onCommit still emits hex:type-changed
  events.length = 0;
  wb.typeTx.begin({ label: 'outer-tx' });
  wb.typeEditController.openForTarget({ kind: 'function', va: '0x404000', currentType: null });
  wb.typeEditController.setDraft('long bar(void)');
  wb.typeEditController.commit();
  assert.equal(notes.types.get('0x404000'), 'long bar(void)');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.addr, '0x404000');
  wb.typeTx.rollback();

  // 6. onCommit rollback restores notes.types and pinnedMasks without emitting
  events.length = 0;
  notes.types.set('0x405000', 'int orig(void)');
  wb.pinnedMasks['0x405000'] = 1;
  const origCommit = wb.typeTx.commit.bind(wb.typeTx);
  wb.typeTx.commit = () => { throw new Error('forced-commit-failure'); };
  wb.typeEditController.openForTarget({ kind: 'function', va: '0x405000', currentType: 'int orig(void)', pinned: true });
  wb.typeEditController.setDraft('void broken(void)');
  wb.typeEditController.togglePinned(false);
  wb.typeEditController.commit();
  wb.typeTx.commit = origCommit;
  assert.equal(notes.types.get('0x405000'), 'int orig(void)');
  assert.equal(notes._localDirty.has('types:0x405000'), false);
  assert.equal(wb.pinnedMasks['0x405000'], 1);
  assert.equal(events.length, 0);

  // 7. getWasmAnalysis()
  assert.equal(wb.getWasmAnalysis(), null);
  const wasmPayload = { callgraph: { nodes: [0x401000n], edgeSrc: new Uint32Array(0), edgeDst: new Uint32Array(0) } };
  wb.ingestWasmAnalysis(wasmPayload);
  assert.equal(wb.getWasmAnalysis(), wasmPayload);

  wb.dispose();
});

test('Track A x V6Workbench: interop-json import supports real NoteStore and plain Map mock + debounces propagation', async () => {
  const dispatched = [];
  let flushCount = 0;
  const live = createLivePropagationController({
    getCallers: () => [],
    invalidateDecompileCache: () => {},
    invalidateScoped: () => { flushCount += 1; },
    clearAllCaches: () => {},
    dispatchEvent: (ev) => dispatched.push(ev),
    debounceMs: 10,
  });

  const realNotes = new NoteStore();
  const symbols = new SymbolIndex({});
  let viewerSynced = 0;
  const wbReal = new V6Workbench({
    notes: realNotes,
    symbols,
    viewer: { setSymbols() { viewerSynced += 1; } },
  }, {
    dispatchEvent(name, detail) {
      if (name === 'hex:symbol-renamed') live.notifySymbolRenamed(detail);
      if (name === 'hex:type-changed') live.notifyTypeChanged(detail);
    },
  });

  const jsonPayload = JSON.stringify({
    schema: INTEROP_SCHEMA_ID,
    functions: [{ va: '0x5000', name: 'imported_fn', sig: 'int imported_fn(int x)' }],
    structs: [],
    globals: [],
  });
  wbReal.exportInteropController.open({ format: 'interop-json', model: { functions: [], structs: [], globals: [] } });
  const resReal = wbReal.exportInteropController.applyImport(jsonPayload);
  assert.equal(resReal.ok, true);
  assert.equal(symbols.nameAt(0x5000n), 'imported_fn');
  assert.equal(realNotes.types.get('0x5000'), 'int imported_fn(int x)');
  assert.equal(viewerSynced, 1);

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(flushCount, 1, 'symbol-renamed + type-changed coalesce into 1 propagation flush');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'hex:analysis-propagated');
  assert.equal(dispatched[0].detail.bulk, true);

  live.dispose();
  wbReal.dispose();

  // Plain Map mock (fe-sweep-r1-track-07 compatibility)
  const mockNotes = { names: new Map(), types: new Map(), structs: [] };
  const wbMock = new V6Workbench({ notes: mockNotes });
  wbMock.exportInteropController.open({ format: 'interop-json', model: { functions: [], structs: [], globals: [] } });
  const resMock = wbMock.exportInteropController.applyImport(jsonPayload);
  assert.equal(resMock.ok, true);
  assert.equal(mockNotes.names.get('0x5000'), 'imported_fn');
  assert.equal(mockNotes.types.get('0x5000'), 'int imported_fn(int x)');
  wbMock.dispose();
});

// PR #10282 (discussion_r5106226206): after a remote clear, the ordinary
// save must distinguish imported signatures from stale rows still in memory.
test('V6Workbench interop-json marks only imported signatures as local type edits', async (t) => {
  let saved;
  let revision = 2; // The other tab cleared the revision-1 snapshot.
  const idb = {
    async loadStore() {
      return {
        found: true, meta: { revision: 1, structs: [] },
        entries: { types: new Map([['0x4000', 'stale'], ['0x5000', 'old']]) },
      };
    },
    async putDelta() { return { revision: ++revision }; },
    async replaceStore(_id, snapshot) { saved = snapshot; return { revision: ++revision }; },
  };
  const notes = new NoteStore('interop-signatures', [], { idb, enableSync: false, storage: null });
  const wb = new V6Workbench({ notes });
  t.after(() => { wb.dispose(); notes.dispose(); });
  await notes.hydrateFromIdb();
  assert.equal(notes.types.get('0x4000'), 'stale');
  assert.equal(notes.types.get('0x5000'), 'old');
  assert.equal(notes.setComment(0x5000n, 'local'), true);
  await notes.flush();

  const functions = [
    { va: '0x5000', name: 'changed', sig: 'int changed(void)' },
    { va: '0x6000', name: 'added', sig: 'void added(int x)' },
  ];
  wb.exportInteropController.open({ format: 'interop-json', model: { functions: [], structs: [], globals: [] } });
  const result = wb.exportInteropController.applyImport(JSON.stringify({
    schema: INTEROP_SCHEMA_ID, functions, structs: [], globals: [],
  }));
  assert.equal(result.ok, true);
  assert.equal(notes.setName(0x7000n, 'next'), true);
  await notes.flush(); // Name deltas must not consume pending type edits.
  assert.equal(notes.dirty, true);
  assert.equal(await notes.saveAsync(), true);
  assert.equal(saved.snapshotRevision, 1);
  assert.ok(saved.baseRevision > 2);
  assert.equal(saved.localDirty.has('types:0x4000'), false);
  for (const { va, sig } of functions) {
    assert.equal(saved.types[va], sig);
    const edit = saved.localDirty.get('types:' + va);
    assert.equal(edit?.value, sig);
    assert.equal(edit.deleted, false);
  }
});

// REG-ORDINARY-FALLBACK-PRIMARY (#10298): these backup writers need a
// genuinely confirmed primary before their edits. An id-less NoteStore is
// an unconfirmed primary and must not publish automatic mirror bytes.
function makeConfirmedWriterNotes(id) {
  const records = new Map();
  const storage = {
    get length() { return records.size; },
    key: i => [...records.keys()][i] ?? null,
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => { records.set(key, String(value)); },
    removeItem: key => { records.delete(key); },
  };
  const notes = new NoteStore(id, [], { storage, enableSync: false });
  assert.equal(notes.save({ replace: true }), true);
  assert.equal(notes.hasAuthoritativeNoteSnapshot, true);
  return notes;
}

test('Track A x Track B: multi-key undoTypeEdit deletedKeys persist as tombstones and do not resurrect on reopen', async () => {
  const prevDoc = globalThis.document;
  const fakeDoc = makeFakeDoc();
  globalThis.document = fakeDoc;
  const hexdb = createMemoryHexDb();

  try {
    const notes1 = makeConfirmedWriterNotes('fixture-writer-one');
    const app1 = {
      notes: notes1,
      symbols: new SymbolIndex({}),
      viewer: { setSymbols() {} },
    };
    const wb1 = new V6Workbench(app1, { hexdb });
    wb1.onBinaryReady({ sha256: 'deadbeef', sliceIndex: 0, uuid: 'test-uuid' });
    await new Promise((r) => setTimeout(r, 20));
    await wb1._hexdbLifecycleChain;

    // Set 2 types via a batch transaction and save
    wb1.typeTx.begin({ label: 'multi-type' });
    notes1.types.set('0x6000', 'int a(void)');
    notes1.types.set('0x6010', 'int b(void)');
    wb1.typeTx.recordDelta('notesDelta', { key: '0x6000', before: null, after: 'int a(void)' });
    wb1.typeTx.recordDelta('notesDelta', { key: '0x6010', before: null, after: 'int b(void)' });
    wb1.typeTx.commit();
    wb1.sessionPersistence.notifyDeltaChanged();
    await wb1.sessionPersistence.flush();

    // Now undo the batch transaction -> both keys deleted and tombstoned
    const undoRes = wb1.undoTypeEdit();
    assert.equal(undoRes.ok, true);
    assert.equal(notes1.types.has('0x6000'), false);
    assert.equal(notes1.types.has('0x6010'), false);
    await wb1.sessionPersistence.flush();

    // Also add a surviving 0x... type to verify valid-snapshot non-destructive restore
    wb1.typeEditController.openForTarget({ kind: 'function', va: '0x6020', currentType: null });
    wb1.typeEditController.setDraft('void keep_me(void)');
    wb1.typeEditController.commit();
    await wb1.sessionPersistence.flush();
    wb1.detach();
    await wb1._hexdbLifecycleChain;

    // Reopen in a fresh V6Workbench with notes._snapshotState === 'valid'
    const notes2 = new NoteStore();
    notes2._snapshotState = 'valid';
    const app2 = {
      notes: notes2,
      symbols: new SymbolIndex({}),
      viewer: { setSymbols() {} },
    };
    const wb2 = new V6Workbench(app2, { hexdb });
    wb2.onBinaryReady({ sha256: 'deadbeef', sliceIndex: 0, uuid: 'test-uuid' });
    await new Promise((r) => setTimeout(r, 20));
    await wb2._hexdbLifecycleChain;

    assert.equal(notes2.types.has('0x6000'), false, 'deleted key 0x6000 must not resurrect');
    assert.equal(notes2.types.has('0x6010'), false, 'deleted key 0x6010 must not resurrect');
    assert.equal(notes2.types.get('0x6020'), 'void keep_me(void)', 'surviving 0x... type restores under valid snapshotState');

    // Now test multi-key undoTypeEdit -> redoTypeEdit -> flush -> reopen does NOT lose redone types!
    const notes3 = makeConfirmedWriterNotes('fixture-writer-two');
    const wb3 = new V6Workbench({ notes: notes3, symbols: new SymbolIndex({}), viewer: { setSymbols() {} } }, { hexdb });
    wb3.onBinaryReady({ sha256: 'redo-deadbeef', sliceIndex: 0, uuid: 'redo-uuid' });
    await new Promise((r) => setTimeout(r, 20));
    await wb3._hexdbLifecycleChain;

    wb3.typeTx.begin({ label: 'multi-redo' });
    notes3.types.set('0x7000', 'int r1(void)');
    notes3.types.set('0x7010', 'int r2(void)');
    wb3.typeTx.recordDelta('notesDelta', { key: '0x7000', before: null, after: 'int r1(void)' });
    wb3.typeTx.recordDelta('notesDelta', { key: '0x7010', before: null, after: 'int r2(void)' });
    wb3.typeTx.commit();
    assert.equal(wb3.undoTypeEdit().ok, true);
    assert.equal(wb3.redoTypeEdit().ok, true);
    assert.equal(notes3.types.get('0x7000'), 'int r1(void)');
    assert.equal(notes3.types.get('0x7010'), 'int r2(void)');
    await wb3.sessionPersistence.flush();
    wb3.detach();
    await wb3._hexdbLifecycleChain;

    const notes4 = new NoteStore();
    const wb4 = new V6Workbench({ notes: notes4, symbols: new SymbolIndex({}), viewer: { setSymbols() {} } }, { hexdb });
    wb4.onBinaryReady({ sha256: 'redo-deadbeef', sliceIndex: 0, uuid: 'redo-uuid' });
    await new Promise((r) => setTimeout(r, 20));
    await wb4._hexdbLifecycleChain;
    assert.equal(notes4.types.get('0x7000'), 'int r1(void)', 'redone key 0x7000 must persist and restore');
    assert.equal(notes4.types.get('0x7010'), 'int r2(void)', 'redone key 0x7010 must persist and restore');

    // Same-key delete -> re-set within one transaction must resolve final live value without tombstoning it on redo
    wb3.typeTx.begin({ label: 'same-key-multi' });
    notes3.types.delete('0x7000');
    wb3.typeTx.recordDelta('notesDelta', { key: '0x7000', before: 'int r1(void)', after: null });
    notes3.types.set('0x7000', 'int r1_v2(void)');
    wb3.typeTx.recordDelta('notesDelta', { key: '0x7000', before: null, after: 'int r1_v2(void)' });
    wb3.typeTx.commit();
    assert.equal(wb3.undoTypeEdit().ok, true);
    assert.equal(notes3.types.get('0x7000'), 'int r1(void)');
    assert.equal(wb3.redoTypeEdit().ok, true);
    assert.equal(notes3.types.get('0x7000'), 'int r1_v2(void)');
    assert.equal(wb3.sessionPersistence.captureSnapshot().tombstones.types.includes('0x7000'), false);

    wb1.dispose();
    wb2.dispose();
    wb3.dispose();
    wb4.dispose();
    await hexdb.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Track C x V6Workbench: _buildInteropState & openExportInteropModal feed real WASM analysis + cached pseudocode to HTML report', () => {
  const notes = new NoteStore();
  notes.setName(0x1000n, 'Player::TakeDamage');
  notes.comments.set('0x1000', 'reduces HP');

  const pseudocodeCache = new LRU(200);
  pseudocodeCache.set('0x1000', 'void Player_TakeDamage(Player *self, int dmg) {\n  self->hp -= dmg;\n}');

  const symbols = new SymbolIndex({});
  symbols.rename(0x1000n, 'Player::TakeDamage');
  const app = {
    notes,
    symbols,
    program: {
      funcs: [{ addr: 0x1000n, name: 'Player::TakeDamage', size: 64 }],
    },
    store: {
      get(key) {
        if (key === 'file') return { name: 'libgame.so' };
        if (key === 'fileInfo') return { format: 'ELF', arch: 'arm64', bits: 64 };
        if (key === 'architecture') return 'arm64';
        return null;
      },
    },
    _pseudocodeCache: pseudocodeCache,
  };

  const wb = new V6Workbench(app);
  wb.onBinaryReady({ sha256: 'abc123sha256', sliceIndex: 0, uuid: 'u1' });
  wb.ingestWasmAnalysis({
    callgraph: {
      nodes: [0x1000n, 0x2000n],
      edgeSrc: new Uint32Array([1]),
      edgeDst: new Uint32Array([0]),
    },
    cxxRtti: {
      classes: [{ name: 'Player', kind: 'cpp', methodCount: 3, vtableAddr: 0x8000n }],
    },
    virtualTree: {
      nodes: new Map([
        ['cls_enemy', { kind: 'class', label: 'EnemyAI', language: 'cpp', functions: [0x2000n], address: 0xa000n }],
      ]),
    },
    classFields: {
      layouts: [{ className: 'Player', fields: [{ name: 'hp', offset: 0x10, type: 'int32_t' }] }],
    },
    tinyFunctions: {
      byAddress: new Map([[0x2000n, { kind: 'ret-stub' }]]),
    },
  });

  const state = wb._buildInteropState();
  assert.equal(state.fileInfo.name, 'libgame.so');
  assert.equal(state.fileInfo.sha256, 'abc123sha256');
  assert.equal(state.analysisFunctions.length, 1);
  assert.equal(state.analysisFunctions[0].address, '0x1000');
  assert.equal(state.analysisFunctions[0].callerCount, 1);
  assert.equal(state.analysisFunctions[0].calleeCount, 0);
  assert.equal(state.classes.length, 2);
  assert.equal(state.classes[0].name, 'Player');
  assert.ok(state.classes.some((c) => c.name === 'EnemyAI'), 'virtualTree class fallback must populate classes');
  assert.equal(state.fields.length, 1);
  assert.equal(state.fields[0].name, 'hp');
  assert.equal(state.pseudocodeByAddr['0x1000'].includes('self->hp -= dmg'), true);

  wb.openExportInteropModal({ format: 'html-report' });
  const modalState = wb.exportInteropController.getState();
  assert.equal(modalState.format, 'html-report');
  assert.equal(Boolean(modalState.previewError), false);
  assert.equal(modalState.previewText.includes('Player::TakeDamage'), true);
  assert.equal(modalState.previewText.includes('self-&gt;hp -= dmg'), true);

  const exported = exportHtmlReport(state);
  assert.equal(exported.html.includes('libgame.so'), true);
  assert.equal(exported.html.includes('Player'), true);

  wb.dispose();
});
