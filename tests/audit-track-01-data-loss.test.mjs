import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HexDbIdbBackend,
  IDB_STORE_SHARDS,
  IDB_STORE_WAL,
  IDB_STORE_META,
} from '../js/cache/hexdb/hexdb-idb.js';
import {
  HexDbSessionPersistence,
  SESSION_SHARD,
  MAX_SESSION_BYTES,
  sessionStorageKey,
  encodeSessionSnapshot,
  decodeSessionSnapshot,
} from '../js/cache/hexdb/session-persistence.js';
import { NoteStore } from '../js/names.js';

const ENC = new TextEncoder();
const DEC = new TextDecoder();

function createEventBus() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const set = listeners.get(ev?.type);
      if (!set) return;
      for (const fn of [...set]) fn(ev);
    },
  };
}

function makeQuotaError(msg = 'QuotaExceededError: storage full') {
  const err = new Error(msg);
  err.name = 'QuotaExceededError';
  err.code = 22;
  return err;
}

function createMockIndexedDB() {
  const stores = {
    [IDB_STORE_SHARDS]: new Map(),
    [IDB_STORE_WAL]: new Map(),
    [IDB_STORE_META]: new Map(),
  };
  let failWalPutCount = 0;
  let failCheckpointCount = 0;

  const makeStoreHandle = (storeName, tx, storeSet) => {
    const map = stores[storeName];
    const keyField = storeName === IDB_STORE_SHARDS ? 'id' : 'binaryKey';
    const isCheckpointTx = storeSet.has(IDB_STORE_SHARDS) && storeSet.has(IDB_STORE_WAL) && storeSet.has(IDB_STORE_META);
    return {
      indexNames: { contains: () => false },
      createIndex() {},
      get(key) {
        const req = { result: map.get(key) ?? null, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onsuccess?.({ target: req }));
        return req;
      },
      getAll() {
        const req = { result: [...map.values()], error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onsuccess?.({ target: req }));
        return req;
      },
      put(value) {
        if (storeName === IDB_STORE_WAL && !isCheckpointTx && failWalPutCount > 0) {
          failWalPutCount -= 1;
          tx._fail(makeQuotaError('QuotaExceededError: WAL write exceeded quota'));
          return;
        }
        if (storeName === IDB_STORE_WAL && isCheckpointTx && failCheckpointCount > 0) {
          failCheckpointCount -= 1;
          tx._fail(makeQuotaError('QuotaExceededError: checkpoint exceeded quota'));
          return;
        }
        tx._stage(() => map.set(value[keyField], value));
      },
      delete(key) {
        tx._stage(() => map.delete(key));
      },
    };
  };

  const factory = {
    open(_name, _version) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      const db = {
        objectStoreNames: { contains: (n) => Object.hasOwn(stores, n) },
        createObjectStore(n) { return stores[n]; },
        close() {},
        transaction(storeNames) {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          const storeSet = new Set(names);
          const staged = [];
          let failed = null;
          let finalized = false;
          const tx = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            _stage(fn) { staged.push(fn); },
            _fail(err) { if (!failed) failed = err; },
            objectStore(name) { return makeStoreHandle(name, tx, storeSet); },
          };
          queueMicrotask(() => {
            if (finalized) return;
            finalized = true;
            if (failed) {
              tx.error = failed;
              tx.onerror?.({ target: tx });
              tx.onabort?.({ target: tx });
            } else {
              for (const fn of staged) fn();
              tx.oncomplete?.({ target: tx });
            }
          });
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return {
    factory,
    stores,
    setFailWalPutCount(n) { failWalPutCount = n; },
    setFailCheckpointCount(n) { failCheckpointCount = n; },
  };
}

// =============================================================================
// Part A: hexdb-idb.js — Quota eviction protection for persistent data & WAL
// =============================================================================

test('T01-IDB-1: _evictOldestEntries protects session_state, delta_wal, wal, and persistent user data shards', async () => {
  const mock = createMockIndexedDB();
  const db = new HexDbIdbBackend({ indexedDB: mock.factory, binaryKey: 'bin-t01-1' });
  await db.open();

  // Put persistent entries FIRST so they are the oldest in LRU order!
  await db.put('session_state', 'session:v1:bin-t01-1', ENC.encode('user-session-json'));
  await db.put('delta_wal', 'wal-entry-1', ENC.encode('wal-payload'));
  await db.put('wal', 'wal-shard-1', ENC.encode('wal-shard-payload'));
  await db.put('user_notes', 'note-1', ENC.encode('user-note'));
  await db.put('bookmarks', 'bm-1', ENC.encode('bookmark-data'));
  // Then put regenerable cache entries (newer in LRU order!)
  await db.put('func_table', 'fn_0x1000', ENC.encode('cached-func-1'));
  await db.put('xref_code', 'xr_0x2000', ENC.encode('cached-xref-1'));
  await db.checkpoint();

  // Evict 2 entries under quota pressure — MUST skip all persistent/WAL shards and evict func_table + xref_code
  const evicted = await db._evictOldestEntries(2);
  assert.equal(evicted, 2, 'must evict the 2 regenerable cache entries');

  assert.equal(DEC.decode(await db.get('session_state', 'session:v1:bin-t01-1')), 'user-session-json', 'session_state must never be evicted');
  assert.equal(DEC.decode(await db.get('delta_wal', 'wal-entry-1')), 'wal-payload', 'delta_wal must never be evicted');
  assert.equal(DEC.decode(await db.get('wal', 'wal-shard-1')), 'wal-shard-payload', 'wal must never be evicted');
  assert.equal(DEC.decode(await db.get('user_notes', 'note-1')), 'user-note', 'user_notes must never be evicted');
  assert.equal(DEC.decode(await db.get('bookmarks', 'bm-1')), 'bookmark-data', 'bookmarks must never be evicted');

  assert.equal(await db.get('func_table', 'fn_0x1000'), null, 'regenerable func_table entry should be evicted');
  assert.equal(await db.get('xref_code', 'xr_0x2000'), null, 'regenerable xref_code entry should be evicted');

  // Verify IDB stores still hold all persistent entries and WAL
  assert.equal(mock.stores[IDB_STORE_SHARDS].has(db._recordKey('session_state', 'session:v1:bin-t01-1')), true);
  assert.equal(mock.stores[IDB_STORE_SHARDS].has(db._recordKey('delta_wal', 'wal-entry-1')), true);
  assert.equal(mock.stores[IDB_STORE_WAL].has('bin-t01-1'), true);
  await db.close();
});

test('T01-IDB-2: _withQuotaRetry preserves all persistent data and WAL and fails explicitly when only protected entries remain', async () => {
  const mock = createMockIndexedDB();
  const db = new HexDbIdbBackend({
    indexedDB: mock.factory,
    binaryKey: 'bin-t01-2',
    protectedShards: ['custom_user_shard'],
  });
  await db.open();

  await db.put('session_state', 'session:v1:bin-t01-2', ENC.encode('precious-session'));
  await db.put('delta_wal', 'w1', ENC.encode('precious-wal'));
  await db.put('custom_user_shard', 'u1', ENC.encode('precious-custom'));
  await db.checkpoint();

  const walBefore = mock.stores[IDB_STORE_WAL].get('bin-t01-2');
  mock.setFailWalPutCount(5);

  await assert.rejects(
    () => db.put('func_table', 'new_cache', ENC.encode('big-payload')),
    (err) => err && (err.name === 'QuotaExceededError' || err.code === 'HEXDB_QUOTA_EXCEEDED'),
    'must fail explicitly with quota error when only protected entries remain',
  );

  // Every persistent entry and WAL must remain untouched in both memory and IDB
  assert.equal(DEC.decode(await db.get('session_state', 'session:v1:bin-t01-2')), 'precious-session');
  assert.equal(DEC.decode(await db.get('delta_wal', 'w1')), 'precious-wal');
  assert.equal(DEC.decode(await db.get('custom_user_shard', 'u1')), 'precious-custom');
  assert.equal(mock.stores[IDB_STORE_SHARDS].has(db._recordKey('session_state', 'session:v1:bin-t01-2')), true);
  assert.equal(mock.stores[IDB_STORE_SHARDS].has(db._recordKey('delta_wal', 'w1')), true);
  assert.equal(mock.stores[IDB_STORE_SHARDS].has(db._recordKey('custom_user_shard', 'u1')), true);
  assert.deepEqual(mock.stores[IDB_STORE_WAL].get('bin-t01-2').bytes, walBefore.bytes);
  assert.equal(await db.get('func_table', 'new_cache'), null, 'failed write must not persist in memory');
  await db.close();
});

test('T01-IDB-3: _withQuotaRetry respects bounded quotaRetryLimit (default 1, configurable multi-batch)', async () => {
  // Part A: configured quotaRetryLimit: 3 retries up to 3 eviction batches and succeeds on 4th attempt
  const mock = createMockIndexedDB();
  const db = new HexDbIdbBackend({ indexedDB: mock.factory, binaryKey: 'bin-t01-3', quotaRetryLimit: 3 });
  await db.open();

  await db.put('session_state', 'session:v1:bin-t01-3', ENC.encode('keep-me'));
  for (let i = 0; i < 8; i++) {
    await db.put('func_table', `fn_${i}`, ENC.encode(`val_${i}`));
  }
  await db.checkpoint();

  mock.setFailWalPutCount(3);
  const res = await db.put('session_state', 'session:v1:bin-t01-3', ENC.encode('updated-session'));
  assert.equal(res.degraded, true);
  assert.equal(DEC.decode(await db.get('session_state', 'session:v1:bin-t01-3')), 'updated-session');
  await db.close();

  // Part B: default quotaRetryLimit (1) bounds eviction and throws enriched HEXDB_QUOTA_EXCEEDED without wiping all cache
  const mockDef = createMockIndexedDB();
  const dbDef = new HexDbIdbBackend({ indexedDB: mockDef.factory, binaryKey: 'bin-t01-3b' });
  await dbDef.open();
  await dbDef.put('session_state', 'session:v1:bin-t01-3b', ENC.encode('keep-me-def'));
  for (let i = 0; i < 8; i++) {
    await dbDef.put('func_table', `fn_${i}`, ENC.encode(`val_${i}`));
  }
  await dbDef.checkpoint();

  mockDef.setFailWalPutCount(5);
  await assert.rejects(
    () => dbDef.put('session_state', 'session:v1:bin-t01-3b', ENC.encode('fail-session')),
    (err) => err && err.name === 'QuotaExceededError' && err.code === 'HEXDB_QUOTA_EXCEEDED',
  );
  // Only 1 batch (25% of 8 = 2 entries) evicted; remaining regenerable entries + session_state stay intact
  assert.equal(DEC.decode(await dbDef.get('session_state', 'session:v1:bin-t01-3b')), 'keep-me-def');
  assert.notEqual(await dbDef.get('func_table', 'fn_7'), null, 'bounded retry must not wipe all regenerable cache entries');
  await dbDef.close();
});

// =============================================================================
// Part B: session-persistence.js — flush errors, >512KiB, races & UI notifications
// =============================================================================

// REG-ORDINARY-FALLBACK-PRIMARY (#10298): automatic backup now requires a
// verified ordinary primary. Give downstream payload/error/race tests a real
// confirmed empty snapshot through NoteStore's own save path, not a mock of
// its readiness getters. The unavailable-primary case is checked separately.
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

test('REG-ORDINARY-FALLBACK-PRIMARY: unverified primary refuses automatic mirror without dropping ordinary memo draft', async () => {
  const notes = new NoteStore('t01-sp-unverified-primary', [], { storage: null, enableSync: false });
  const bus = createEventBus(), callbacks = [], events = [];
  bus.addEventListener('hex:session-save-error', ev => events.push(ev.detail));
  let writes = 0;
  const sp = new HexDbSessionPersistence({
    app: { notes }, eventTarget: bus,
    getHexdb: () => ({ async put() { writes++; } }),
    onSaveError: detail => callbacks.push(detail),
  });
  sp.attachBinary('ordinary-unverified-primary');
  try {
    notes.setComment(1n, 'unsaved ordinary memo', { save: false });
    assert.equal(notes.hasAuthoritativeNoteSnapshot, false);
    assert.equal(sp.hasPendingSave(), true);
    const result = await sp.flush();
    assert.deepEqual(result, { ok: false, reason: 'notes_mirror_not_ready' });
    assert.equal(sp.hasPendingSave(), true);
    assert.equal(sp.lastSaveError?.reason, 'notes_mirror_not_ready');
    assert.deepEqual(callbacks.map(entry => entry.reason), ['notes_mirror_not_ready']);
    assert.deepEqual(events.map(entry => entry.reason), ['notes_mirror_not_ready']);
    assert.equal(writes, 0);
    assert.equal(notes.comment(1n), 'unsaved ordinary memo');
  } finally { sp.dispose(); notes.dispose(); }
});

test('T01-SP-1: flush() preserves dirty state and notifies UI on >512KiB payload, then clears on retry', async () => {
  const notes = makeConfirmedPrimaryNotes('t01-sp-1');
  const bus = createEventBus();
  const uiErrors = [];
  const callbackErrors = [];
  bus.addEventListener('hex:session-save-error', (ev) => uiErrors.push(ev.detail));

  const saved = new Map();
  const sp = new HexDbSessionPersistence({
    app: { notes },
    eventTarget: bus,
    maxBytes: 1024,
    getHexdb: () => ({
      async put(shard, key, bytes) { saved.set(`${shard}:${key}`, bytes); },
    }),
    onSaveError: (detail) => callbackErrors.push(detail),
  });
  sp.attachBinary('sp1|0|arm64');
  notes.setName(0x1000n, 'important_fn', { save: false });
  notes.setComment(0x1000n, 'A'.repeat(2000), { save: false });
  assert.equal(sp.hasPendingSave(), true);

  const res1 = await sp.flush();
  assert.equal(res1.ok, false);
  assert.equal(res1.reason, 'payload_too_large');
  assert.equal(sp.hasPendingSave(), true, 'dirty state MUST be preserved on payload_too_large');
  assert.equal(sp.lastSaveError?.reason, 'payload_too_large');
  assert.equal(callbackErrors.length, 1, 'onSaveError callback must be invoked');
  assert.equal(callbackErrors[0].reason, 'payload_too_large');
  assert.equal(uiErrors.length, 1, 'hex:session-save-error event must be emitted');
  assert.equal(uiErrors[0].reason, 'payload_too_large');
  assert.equal(saved.size, 0);

  // Retry after shrinking payload -> succeeds and clears dirty/error state
  notes.setComment(0x1000n, 'short comment', { save: false });
  const res2 = await sp.flush();
  assert.equal(res2.ok, true);
  assert.equal(sp.hasPendingSave(), false);
  assert.equal(sp.lastSaveError, null);
  assert.equal(saved.size, 1);
  sp.dispose();
});

test('T01-SP-2: flush() preserves dirty state and notifies UI on encode/serialize failure', async () => {
  const notes = makeConfirmedPrimaryNotes('t01-sp-2');
  const bus = createEventBus();
  const events = [];
  const callbacks = [];
  bus.addEventListener('hex:session-save-error', (ev) => events.push(ev.detail));

  const circular = {};
  circular.self = circular;

  const sp = new HexDbSessionPersistence({
    app: { notes },
    eventTarget: bus,
    exportV2Delta: () => circular,
    getHexdb: () => ({ async put() {} }),
    onSaveError: (detail) => callbacks.push(detail),
  });
  sp.attachBinary('sp2|0|arm64');
  notes.setName(0x1000n, 'fn_circular', { save: false });

  const res = await sp.flush();
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'serialize_error');
  assert.equal(sp.hasPendingSave(), true, 'dirty state MUST be preserved on serialize_error');
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].reason, 'serialize_error');
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'serialize_error');
  sp.dispose();
});

test('T01-SP-3: flush() preserves dirty state and notifies UI on write failure, hexdb_unavailable, and callback throw', async () => {
  const notes = makeConfirmedPrimaryNotes('t01-sp-3');
  const bus = createEventBus();
  const events = [];
  bus.addEventListener('hex:session-save-error', (ev) => events.push(ev.detail));

  let client = null;
  let throwInCallback = false;
  const sp = new HexDbSessionPersistence({
    app: { notes },
    eventTarget: bus,
    getHexdb: () => client,
    onSaveError: () => {
      if (throwInCallback) throw new Error('UI callback exploded');
    },
  });
  sp.attachBinary('sp3|0|arm64');
  notes.setName(0x1000n, 'fn_write_err', { save: false });

  // 1. hexdb_unavailable
  const r1 = await sp.flush();
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'hexdb_unavailable');
  assert.equal(sp.hasPendingSave(), true);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'hexdb_unavailable');

  // 2. put() rejects with QuotaExceededError AND onSaveError throws
  throwInCallback = true;
  client = { async put() { throw makeQuotaError(); } };
  await assert.rejects(() => sp.flush(), /QuotaExceededError/);
  assert.equal(sp.hasPendingSave(), true);
  assert.equal(sp.lastSaveError?.reason, 'write_failed');
  assert.equal(events.length, 2);
  assert.equal(events[1].reason, 'write_failed');
  assert.equal(events[1].error?.name, 'QuotaExceededError');

  // 3. Subsequent retry succeeds
  throwInCallback = false;
  client = { async put() {} };
  const r3 = await sp.flush();
  assert.equal(r3.ok, true);
  assert.equal(sp.hasPendingSave(), false);
  assert.equal(sp.lastSaveError, null);
  sp.dispose();
});

test('T01-SP-4: flush() generation race — oversized Save B bumps generation so stale Save A failure does not clobber state', async () => {
  const notes = makeConfirmedPrimaryNotes('t01-sp-4');
  const bus = createEventBus();
  const callbacks = [];

  let rejectPutA;
  const sp = new HexDbSessionPersistence({
    app: { notes },
    eventTarget: bus,
    maxBytes: 1024,
    getHexdb: () => ({
      put() {
        return new Promise((_resolve, reject) => { rejectPutA = reject; });
      },
    }),
    onSaveError: (detail) => callbacks.push(detail),
  });
  sp.attachBinary('sp4|0|arm64');
  notes.setName(0x1000n, 'first_fn', { save: false });

  // Save A starts in-flight (gen 1)
  const flushA = sp.flush();
  // Save B fails encode (>1024 bytes) while Save A is still in-flight
  notes.setComment(0x1000n, 'B'.repeat(2000), { save: false });
  const resB = await sp.flush();
  assert.equal(resB.ok, false);
  assert.equal(resB.reason, 'payload_too_large');
  assert.equal(sp.hasPendingSave(), true);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].reason, 'payload_too_large');

  // Now stale Save A rejects — must NOT overwrite lastSaveError from Save B or emit stale UI error
  rejectPutA(new Error('stale write error'));
  await assert.rejects(() => flushA, /stale write error/);
  assert.equal(sp.hasPendingSave(), true);
  assert.equal(sp.lastSaveError?.reason, 'payload_too_large', 'stale Save A must not overwrite Save B lastSaveError');
  assert.equal(callbacks.length, 1, 'stale Save A must not emit a duplicate/stale error notification');
  sp.dispose();
});

test('T01-SP-5: scheduled debounced flush failure notifies UI instead of silently swallowing', async () => {
  const notes = makeConfirmedPrimaryNotes('t01-sp-5');
  const bus = createEventBus();
  const events = [];
  const errorEventPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for hex:session-save-error')), 2000);
    bus.addEventListener('hex:session-save-error', (ev) => {
      events.push(ev.detail);
      clearTimeout(timer);
      resolve(ev.detail);
    });
  });

  const sp = new HexDbSessionPersistence({
    app: { notes },
    eventTarget: bus,
    debounceMs: 10,
    getHexdb: () => ({ async put() { throw new Error('boom'); } }),
  });
  sp.attachBinary('sp5|0|arm64');
  notes.setName(0x1000n, 'fn_sched_err', { save: false });

  await errorEventPromise;
  assert.equal(sp.hasPendingSave(), true, 'dirty state must stay true after scheduled flush failure');
  assert.equal(events.length, 1, 'scheduled flush failure must emit hex:session-save-error');
  assert.equal(events[0].reason, 'write_failed');
  sp.dispose();
});

test('T01-SP-6: partial failure / mid-flight edit keeps dirty state true after earlier save completes', async () => {
  const notes = makeConfirmedPrimaryNotes('t01-sp-6');
  let resolvePut;
  const saved = [];
  const sp = new HexDbSessionPersistence({
    app: { notes },
    getHexdb: () => ({
      put(_shard, _key, bytes) {
        saved.push(decodeSessionSnapshot(bytes));
        if (saved.length === 1) return new Promise((r) => { resolvePut = r; });
        return Promise.resolve();
      },
    }),
  });
  sp.attachBinary('sp6|0|arm64');
  notes.setName(0x1000n, 'v1', { save: false });

  const firstFlush = sp.flush();
  // Edit made while firstFlush is in-flight
  notes.setName(0x1000n, 'v2', { save: false });
  resolvePut();
  const r1 = await firstFlush;
  assert.equal(r1.ok, true);
  assert.equal(sp.hasPendingSave(), true, 'mid-flight edit must keep hasPendingSave() true');

  const r2 = await sp.flush();
  assert.equal(r2.ok, true);
  assert.equal(sp.hasPendingSave(), false);
  assert.equal(saved.length, 2);
  assert.equal(saved[0].notes.names['4096'], 'v1');
  assert.equal(saved[1].notes.names['4096'], 'v2');
  sp.dispose();
});

test('#10194 ERR-R2-001: refusing a dirty eviction tombstone cannot commit a shard delete', async () => {
  const mock = createMockIndexedDB();
  const db = new HexDbIdbBackend({ indexedDB:mock.factory, binaryKey:'quota-tombstone' });
  await db.open();
  try {
    await db.put('func_table', 'victim', ENC.encode('checkpoint'));
    await db.checkpoint();
    await db.put('func_table', 'victim', ENC.encode('dirty'));
    const key = db._recordKey('func_table', 'victim');
    const before = await db.stats();
    db._wal.appendDel = () => { throw new Error('tombstone refused'); };
    mock.setFailWalPutCount(1);
    await assert.rejects(db.put('func_table', 'new', ENC.encode('new')), /tombstone refused/);
    assert.equal(DEC.decode(await db.get('func_table', 'victim')), 'dirty');
    assert.equal(await db.get('func_table', 'new'), null);
    assert.equal(mock.stores[IDB_STORE_SHARDS].has(key), true);
    assert.equal((await db.stats()).walLsn, before.walLsn);
    await db.close();
    await db.open();
    assert.equal(DEC.decode(await db.get('func_table', 'victim')), 'dirty');
  } finally {
    await db.close();
  }
});

test('#10194 ERR-R2-002: quota failure during rollback keeps both failures visible', async () => {
  for (const method of ['put', 'del', 'batch', 'checkpoint']) {
    const mock = createMockIndexedDB();
    const db = new HexDbIdbBackend({ indexedDB:mock.factory, binaryKey:'quota-rollback-' + method });
    await db.open();
    try {
      await db.put('func_table', 'victim', ENC.encode('dirty'));
      mock.setFailWalPutCount(3);
      mock.setFailCheckpointCount(2);
      const mutation = method === 'checkpoint' ? db.checkpoint()
        : method === 'batch'
          ? db.batch([{ op:'put', shard:'session_state', key:'target', value:ENC.encode('new') }])
          : db[method]('session_state', 'target', ENC.encode('new'));
      await assert.rejects(mutation, error => error.code === 'HEXDB_QUOTA_EXCEEDED'
        && error.rollbackError?.name === 'QuotaExceededError');
      assert.equal((await db.stats()).degraded, true);
      assert.equal(await db.get('session_state', 'target'), null);
    } finally {
      await db.close();
    }
  }
});
