import test from 'node:test';
import assert from 'node:assert/strict';

import { HexDbClient } from '../js/cache/hexdb/hexdb-client.js';

import {
  HexDbSessionPersistence,
  SESSION_SHARD,
  SESSION_SCHEMA_VERSION,
  MAX_SESSION_BYTES,
  sessionStorageKey,
  encodeSessionSnapshot,
  decodeSessionSnapshot,
} from '../js/cache/hexdb/session-persistence.js';
import { NoteStore, EMPTY_NOTES } from '../js/names.js';
import { BookmarkStore } from '../js/cache/delta-session.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createEventBus() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = listeners.get(ev?.type);
      if (!set) return true;
      for (const fn of [...set]) fn(ev);
      return true;
    },
    listenerCount(type) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function makeMockApp({ notes = null, bookmarks = null } = {}) {
  const renamed = [];
  let setSymbolsCalls = 0;
  const symbols = {
    renames: new Map(),
    rename(addr, name) {
      renamed.push([addr, name]);
      this.renames.set(addr, name);
    },
  };
  const viewer = {
    setSymbols() {
      setSymbolsCalls++;
    },
  };
  return {
    notes: notes ?? new NoteStore('test-bin', [], { storage: null, enableSync: false }),
    bookmarks: bookmarks ?? new BookmarkStore(),
    symbols,
    viewer,
    _renamed: renamed,
    getSetSymbolsCalls: () => setSymbolsCalls,
  };
}

// REG-ORDINARY-FALLBACK-PRIMARY (#10298): the ordinary backup capture tests
// below need a genuinely confirmed primary, while the restore tests using
// makeMockApp's default fixture must keep their initially missing primary.
function makeConfirmedPrimaryNotes(id) {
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

test('SessionPersistence saves to dedicated session_state shard and auto-restores without polluting _localDirty', async () => {
  const bus = createEventBus();
  const restoredEvents = [];
  bus.addEventListener('hex:session-restored', (ev) => restoredEvents.push(ev.detail));

  const binaryKey = 'deadbeef|0|arm64';
  const app1 = makeMockApp();
  const client1 = new HexDbClient({ hostOptions: { env: {} } });
  await client1.open({ binaryKey });

  let v2State = {
    displayHints: { cleanView: { hideTypedefPrelude: false } },
    pinnedMasks: { '0x1000': 1 },
    manualSegments: [{ startVa: '0x2000', size: 0x100, byteLen: 0x100, fileOffset: 0, kind: 1, flags: 0, name: 'seg_custom' }],
    funcChunks: [],
    customAbis: [],
    stackSlotOverrides: [],
    shiftedPtrs: [],
  };

  const sp1 = new HexDbSessionPersistence({
    app: app1,
    getHexdb: () => client1,
    exportV2Delta: () => v2State,
    importV2Delta: (d) => { v2State = d; },
    exportMeta: () => ({ autoNamedCount: 42 }),
    debounceMs: 10,
    eventTarget: bus,
  });
  sp1.attachBinary(binaryKey);

  app1.notes.setName(0x1000n, 'decrypt_payload', { save: false });
  app1.notes.setComment(0x1000n, 'AES key schedule', { save: false });
  app1.notes.setType(0x1000n, 'ret', 'int', { save: false });
  app1.notes.types.set('0x1000', 'int decrypt_payload(void *buf)');
  app1.notes.setVarName(0x1000n, 'v0', 'key_ptr', { save: false });
  app1.bookmarks.toggle(0x1000n, { name: 'decrypt_payload', note: 'entry', tag: 'crypto' });

  const flushRes = await sp1.flush();
  assert.equal(flushRes.ok, true);
  assert.ok(flushRes.bytes > 0 && flushRes.bytes <= MAX_SESSION_BYTES);

  // Verify stored in dedicated shard 'session_state' (non-colliding with OPFS delta_wal.hdb)
  assert.equal(SESSION_SHARD, 'session_state');
  const raw = await client1.get(SESSION_SHARD, sessionStorageKey(binaryKey));
  assert.ok(raw instanceof Uint8Array);
  const decoded = decodeSessionSnapshot(raw);
  assert.equal(decoded.version, SESSION_SCHEMA_VERSION);
  assert.equal(decoded.binaryKey, binaryKey);
  assert.equal(decoded.notes.names['4096'], 'decrypt_payload');
  assert.equal(decoded.notes.types['0x1000'], 'int decrypt_payload(void *buf)');
  assert.equal(decoded.bookmarks.length, 1);

  sp1.dispose();

  // Reopen in fresh app session backed by the same persisted HEX-DB client
  const app2 = makeMockApp();
  let restoredV2 = null;
  let restoredMeta = null;

  const sp2 = new HexDbSessionPersistence({
    app: app2,
    getHexdb: () => client1,
    exportV2Delta: () => ({
      displayHints: {},
      pinnedMasks: {},
      manualSegments: [],
      funcChunks: [],
      customAbis: [],
      stackSlotOverrides: [],
      shiftedPtrs: [],
    }),
    importV2Delta: (d) => { restoredV2 = d; },
    onRestoreMeta: (m) => { restoredMeta = m; },
    debounceMs: 10,
    eventTarget: bus,
  });
  sp2.attachBinary(binaryKey);

  const res = await sp2.restoreForBinary(binaryKey);
  assert.equal(res.restored, true);
  assert.equal(app2.notes.names.get('4096'), 'decrypt_payload');
  assert.equal(app2.notes.comments.get('4096'), 'AES key schedule');
  assert.equal(app2.notes.types.get('4096:ret'), 'int');
  assert.equal(app2.notes.types.get('0x1000'), 'int decrypt_payload(void *buf)');
  assert.equal(app2.notes.vars.get('4096:v0'), 'key_ptr');
  assert.equal(app2.notes._localDirty.size, 0, 'restore must not pollute NoteStore._localDirty');
  assert.equal(app2.bookmarks.count, 1);
  assert.equal(app2.bookmarks.get(0x1000n)?.tag, 'crypto');
  assert.equal(restoredV2.pinnedMasks['0x1000'], 1);
  assert.equal(restoredV2.manualSegments.length, 1);
  assert.equal(restoredMeta?.autoNamedCount, 42);

  // Symbols & viewer sync + single hex:session-restored event
  assert.equal(app2._renamed.length, 1);
  assert.equal(app2._renamed[0][0], 0x1000n);
  assert.equal(app2._renamed[0][1], 'decrypt_payload');
  assert.equal(app2.getSetSymbolsCalls(), 1);
  assert.equal(restoredEvents.length, 1);
  assert.equal(restoredEvents[0].binaryKey, binaryKey);
  assert.deepEqual(restoredEvents[0].counts, {
    renames: 1,
    types: 2,
    comments: 1,
    vars: 1,
    bookmarks: 1,
    v2Delta: 3,
  });

  sp2.dispose();
  await client1.close();
  await client1.dispose();
});

test('NoteStore._snapshotState rules: tombstone skips all, valid supplements only 0x types + bookmarks + v2Delta + meta', () => {
  const bus = createEventBus();
  const restoredEvents = [];
  bus.addEventListener('hex:session-restored', (ev) => restoredEvents.push(ev.detail));

  const snapshot = {
    version: 1,
    binaryKey: 'bin1|0|arm64',
    updatedAt: Date.now(),
    notes: {
      names: { '4096': 'from_hexdb' },
      comments: { '4096': 'hexdb comment' },
      types: { '4096:ret': 'void*', '0x1000': 'int fn(void)' },
      vars: { '4096:v0': 'hexdb_var' },
    },
    bookmarks: [{ addr: '0x1000', name: 'bm1', note: 'n', tag: 't', createdAt: 1 }],
    tombstones: { names: [], comments: [], types: [], vars: [], bookmarks: [] },
    bookmarksCleared: false,
    v2Delta: {
      displayHints: { hex: true },
      pinnedMasks: { '0x1000': 1 },
      manualSegments: [],
      funcChunks: [],
      customAbis: [],
      stackSlotOverrides: [],
      shiftedPtrs: [],
    },
    meta: { autoNamedCount: 7 },
  };

  // Case 1: _snapshotState === 'tombstone' -> skip completely
  const appTomb = makeMockApp();
  appTomb.notes._snapshotState = 'tombstone';
  const spTomb = new HexDbSessionPersistence({ app: appTomb, eventTarget: bus });
  spTomb.attachBinary('bin1|0|arm64');
  const tombRes = spTomb.applySessionSnapshot(snapshot);
  assert.equal(tombRes.restored, false);
  assert.equal(tombRes.skipped, 'notes_tombstone');
  assert.equal(appTomb.notes.names.size, 0);
  assert.equal(appTomb.bookmarks.count, 0);
  assert.equal(restoredEvents.length, 0);
  spTomb.dispose();

  // Case 2: _snapshotState === 'valid' -> only 0x... types, bookmarks, v2Delta, meta supplemented
  const appValid = makeMockApp();
  appValid.notes._snapshotState = 'valid';
  appValid.notes.names.set('8192', 'existing_idb_name');
  let v2Imported = null;
  let metaRestored = null;
  const spValid = new HexDbSessionPersistence({
    app: appValid,
    exportV2Delta: () => ({ displayHints: {}, pinnedMasks: {}, manualSegments: [], funcChunks: [], customAbis: [], stackSlotOverrides: [], shiftedPtrs: [] }),
    importV2Delta: (d) => { v2Imported = d; },
    onRestoreMeta: (m) => { metaRestored = m; },
    eventTarget: bus,
  });
  spValid.attachBinary('bin1|0|arm64');
  const validRes = spValid.applySessionSnapshot(snapshot);
  assert.equal(validRes.restored, true);
  assert.equal(appValid.notes.names.has('4096'), false, 'valid snapshot must not overwrite/inject names');
  assert.equal(appValid.notes.comments.has('4096'), false, 'valid snapshot must not inject comments');
  assert.equal(appValid.notes.types.has('4096:ret'), false, 'valid snapshot must not inject decimal-key types');
  assert.equal(appValid.notes.types.get('0x1000'), 'int fn(void)', 'valid snapshot must supplement 0x... types');
  assert.equal(appValid.bookmarks.count, 1);
  assert.equal(v2Imported.pinnedMasks['0x1000'], 1);
  assert.equal(metaRestored?.autoNamedCount, 7);
  assert.equal(restoredEvents.length, 1);
  spValid.dispose();
});

test('Tombstones and localDirtyKeys prevent resurrection of deleted names, hex:type-changed types, and bookmarks', () => {
  const bus = createEventBus();
  const app = makeMockApp();
  const sp = new HexDbSessionPersistence({
    app,
    debounceMs: 5000,
    eventTarget: bus,
  });
  sp.attachBinary('bin2|0|arm64');

  // Local edits & explicit deletions made BEFORE async restore arrives
  app.notes.setName(0x1000n, 'fresh_local_name', { save: false });
  app.notes.setName(0x2000n, '', { save: false }); // deleted
  bus.dispatchEvent({
    type: 'hex:type-changed',
    detail: { addr: '0x3000', action: 'commit', afterType: null, deletedKeys: ['0x3000'] },
  });
  bus.dispatchEvent({
    type: 'hex:type-changed',
    detail: { addr: '0x4000', action: 'commit', afterType: 'uint64_t' },
  });
  app.notes.types.set('0x4000', 'uint64_t');

  // BookmarkStore events: add -> update -> remove
  app.bookmarks.toggle(0x5000n, { note: 'keep' });
  app.bookmarks.setNote(0x5000n, { note: 'updated' });
  app.bookmarks.toggle(0x6000n, { note: 'will_delete' });
  app.bookmarks.remove(0x6000n);

  const incomingSnapshot = {
    version: 1,
    binaryKey: 'bin2|0|arm64',
    updatedAt: Date.now() - 1000,
    notes: {
      names: { '4096': 'stale_name', '8192': 'deleted_name', '12288': 'surviving_name' },
      comments: {},
      types: { '0x3000': 'stale_deleted_type', '0x4000': 'stale_type', '0x7000': 'restored_type' },
      vars: {},
    },
    bookmarks: [
      { addr: '0x5000', note: 'stale_bm' },
      { addr: '0x6000', note: 'deleted_bm' },
      { addr: '0x8000', note: 'restored_bm' },
    ],
    tombstones: { names: [], comments: [], types: [], vars: [], bookmarks: [] },
    bookmarksCleared: false,
    v2Delta: null,
    meta: null,
  };

  const res = sp.applySessionSnapshot(incomingSnapshot);
  assert.equal(res.restored, true);
  assert.equal(app.notes.names.get('4096'), 'fresh_local_name', 'local edit must win');
  assert.equal(app.notes.names.has('8192'), false, 'locally deleted name must not resurrect');
  assert.equal(app.notes.names.get('12288'), 'surviving_name');
  assert.equal(app.notes.types.has('0x3000'), false, 'deleted type via hex:type-changed must not resurrect');
  assert.equal(app.notes.types.get('0x4000'), 'uint64_t', 'locally edited type must win');
  assert.equal(app.notes.types.get('0x7000'), 'restored_type');
  assert.equal(app.bookmarks.get(0x5000n)?.note, 'updated');
  assert.equal(app.bookmarks.has(0x6000n), false, 'removed bookmark must not resurrect');
  assert.equal(app.bookmarks.get(0x8000n)?.note, 'restored_bm');

  // BookmarkStore clear prevents restoring any older bookmarks
  app.bookmarks.clear();
  const clearRes = sp.applySessionSnapshot({
    ...incomingSnapshot,
    notes: { names: {}, comments: {}, types: {}, vars: {} },
  });
  assert.equal(clearRes.counts.bookmarks, 0);
  assert.equal(app.bookmarks.count, 0);

  sp.dispose();
});

test('EMPTY_NOTES defers restore until hex:notes-attached fires with a real NoteStore', () => {
  const bus = createEventBus();
  const restoredEvents = [];
  bus.addEventListener('hex:session-restored', (ev) => restoredEvents.push(ev.detail));

  const app = makeMockApp({ notes: EMPTY_NOTES });
  const sp = new HexDbSessionPersistence({ app, eventTarget: bus });
  sp.attachBinary('deferred|0|arm64');

  const snapshot = {
    version: 1,
    binaryKey: 'deferred|0|arm64',
    updatedAt: Date.now(),
    notes: { names: { '4096': 'late_restored_fn' }, comments: {}, types: {}, vars: {} },
    bookmarks: [],
    tombstones: { names: [], comments: [], types: [], vars: [], bookmarks: [] },
    bookmarksCleared: false,
    v2Delta: null,
    meta: null,
  };

  const firstRes = sp.applySessionSnapshot(snapshot);
  assert.equal(firstRes.deferred, true);
  assert.equal(firstRes.restored, false);
  assert.equal(restoredEvents.length, 0);

  // Attach real NoteStore and dispatch hex:notes-attached
  app.notes = new NoteStore('deferred-real', [], { storage: null, enableSync: false });
  bus.dispatchEvent({ type: 'hex:notes-attached', detail: { sliceIndex: 0 } });

  assert.equal(app.notes.names.get('4096'), 'late_restored_fn');
  assert.equal(restoredEvents.length, 1);
  assert.equal(restoredEvents[0].counts.renames, 1);
  sp.dispose();
});

test('encodeSessionSnapshot enforces 512 KiB cap (trims meta first, rejects oversized payloads) and decodeSessionSnapshot rejects corrupt input', () => {
  const bigMeta = { blob: 'x'.repeat(2000) };
  const smallSnap = {
    version: 1,
    binaryKey: 'cap|0|',
    updatedAt: 1,
    notes: { names: { '4096': 'fn' }, comments: {}, types: {}, vars: {} },
    bookmarks: [],
    tombstones: { names: [], comments: [], types: [], vars: [], bookmarks: [] },
    bookmarksCleared: false,
    v2Delta: null,
    meta: bigMeta,
  };

  const trimmed = encodeSessionSnapshot(smallSnap, { maxBytes: 512 });
  assert.equal(trimmed.ok, true);
  assert.equal(trimmed.trimmedMeta, true);
  assert.ok(trimmed.bytes.byteLength <= 512);
  assert.equal(decodeSessionSnapshot(trimmed.bytes).meta, null);

  const tooBig = encodeSessionSnapshot(smallSnap, { maxBytes: 32 });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.reason, 'payload_too_large');

  assert.equal(decodeSessionSnapshot(null), null);
  assert.equal(decodeSessionSnapshot(new Uint8Array([0xff, 0x00, 0x7b])), null);
  assert.equal(decodeSessionSnapshot(new TextEncoder().encode(JSON.stringify({ version: 99 }))), null);
});

test('V6Workbench lazy hexdb init, open({ binaryKey }), lifecycle chain ordering, ownership on detach/dispose, and v2Delta persistence', async () => {
  const ops = [];
  const store = new Map();
  let created = 0;

  const makeTrackedClient = () => {
    created++;
    return {
      async open(opts) {
        ops.push(['open', opts]);
      },
      async get(shard, key) {
        ops.push(['get', shard, key]);
        return store.get(`${shard}:${key}`) ?? null;
      },
      async put(shard, key, val) {
        ops.push(['put', shard, key, val.byteLength]);
        store.set(`${shard}:${key}`, val);
      },
      async close() {
        ops.push(['close']);
      },
      async dispose() {
        ops.push(['dispose']);
      },
    };
  };

  const bus = createEventBus();
  const app = makeMockApp();
  const wb = new V6Workbench(app, {
    hexdbFactory: makeTrackedClient,
    sessionPersistDebounceMs: 15,
    sessionEventTarget: bus,
  });

  // Lazy constructor contract
  assert.equal(wb.hexdb, null);
  assert.equal(wb._ownsHexdb, true);
  assert.equal(wb._disposed, false);
  assert.equal(created, 0);

  wb.onBinaryReady({ sha256: 'shaA', sliceIndex: 0, uuid: 'u1' });
  assert.equal(created, 0, 'hexdb must not be created synchronously on onBinaryReady');

  await waitMs(25);
  assert.equal(created, 1);
  assert.deepEqual(ops[0], ['open', { binaryKey: 'shaA|0|u1' }]);
  assert.equal(ops[1][0], 'get');
  assert.equal(ops[1][1], SESSION_SHARD);

  // Same binaryKey re-invocation must NOT close/reopen
  const opCountBeforeSame = ops.length;
  wb.onBinaryReady({ sha256: 'shaA', sliceIndex: 0, uuid: 'u1' });
  await waitMs(25);
  assert.equal(ops.length, opCountBeforeSame, 'same binaryKey should not reopen hexdb');

  // importV2DeltaFields triggers debounced save
  wb.importV2DeltaFields({
    displayHints: { cleanView: { hideTypedefPrelude: true } },
    pinnedMasks: { '0x1000': 1 },
    manualSegments: [],
    funcChunks: [],
    customAbis: [],
    stackSlotOverrides: [],
    shiftedPtrs: [],
  });
  await waitMs(40);
  assert.ok(ops.some((o) => o[0] === 'put' && o[1] === SESSION_SHARD));

  // detach preserves hexdb reference and calls close()
  wb.detach();
  await wb._hexdbLifecycleChain;
  assert.notEqual(wb.hexdb, null, 'detach must preserve hexdb reference');
  assert.equal(ops[ops.length - 1][0], 'close');

  // Reopen after detach works
  wb.onBinaryReady({ sha256: 'shaB', sliceIndex: 1, uuid: 'u2' });
  await waitMs(25);
  assert.ok(ops.some((o) => o[0] === 'open' && o[1]?.binaryKey === 'shaB|1|u2'));

  // dispose calls close() then dispose() in order and nulls hexdb (since _ownsHexdb === true)
  const beforeDisposeLen = ops.length;
  wb.dispose();
  await wb._hexdbLifecycleChain;
  assert.equal(wb._disposed, true);
  assert.equal(wb.hexdb, null);
  const disposeTail = ops.slice(beforeDisposeLen).map((o) => o[0]);
  assert.deepEqual(disposeTail, ['close', 'dispose']);

  // onBinaryReady after dispose is a safe no-op
  wb.onBinaryReady({ sha256: 'shaC', sliceIndex: 0, uuid: 'u3' });
  await waitMs(25);
  assert.equal(wb.hexdb, null);

  // External injected hexdb (_ownsHexdb === false): dispose closes but must NOT dispose external client
  const extOps = [];
  const extClient = {
    async open(o) { extOps.push(['open', o]); },
    async get() { return null; },
    async close() { extOps.push(['close']); },
    async dispose() { extOps.push(['dispose']); },
  };
  const wbExt = new V6Workbench(null, { hexdb: extClient, sessionEventTarget: bus });
  assert.equal(wbExt._ownsHexdb, false);
  wbExt.onBinaryReady({ sha256: 'ext1', sliceIndex: 0 });
  await waitMs(25);
  wbExt.dispose();
  await wbExt._hexdbLifecycleChain;
  assert.equal(wbExt.hexdb, extClient);
  assert.equal(extOps.some((o) => o[0] === 'close'), true);
  assert.equal(extOps.some((o) => o[0] === 'dispose'), false, 'injected hexdb must not be disposed by V6Workbench');

  // dispose() when hexdb === null is safe
  const wbNull = new V6Workbench(null, { sessionEventTarget: bus });
  wbNull.dispose();
  assert.equal(wbNull._disposed, true);
  assert.equal(wbNull.hexdb, null);
});

test('SessionPersistenceController skips v2Delta restore when local v2Delta was already mutated before late hydration', () => {
  const notes = new NoteStore('v2-dirty-test', [], { storage: null, enableSync: false });
  let currentV2 = { version: 2, userTypes: [{ id: 'local_t', name: 'LocalStruct' }], functionSignatures: [] };
  let importCalls = 0;

  const sp = new HexDbSessionPersistence({
    app: { notes },
    getHexdb: () => null,
    exportV2Delta: () => currentV2,
    importV2Delta: (merged) => {
      importCalls++;
      currentV2 = merged;
    },
  });
  sp.attachBinary('v2dirty|0|arm64');
  // Local edit happens before late hydration arrives
  sp.notifyDeltaChanged();

  const snapshot = {
    version: 1,
    binaryKey: 'v2dirty|0|arm64',
    updatedAt: Date.now(),
    notes: { names: { '4096': 'restored_fn' }, comments: {}, types: {}, vars: {} },
    bookmarks: [],
    tombstones: { names: [], comments: [], types: [], vars: [], bookmarks: [] },
    bookmarksCleared: false,
    v2Delta: { version: 2, userTypes: [{ id: 'stale_t', name: 'StaleStruct' }], functionSignatures: [] },
    meta: null,
  };

  const res = sp.applySessionSnapshot(snapshot);
  assert.equal(res.restored, true);
  assert.equal(res.counts.renames, 1);
  assert.equal(res.counts.v2Delta, 0, 'v2Delta must not be restored when _localDirtyV2Delta is true');
  assert.equal(importCalls, 0);
  assert.deepEqual(currentV2.userTypes.map((t) => t.name), ['LocalStruct']);
  sp.dispose();
});

test('HexDbSessionPersistence restores _dirtyPending when flush fails or hexdb is unavailable', async () => {
  const notes = makeConfirmedPrimaryNotes('flush-fail-test');
  let failPut = false;
  let client = null;
  const sp = new HexDbSessionPersistence({
    app: { notes },
    getHexdb: () => client,
  });
  sp.attachBinary('flushfail|0|arm64');
  notes.setName(0x1000n, 'unsaved_fn');
  assert.equal(sp.hasPendingSave(), true);

  // 1. hexdb unavailable -> _dirtyPending must stay true
  const res1 = await sp.flush();
  assert.equal(res1.ok, false);
  assert.equal(res1.reason, 'hexdb_unavailable');
  assert.equal(sp.hasPendingSave(), true, 'hasPendingSave must stay true after hexdb_unavailable');

  // 2. client.put throws -> _dirtyPending must stay true
  failPut = true;
  client = {
    async put() {
      if (failPut) throw new Error('disk full');
    },
  };
  await assert.rejects(() => sp.flush(), /disk full/);
  assert.equal(sp.hasPendingSave(), true, 'hasPendingSave must stay true after put failure');

  // 3. subsequent flush succeeds -> _dirtyPending clears
  failPut = false;
  const res3 = await sp.flush();
  assert.equal(res3.ok, true);
  assert.equal(sp.hasPendingSave(), false);
  sp.dispose();
});

test('captureSnapshot excludes live bookmarks from decimal tombstones.bookmarks', () => {
  const notes = new NoteStore('bm-tomb-test', [], { storage: null, enableSync: false });
  const bookmarks = new BookmarkStore();
  bookmarks.toggle(0x1000n, { name: 'BossEntry', note: 'important' });
  const sp = new HexDbSessionPersistence({
    app: { notes, bookmarks },
    getHexdb: () => null,
  });
  sp.attachBinary('bmtomb|0|arm64');
  // Simulate a stale decimal tombstone for 0x1000 (4096) carried over from an older snapshot
  sp.applySessionSnapshot({
    version: 1,
    binaryKey: 'bmtomb|0|arm64',
    updatedAt: Date.now(),
    notes: { names: {}, comments: {}, types: {}, vars: {} },
    bookmarks: [],
    tombstones: { names: [], comments: [], types: [], vars: [], bookmarks: ['4096', '8192'] },
    bookmarksCleared: false,
    v2Delta: null,
    meta: null,
  });

  const snap = sp.captureSnapshot();
  assert.equal(snap.bookmarks.length, 1);
  assert.equal(snap.bookmarks[0].addr, '0x1000');
  assert.equal(snap.tombstones.bookmarks.includes('4096'), false, 'live bookmark decimal key 4096 must be excluded from tombstones');
  assert.equal(snap.tombstones.bookmarks.includes('8192'), true, 'non-live bookmark decimal key 8192 must remain tombstoned');
  sp.dispose();
});

for (const mode of ['dispose', 'replace', 'flush']) {
  test(`#9993: pending ${mode} saves belong to the attached document, not replacement stores`, async (t) => {
    const app = makeMockApp({ notes: makeConfirmedPrimaryNotes('test-bin') });
    const bus = createEventBus();
    const sp = new HexDbSessionPersistence({ app, eventTarget: bus });
    t.after(() => sp.dispose());
    const key = 'apple|0|';
    sp.attachBinary(key);
    app.notes.setName(16n, 'pear', { save: false });
    app.notes.setComment(32n, 'ripe', { save: false });
    app.bookmarks.toggle(64n, { name: 'basket' });
    app.notes.dispose();
    const other = makeMockApp({ notes: makeConfirmedPrimaryNotes('other-test-bin') });
    other.notes.setName(16n, 'orange', { save: false });
    other.bookmarks.toggle(64n, { name: 'crate' });
    app.notes = mode === 'dispose' ? EMPTY_NOTES : other.notes;
    app.bookmarks = other.bookmarks;
    assert.equal(sp.hasPendingSave(), true);

    let payload;
    if (mode === 'flush') {
      await sp.flush({ hexdb: { async put(shard, storageKey, bytes) {
        payload = { shard, key: storageKey, bytes };
      } } });
    } else {
      payload = sp.takePendingSavePayload();
    }
    assert.equal(payload.key, sessionStorageKey(key));
    assert.equal(payload.shard, SESSION_SHARD);
    const saved = decodeSessionSnapshot(payload.bytes);
    assert.equal(saved.binaryKey, key);
    assert.deepEqual(saved.notes.names, { 16: 'pear' });
    assert.deepEqual(saved.notes.comments, { 32: 'ripe' });
    assert.deepEqual(saved.bookmarks.map(b => b.name), ['basket']);
    assert.equal(sp.hasPendingSave(), false);

    sp.detachBinary();
    sp.attachBinary('orange|0|');
    app.notes = other.notes;
    bus.dispatchEvent({ type: 'hex:notes-attached' });
    app.notes.setComment(32n, 'sweet', { save: false });
    const replacement = decodeSessionSnapshot(sp.takePendingSavePayload().bytes);
    assert.equal(replacement.binaryKey, 'orange|0|');
    assert.deepEqual(replacement.notes.names, { 16: 'orange' });
    assert.deepEqual(replacement.notes.comments, { 32: 'sweet' });
    assert.deepEqual(replacement.bookmarks.map(b => b.name), ['crate']);
  });
}

test('#9993: pending saves accept plain note stores but do not borrow notes before attachment', (t) => {
  const app = makeMockApp({ notes: EMPTY_NOTES });
  const bus = createEventBus();
  const sp = new HexDbSessionPersistence({ app, eventTarget: bus });
  t.after(() => sp.dispose());
  sp.attachBinary('empty|0|');
  app.bookmarks.toggle(64n, { name: 'basket' });
  app.notes = { names: new Map([['16', 'pear']]) };
  assert.deepEqual(decodeSessionSnapshot(sp.takePendingSavePayload().bytes).notes.names, {});
  bus.dispatchEvent({ type: 'hex:notes-attached' });
  app.bookmarks.toggle(80n, { name: 'box' });
  app.notes = EMPTY_NOTES;
  assert.deepEqual(decodeSessionSnapshot(sp.takePendingSavePayload().bytes).notes.names, { 16: 'pear' });
});

for (const mode of ['switch', 'dispose', 'reattach', 'newer-edit', 'queued-twice', 'started']) {
  test(`#9993: ${mode} transfers unstarted saves exactly once before closing the old document`, async (t) => {
    const app = makeMockApp();
    const calls = [];
    let finishPut;
    const client = {
      async open() {},
      async get() { return null; },
      async put(shard, key, bytes) {
        const saved = decodeSessionSnapshot(bytes);
        calls.push([shard, key, saved.binaryKey, saved.notes.names['16']]);
        if (mode === 'started') await new Promise(resolve => { finishPut = resolve; });
      },
      async close() { calls.push('close'); },
    };
    const wb = new V6Workbench(app, { hexdb: client, sessionEventTarget: createEventBus() });
    t.after(() => { finishPut?.(); wb.dispose(); });
    const fp = { sha256: 'apple', sliceIndex: 0 };
    wb.onBinaryReady(fp);
    await waitMs(0);
    await wb._hexdbLifecycleChain;
    assert.equal(wb._hexdbOpenedKey, 'apple|0|');

    app.notes.setName(16n, 'pear', { save: false });
    const pending = [wb.flushSessionPersistence()];
    if (mode === 'newer-edit' || mode === 'queued-twice') app.notes.setName(16n, 'plum', { save: false });
    if (mode === 'queued-twice') pending.push(wb.flushSessionPersistence());
    if (mode === 'started') {
      await waitMs(0);
      assert.equal(calls.length, 1);
    }
    if (mode === 'switch') wb.onBinaryReady({ sha256: 'orange', sliceIndex: 0 });
    else if (mode === 'dispose') wb.dispose();
    else wb.detach();
    if (mode === 'reattach') wb.onBinaryReady(fp);
    finishPut?.();
    const results = await Promise.all(pending);
    await waitMs(0);
    await wb._hexdbLifecycleChain;
    const latest = mode === 'newer-edit' || mode === 'queued-twice' ? 'plum' : 'pear';
    assert.deepEqual(calls, [[SESSION_SHARD, sessionStorageKey('apple|0|'), 'apple|0|', latest], 'close']);
    for (const result of results) {
      if (mode === 'started') assert.equal(result.ok, true);
      else assert.equal(result.reason, 'stale_binary');
    }
  });
}

test('#9993: newer oversize edits do not erase an already queued encodable save', async (t) => {
  const app = makeMockApp();
  const saved = [];
  const client = {
    async open() {}, async get() { return null; }, async close() {},
    async put(_shard, _key, bytes) { saved.push(decodeSessionSnapshot(bytes)); },
  };
  const wb = new V6Workbench(app, { hexdb: client, sessionPersistMaxBytes: 1024, sessionEventTarget: createEventBus() });
  t.after(() => wb.dispose());
  wb.onBinaryReady({ sha256: 'fruit' });
  await waitMs(0);
  await wb._hexdbLifecycleChain;
  app.notes.setName(16n, 'pear', { save: false });
  const pending = wb.flushSessionPersistence();
  app.notes.setComment(32n, 'x'.repeat(2000), { save: false });
  wb.detach();
  await pending;
  await wb._hexdbLifecycleChain;
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].notes.names, { 16: 'pear' });
  assert.deepEqual(saved[0].notes.comments, {});
});

test('#9993: immediate saves open the owning document and same-key returns restore fresh stores', async (t) => {
  const db = new Map();
  let owner = null;
  const writes = [];
  const bookmark = n => n + '-bookmark';
  const app = makeMockApp();
  const client = {
    async open({ binaryKey }) { owner = binaryKey; },
    async get(_shard, key) { return db.get(owner + ':' + key); },
    async put(_shard, key, bytes) {
      const saved = decodeSessionSnapshot(bytes);
      writes.push([owner, saved.binaryKey, saved.notes.names['16']]);
      db.set(owner + ':' + key, bytes);
    },
    async close() { owner = null; },
  };
  let created = 0;
  const wb = new V6Workbench(app, { hexdbFactory: () => { created++; return client; }, sessionEventTarget: createEventBus() });
  t.after(() => wb.dispose());
  const select = name => {
    Object.assign(app, makeMockApp());
    wb.onBinaryReady({ sha256: name, sliceIndex: 0 });
  };
  const edit = name => {
    app.notes.setName(16n, name, { save: false });
    app.bookmarks.toggle(64n, { name: bookmark(name) });
  };
  select('apple');
  edit('pear');
  assert.equal(created, 0);
  assert.equal((await wb.flushSessionPersistence()).ok, true);
  select('orange');
  select('apple');
  await waitMs(0);
  await wb._hexdbLifecycleChain;
  assert.equal(app.notes.nameOf(16n), 'pear');
  assert.equal(app.bookmarks.get(64n).name, bookmark('pear'));
  select('orange');
  edit('navel');
  assert.equal((await wb.flushSessionPersistence()).ok, true);
  select('berry');
  edit('strawberry');
  select('grape');
  edit('muscat');
  wb.dispose();
  await wb._hexdbLifecycleChain;
  assert.deepEqual(writes, [
    ['apple|0|', 'apple|0|', 'pear'], ['orange|0|', 'orange|0|', 'navel'],
    ['berry|0|', 'berry|0|', 'strawberry'], ['grape|0|', 'grape|0|', 'muscat'],
  ]);
});

for (const mode of ['switch', 'clear', 'deferred', 'failed-read']) {
  test(`#9993: ${mode} preserves unrelated edits when a save precedes the first restore`, async (t) => {
    const key = 'apple|0|';
    const app = makeMockApp({ notes: mode === 'deferred' ? EMPTY_NOTES : null });
    const prior = {
      version: 1, binaryKey: key, updatedAt: 123,
      notes: { names: { 16: 'pear' }, comments: { 32: 'ripe' }, types: {}, vars: {} },
      bookmarks: [{ addr: '0x40', name: 'basket' }],
      tombstones: { names: ['128'], comments: [], types: [], vars: [], bookmarks: [] },
      bookmarksCleared: false, v2Delta: null, meta: null,
    };
    let bytes = encodeSessionSnapshot(prior).bytes;
    let fail = mode === 'failed-read';
    const client = {
      async open() {}, async close() {},
      async get(_shard, storageKey) {
        if (fail) { fail = false; throw new Error('temporary read failure'); }
        return storageKey === sessionStorageKey(key) ? bytes : null;
      },
      async put(_shard, storageKey, value) {
        assert.equal(storageKey, sessionStorageKey(key));
        bytes = value;
      },
    };
    const wb = new V6Workbench(app, { hexdb: client, sessionEventTarget: createEventBus() });
    t.after(() => wb.dispose());
    wb.onBinaryReady({ sha256: 'apple', sliceIndex: 0 });
    if (mode === 'deferred' || mode === 'failed-read') {
      await waitMs(0);
      await wb._hexdbLifecycleChain;
    }
    if (mode === 'clear') {
      app.bookmarks.toggle(42n, { name: 'temporary' });
      app.bookmarks.clear();
    }
    if (mode !== 'deferred') app.notes.setName(17n, 'kiwi', { save: false });
    app.bookmarks.toggle(65n, { name: 'box' });
    if (mode === 'deferred' || mode === 'failed-read') assert.equal((await wb.flushSessionPersistence()).ok, true);
    else wb.onBinaryReady({ sha256: 'orange' });
    await wb._hexdbLifecycleChain;
    const saved = decodeSessionSnapshot(bytes);
    assert.equal(saved.notes.names['16'], 'pear');
    assert.equal(saved.notes.comments['32'], 'ripe');
    if (mode !== 'deferred') assert.equal(saved.notes.names['17'], 'kiwi');
    assert.deepEqual(saved.tombstones.names, ['128']);
    assert.deepEqual(saved.bookmarks.map(b => b.name).sort(), mode === 'clear' ? ['box'] : ['basket', 'box']);
  });
}

for (const mode of ['double-flush', 'oversize', 'other-key']) {
  test(`#9993: a cold ${mode} save preserves the last valid document and its notes`, async (t) => {
    const app = makeMockApp();
    let bytes = encodeSessionSnapshot({
      version: 1, binaryKey: mode === 'other-key' ? 'orange|0|' : 'apple|0|',
      notes: { names: { 16: 'pear' }, comments: { 32: 'ripe' }, types: {}, vars: {} },
      bookmarks: [{ addr: '0x40', name: 'basket' }],
    }).bytes;
    const original = bytes;
    const writes = [];
    let release;
    const client = {
      async open() {}, async close() {}, async get() { return bytes; },
      async put(_shard, _key, value) {
        writes.push(decodeSessionSnapshot(value).notes.names);
        if (mode === 'double-flush' && writes.length === 1) {
          await new Promise(resolve => { release = resolve; });
        }
        bytes = value;
      },
    };
    const wb = new V6Workbench(app, {
      hexdb: client, sessionPersistMaxBytes: 1024, sessionEventTarget: createEventBus(),
    });
    t.after(() => { release?.(); wb.dispose(); });
    wb.onBinaryReady({ sha256: 'apple', sliceIndex: 0 });
    app.notes.setName(17n, 'kiwi', { save: false });
    const first = wb.flushSessionPersistence();
    if (mode === 'double-flush') {
      app.notes.setName(18n, 'plum', { save: false });
      const second = wb.flushSessionPersistence();
      await waitMs(0);
      assert.equal(writes.length, 1);
      wb.detach();
      release();
      assert.equal((await second).reason, 'stale_binary');
    } else if (mode === 'oversize') {
      app.notes.setComment(33n, 'x'.repeat(2000), { save: false });
    }
    const result = await first;
    if (mode === 'other-key') {
      assert.equal(result.ok, false);
      wb.detach();
      await wb._hexdbLifecycleChain;
      assert.equal(bytes, original);
      assert.equal(writes.length, 0);
      return;
    }
    assert.equal(result.ok, true);
    await wb._hexdbLifecycleChain;
    assert.deepEqual(writes[0], { 16: 'pear', 17: 'kiwi' });
    const saved = decodeSessionSnapshot(bytes);
    assert.deepEqual(saved.notes.comments, { 32: 'ripe' });
    assert.equal(saved.bookmarks[0].name, 'basket');
    if (mode === 'double-flush') {
      assert.deepEqual(saved.notes.names, { 16: 'pear', 17: 'kiwi', 18: 'plum' });
    } else {
      assert.equal(wb.sessionPersistence.hasPendingSave(), true);
    }
  });
}

test('REG-EPHEMERAL-NOTES: the workbench must not restore or save a tab-only session', async () => {
  const app = makeMockApp({ notes: new NoteStore('temporary', [], { memoryOnly: true }) });
  app._isEphemeralMode = () => true;
  let opens = 0;
  const wb = new V6Workbench(app, {
    hexdbFactory() { opens++; return null; },
    sessionEventTarget: createEventBus(),
  });
  try {
    wb.onBinaryReady({ sha256: 'sample', sliceIndex: 0 });
    await waitMs(0);
    await wb._hexdbLifecycleChain;
    app.notes.setComment(16n, 'private');
    app.bookmarks.toggle(16n);
    assert.equal(wb.sessionPersistence.hasPendingSave(), false);
    await wb.flushSessionPersistence();
    wb.onBinaryReady({ sha256: 'another', sliceIndex: 0 });
  } finally {
    wb.dispose();
    await wb._hexdbLifecycleChain;
  }
  assert.equal(opens, 0);
});

test('#2622: detaching while the session backend loads never creates a stale worker', async (t) => {
  let workers = 0;
  const wb = new V6Workbench(makeMockApp(), {
    hexdbWorkerFactory() { workers++; return null; },
    sessionEventTarget: createEventBus(),
  });
  t.after(() => wb.dispose());
  wb.onBinaryReady({ sha256: 'detached', sliceIndex: 0 });
  const pending = wb._activateSession(wb._binaryKey, wb._hexdbOpGen);
  wb.detach();
  await pending;
  assert.equal(typeof wb._hexdbFactory, 'function');
  assert.equal(workers, 0);
  assert.equal(wb.hexdb, null);
});

test('REG-BOOKMARK-FOLDER: one session mirror write restores forked membership and notes', () => {
  const source = makeMockApp(), fresh = makeMockApp(), key = 'folders|0|arm64';
  const a = new HexDbSessionPersistence({ app: source, eventTarget: createEventBus() });
  const b = new HexDbSessionPersistence({ app: fresh, eventTarget: createEventBus() });
  a.attachBinary(key); b.attachBinary(key);
  try {
    for (const addr of [1n, 2n]) source.bookmarks.toggle(addr, { note: 'review note', tag: 'manual', folder: '旧' });
    source.bookmarks.renameFolder('旧', '新');
    const snapshot = decodeSessionSnapshot(encodeSessionSnapshot(a.captureSnapshot()).bytes);
    assert.equal(b.applySessionSnapshot(snapshot).counts.bookmarks, 2);
    assert.deepEqual(fresh.bookmarks.list(), source.bookmarks.list());
    assert.equal(fresh.bookmarks.get(1n).folder, '新');
    fresh.bookmarks.renameFolder('新', '');
    b.applySessionSnapshot(snapshot);
    assert.equal(fresh.bookmarks.get(2n).folder, undefined, 'stale session cannot restore removed membership');
    assert.equal(fresh.bookmarks.get(1n).note, 'review note');
  } finally { a.dispose(); b.dispose(); }
});

// REG-COMMENT-COMMIT-CAPTURE (#10285): a slow primary may outlive both
// backup timers. The first backup sees the old text and the next must see
// the committed value without another user edit.
for (const mode of ['point','snapshot']) {
  test('primary '+mode+' receipt reschedules automatic comment backups',async()=>{
    const binaryKey='comment-receipt-'+mode;
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    const idb={
      loadStore:async()=>({found:true,entries:{comments:new Map([['1','old']])},
        meta:{revision:1,structs:[]},commentRevisions:new Map([['1',1]])}),
      putDelta:()=>gate,replaceStore:()=>gate,
    };
    const notes=new NoteStore(binaryKey,[],{idb,storage:null,enableSync:false});
    await notes.hydrateFromIdb();
    const captures=[];
    notes.setOnChange(ev=>{
      if(!ev.remote)captures.push(notes.persistenceEntries('comments').get('1'));
    });
    const client=new HexDbClient({hostOptions:{env:{}}});
    await client.open({binaryKey});
    const session=new HexDbSessionPersistence({
      app:makeMockApp({notes}),getHexdb:()=>client,debounceMs:60000,eventTarget:createEventBus(),
    });
    session.attachBinary(binaryKey);
    try{
      notes.setComment(1n,'committed',{save:mode==='point'});
      if(mode==='snapshot')notes.save();
      assert.equal((await session.flush()).ok,true);
      assert.equal(session.hasPendingSave(),false);
      const text=async()=>decodeSessionSnapshot(await client.get(SESSION_SHARD,sessionStorageKey(binaryKey))).notes.comments['1'];
      assert.equal(await text(),'old');
      assert.equal(captures.at(-1),'old');
      release({revision:2,commentFenceRevision:0,commentKeys:['1']});
      await notes.flush();
      assert.equal(captures.at(-1),'committed');
      assert.equal(session.hasPendingSave(),true);
      assert.equal((await session.flush()).ok,true);
      assert.equal(await text(),'committed');
    }finally{session.dispose();notes.dispose();await client.close();}
  });
}
