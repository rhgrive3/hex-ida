import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTES_IDB_NAME,
  NOTES_STORE_ENTRIES,
  NOTES_STORE_META,
  NOTES_STORE_PROJECTS,
  NOTES_INDEX_BY_STORE,
  isNotesIdbAvailable,
  normalizeNotesIdbError,
  NotesIdbBackend,
} from '../js/platform/notes-idb.js';

/**
 * In-memory IndexedDB mock supporting:
 * - open / onupgradeneeded / onsuccess / onerror
 * - createObjectStore / createIndex / objectStoreNames / indexNames
 * - transaction (readonly/readwrite) / oncomplete / onerror / onabort
 * - get / put / delete / index().getAll()
 * - QuotaExceededError and generic IDB error injection
 * - transaction counter & active-overlap detection (to verify single-writer serialization)
 */
function createMockIndexedDB({ failQuotaOnPut = false, failErrorOnOpen = null, failPutAfter = Infinity } = {}) {
  const databases = new Map();
  const stats = {
    txCount: 0,
    writeTxCount: 0,
    activeWriteTxs: 0,
    maxConcurrentWriteTxs: 0,
    puts: 0,
    deletes: 0,
    failQuotaOnPut,
    failErrorOnOpen,
    failPutAfter,
  };

  function keyToString(keyPath, recordOrKey) {
    if (Array.isArray(keyPath)) {
      const tuple = Array.isArray(recordOrKey)
        ? recordOrKey
        : keyPath.map((k) => recordOrKey[k]);
      return JSON.stringify(tuple);
    }
    if (recordOrKey && typeof recordOrKey === 'object' && keyPath in recordOrKey) {
      return String(recordOrKey[keyPath]);
    }
    return String(recordOrKey);
  }

  function cloneValue(val) {
    if (val == null || typeof val !== 'object') return val;
    return structuredClone(val);
  }

  class MockDOMStringList {
    constructor(set) { this._set = set; }
    contains(name) { return this._set.has(name); }
    get length() { return this._set.size; }
  }

  class MockObjectStoreDef {
    constructor(name, keyPath) {
      this.name = name;
      this.keyPath = keyPath;
      this.records = new Map();
      this.indexes = new Map();
    }
  }

  class MockRequest {
    constructor() {
      this.result = undefined;
      this.error = null;
      this.onsuccess = null;
      this.onerror = null;
    }
  }

  function makeQuotaError() {
    const err = new Error('The quota has been exceeded.');
    err.name = 'QuotaExceededError';
    err.code = 22;
    return err;
  }

  function createDatabaseWrapper(dbState) {
    const db = {
      name: dbState.name,
      version: dbState.version,
      onversionchange: null,
      get objectStoreNames() {
        return new MockDOMStringList(new Set(dbState.stores.keys()));
      },
      createObjectStore(name, { keyPath }) {
        const def = new MockObjectStoreDef(name, keyPath);
        dbState.stores.set(name, def);
        return {
          get indexNames() { return new MockDOMStringList(new Set(def.indexes.keys())); },
          createIndex(indexName, indexKeyPath) {
            def.indexes.set(indexName, indexKeyPath);
          },
        };
      },
      transaction(storeNames, mode = 'readonly') {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        stats.txCount++;
        const isWrite = mode === 'readwrite';
        if (isWrite) {
          stats.writeTxCount++;
          stats.activeWriteTxs++;
          if (stats.activeWriteTxs > stats.maxConcurrentWriteTxs) {
            stats.maxConcurrentWriteTxs = stats.activeWriteTxs;
          }
        }

        // Take a rollback snapshot for write transactions so abort restores state cleanly.
        const rollbackSnapshots = new Map();
        if (isWrite) {
          for (const n of names) {
            const def = dbState.stores.get(n);
            if (def) {
              rollbackSnapshots.set(n, new Map([...def.records.entries()].map(([k, v]) => [k, cloneValue(v)])));
            }
          }
        }

        let pendingOps = 0;
        let finished = false;
        let failedError = null;
        let scheduledFinalize = false;

        const tx = {
          mode,
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore(name) {
            const def = dbState.stores.get(name);
            if (!def) throw new Error(`ObjectStore not found: ${name}`);
            return {
              get indexNames() { return new MockDOMStringList(new Set(def.indexes.keys())); },
              get(key) {
                const req = new MockRequest();
                enqueueOp(() => {
                  const k = keyToString(def.keyPath, key);
                  const val = def.records.has(k) ? cloneValue(def.records.get(k)) : undefined;
                  return { req, result: val };
                });
                return req;
              },
              put(value) {
                const req = new MockRequest();
                enqueueOp(() => {
                  if (!isWrite) throw new Error('ReadOnlyError');
                  if (stats.failQuotaOnPut || stats.puts >= stats.failPutAfter || (stats.failMetaPut && name === NOTES_STORE_META)) {
                    throw makeQuotaError();
                  }
                  stats.puts++;
                  const k = keyToString(def.keyPath, value);
                  def.records.set(k, cloneValue(value));
                  return { req, result: value };
                });
                return req;
              },
              delete(key) {
                const req = new MockRequest();
                enqueueOp(() => {
                  if (!isWrite) throw new Error('ReadOnlyError');
                  stats.deletes++;
                  const k = keyToString(def.keyPath, key);
                  if (key?.privateStages) {
                    for (const [pk, row] of def.records) {
                      if (Array.isArray(row.storeId)) def.records.delete(pk);
                    }
                  } else def.records.delete(k);
                  return { req, result: undefined };
                });
                return req;
              },
              index(indexName) {
                const idxKeyPath = def.indexes.get(indexName);
                if (!idxKeyPath) throw new Error(`Index not found: ${indexName}`);
                return {
                  getAllKeys(query) {
                    const req = new MockRequest();
                    enqueueOp(() => ({
                      req,
                      result: [...def.records.values()].filter(rec => query === undefined || rec[idxKeyPath] === query)
                        .map(rec => Array.isArray(def.keyPath) ? def.keyPath.map(k => rec[k]) : rec[def.keyPath]),
                    }));
                    return req;
                  },
                  getAll(query) {
                    const req = new MockRequest();
                    enqueueOp(() => {
                      const out = [];
                      for (const rec of def.records.values()) {
                        if (query === undefined || rec[idxKeyPath] === query) {
                          out.push(cloneValue(rec));
                        }
                      }
                      return { req, result: out };
                    });
                    return req;
                  },
                };
              },
            };
          },
        };

        function finishTx() {
          if (finished) return;
          finished = true;
          if (isWrite) stats.activeWriteTxs--;
          if (failedError) {
            if (isWrite) {
              for (const [n, snap] of rollbackSnapshots.entries()) {
                const def = dbState.stores.get(n);
                if (def) def.records = snap;
              }
            }
            // A request error can bubble before abort populates tx.error.
            if (stats.bubbleRequestError) tx.onerror?.({ target: { error: failedError } });
            tx.error = failedError;
            if (typeof tx.onerror === 'function') tx.onerror({ target: tx });
            else if (typeof tx.onabort === 'function') tx.onabort({ target: tx });
          } else {
            if (typeof tx.oncomplete === 'function') tx.oncomplete({ target: tx });
          }
        }

        function scheduleCheck() {
          if (scheduledFinalize) return;
          scheduledFinalize = true;
          queueMicrotask(() => {
            scheduledFinalize = false;
            if (pendingOps === 0 && !finished) finishTx();
          });
        }

        function enqueueOp(fn) {
          pendingOps++;
          queueMicrotask(() => {
            try {
              if (failedError) {
                pendingOps--;
                scheduleCheck();
                return;
              }
              const { req, result } = fn();
              req.result = result;
              if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
            } catch (err) {
              failedError = err;
              // req.error may be attached when available
            } finally {
              pendingOps--;
              if (failedError && !finished) {
                finishTx();
              } else {
                scheduleCheck();
              }
            }
          });
        }

        // Also allow empty transactions to complete.
        scheduleCheck();
        return tx;
      },
      close() {
        dbState.closedCount++;
      },
    };
    return db;
  }

  const factory = {
    open(name, version = 1) {
      const req = new MockRequest();
      req.onupgradeneeded = null;
      req.onblocked = null;
      queueMicrotask(() => {
        if (stats.failErrorOnOpen) {
          req.error = stats.failErrorOnOpen;
          if (typeof req.onerror === 'function') req.onerror({ target: req });
          return;
        }
        let dbState = databases.get(name);
        const needsUpgrade = !dbState || dbState.version < version;
        if (!dbState) {
          dbState = { name, version, stores: new Map(), closedCount: 0 };
          databases.set(name, dbState);
        } else if (needsUpgrade) {
          dbState.version = version;
        }
        const wrapper = createDatabaseWrapper(dbState);
        req.result = wrapper;
        if (needsUpgrade && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded({ target: req });
        }
        if (typeof req.onsuccess === 'function') req.onsuccess({ target: req });
      });
      return req;
    },
  };

  return { factory, stats, databases };
}

test('isNotesIdbAvailable detects unavailable, origin=null, and available environments', () => {
  assert.equal(isNotesIdbAvailable(null), false);
  assert.equal(isNotesIdbAvailable({}), false);
  assert.equal(isNotesIdbAvailable({ indexedDB: {} }), false);
  assert.equal(isNotesIdbAvailable({ indexedDB: { open() {} }, location: { origin: 'null' } }), false);
  assert.equal(isNotesIdbAvailable({ indexedDB: { open() {} }, location: { origin: 'https://hex.example' } }), true);
  assert.equal(isNotesIdbAvailable({ indexedDB: { open() {} } }), true);
});

test('open() creates hex-notes-v1 schema with entries/meta/projects stores and byStore index', async () => {
  const { factory, databases } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });
  const db = await backend.open();
  assert.equal(db.name, NOTES_IDB_NAME);
  assert.equal(db.objectStoreNames.contains(NOTES_STORE_ENTRIES), true);
  assert.equal(db.objectStoreNames.contains(NOTES_STORE_META), true);
  assert.equal(db.objectStoreNames.contains(NOTES_STORE_PROJECTS), true);

  const rawEntriesStore = databases.get(NOTES_IDB_NAME).stores.get(NOTES_STORE_ENTRIES);
  assert.deepEqual(rawEntriesStore.keyPath, ['storeId', 'kind', 'key']);
  assert.equal(rawEntriesStore.indexes.get(NOTES_INDEX_BY_STORE), 'storeId');

  // Calling open() concurrently returns the same handle.
  const db2 = await backend.open();
  assert.equal(db2, db);
  await backend.close();
});

test('putDelta writes O(1) entries and tombstones, and loadStore reconstructs Maps + tombstones', async () => {
  const { factory } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  const empty = await backend.loadStore('bin-1');
  assert.equal(empty.found, false);
  assert.equal(empty.entries.names.size, 0);

  const r1 = await backend.putDelta('bin-1', 'names', '0x1000', 'initGame', { generation: 'g1', updatedAt: 100 });
  const r2 = await backend.putDelta('bin-1', 'comments', '0x1000', 'entry point', { generation: 'g1', updatedAt: 101 });
  const r3 = await backend.putDelta('bin-1', 'vars', '0x1000:x0', 'ctx', { generation: 'g1', updatedAt: 102 });
  const r4 = await backend.putDelta('bin-1', 'types', '0x1000:x0', 'GameCtx*', { generation: 'g1', updatedAt: 103 });
  assert.deepEqual([r1.revision, r2.revision, r3.revision, r4.revision], [1, 2, 3, 4]);

  // Delete creates a tombstone instead of physically removing.
  const r5 = await backend.putDelta('bin-1', 'names', '0x1000', null, { generation: 'g1', updatedAt: 104 });
  assert.equal(r5.revision, 5);

  const loaded = await backend.loadStore('bin-1');
  assert.equal(loaded.found, true);
  assert.equal(loaded.entries.names.has('0x1000'), false);
  assert.equal(loaded.tombstones.has('names:0x1000'), true);
  assert.equal(loaded.tombstones.get('names:0x1000').rev, 5);
  assert.equal(loaded.entries.comments.get('0x1000'), 'entry point');
  assert.equal(loaded.entries.vars.get('0x1000:x0'), 'ctx');
  assert.equal(loaded.entries.types.get('0x1000:x0'), 'GameCtx*');
  assert.equal(loaded.meta.revision, 5);
  assert.equal(loaded.meta.generation, 'g1');

  await backend.close();
});

test('single-writer queue serializes concurrent putDelta calls with monotonic revisions', async () => {
  const { factory, stats } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  const promises = [];
  for (let i = 0; i < 25; i++) {
    promises.push(backend.putDelta('bin-serial', 'names', `0x${i.toString(16)}`, `fn_${i}`));
  }
  const results = await Promise.all(promises);
  await backend.flush();

  assert.equal(stats.maxConcurrentWriteTxs, 1, 'write transactions must never overlap');
  assert.deepEqual(results.map((r) => r.revision), Array.from({ length: 25 }, (_, i) => i + 1));

  const loaded = await backend.loadStore('bin-serial');
  assert.equal(loaded.entries.names.size, 25);
  await backend.close();
});

test('replaceStore with replace: false performs OCC merge preserving other tab edits and tombstones', async () => {
  const { factory } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  // Initial state at rev 2.
  await backend.putDelta('bin-occ', 'names', '0x1000', 'shared_fn', { updatedAt: 100 });
  await backend.putDelta('bin-occ', 'names', '0x2000', 'to_delete', { updatedAt: 101 });

  // Tab B concurrently adds 0x3000 and updates 0x1000 at rev 3, 4.
  await backend.putDelta('bin-occ', 'names', '0x3000', 'tabB_added', { updatedAt: 200 });
  await backend.putDelta('bin-occ', 'names', '0x1000', 'tabB_renamed', { updatedAt: 201 });

  // Tab A (whose baseRevision was 2) saves its own edit (0x4000 added, 0x2000 deleted) via replace: false.
  const localDirty = new Map([
    ['names:0x4000', { value: 'tabA_added', deleted: false, updatedAt: 205 }],
    ['names:0x2000', { value: null, deleted: true, updatedAt: 206 }],
  ]);
  const res = await backend.replaceStore('bin-occ', {
    baseRevision: 2,
    names: new Map([
      ['0x1000', 'shared_fn'], // stale value from Tab A
      ['0x4000', 'tabA_added'],
    ]),
    localDirty,
    structs: [{ name: 'Player' }],
  }, { replace: false });

  assert.equal(res.revision, 5);
  const loaded = await backend.loadStore('bin-occ');
  assert.equal(loaded.entries.names.get('0x1000'), 'tabB_renamed', 'newer remote edit must not be clobbered');
  assert.equal(loaded.entries.names.get('0x3000'), 'tabB_added', 'concurrent remote addition must be preserved');
  assert.equal(loaded.entries.names.get('0x4000'), 'tabA_added', 'local dirty addition must be persisted');
  assert.equal(loaded.entries.names.has('0x2000'), false, 'local dirty deletion must take effect');
  assert.equal(loaded.tombstones.has('names:0x2000'), true, 'deletion must leave a tombstone');
  assert.deepEqual(loaded.meta.structs, [{ name: 'Player' }]);

  await backend.close();
});

test('replaceStore with replace: true chunks 12,500 entries across multiple transactions and removes stale keys', async () => {
  const { factory, stats } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  await backend.putDelta('bin-big', 'names', '0xdead', 'stale_old_name');
  const writeTxBefore = stats.writeTxCount;

  const bigNames = new Map();
  for (let i = 0; i < 12_500; i++) {
    bigNames.set(`0x${i.toString(16)}`, `sub_${i}`);
  }
  const res = await backend.replaceStore('bin-big', {
    names: bigNames,
    generation: 'gen-big',
    migratedFromLocalStorage: true,
  }, { chunkSize: 2000, replace: true });

  assert.equal(res.revision, 2);
  // Seven staging transactions plus one atomic publication, including stale deletion.
  const writeTxsUsed = stats.writeTxCount - writeTxBefore;
  assert.ok(writeTxsUsed >= 8, `expected chunked write transactions, got ${writeTxsUsed}`);

  const loaded = await backend.loadStore('bin-big');
  assert.equal(loaded.found, true);
  assert.equal(loaded.entries.names.size, 12_500);
  assert.equal(loaded.entries.names.has('0xdead'), false, 'stale key must be removed on replace: true');
  assert.equal(loaded.entries.names.get('0x0'), 'sub_0');
  assert.equal(loaded.entries.names.get('0x30d3'), 'sub_12499');
  assert.equal(loaded.meta.migratedFromLocalStorage, true);

  await backend.close();
});

test('clearStore removes all entries for storeId and sets meta.cleared = true without affecting other stores', async () => {
  const { factory } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  await backend.putDelta('bin-a', 'names', '0x10', 'alpha');
  await backend.putDelta('bin-b', 'names', '0x20', 'beta');

  const cleared = await backend.clearStore('bin-a', { generation: 'g-clear' });
  assert.equal(cleared.revision, 2);

  const loadedA = await backend.loadStore('bin-a');
  assert.equal(loadedA.found, true);
  assert.equal(loadedA.entries.names.size, 0);
  assert.equal(loadedA.meta.cleared, true);

  const loadedB = await backend.loadStore('bin-b');
  assert.equal(loadedB.entries.names.get('0x20'), 'beta');

  await backend.close();
});

test('saveProject and loadProject round-trip compact project JSON with monotonic revision', async () => {
  const { factory } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  assert.equal(await backend.loadProject('proj:missing'), null);

  await backend.saveProject('proj:1', '{"format":"hexproj","version":2}');
  const p1 = await backend.loadProject('proj:1');
  assert.equal(p1.payload, '{"format":"hexproj","version":2}');
  assert.equal(p1.revision, 1);
  assert.equal(typeof p1.updatedAt, 'number');

  await backend.saveProject('proj:1', '{"format":"hexproj","version":2,"updated":true}', { revision: 5 });
  const p2 = await backend.loadProject('proj:1');
  assert.equal(p2.payload, '{"format":"hexproj","version":2,"updated":true}');
  assert.equal(p2.revision, 5);

  await backend.close();
});

test('QuotaExceededError and generic IDB failures are normalized and do not poison the write queue', async () => {
  const { factory, stats } = createMockIndexedDB({ failQuotaOnPut: true });
  const backend = new NotesIdbBackend({ indexedDB: factory });

  await assert.rejects(
    () => backend.putDelta('bin-q', 'names', '0x1', 'foo'),
    (err) => {
      assert.equal(err.code, 'QUOTA_EXCEEDED');
      assert.ok(err.cause);
      assert.equal(typeof err.message, 'string');
      return true;
    },
  );

  // Subsequent write succeeds once quota pressure clears (queue is not poisoned).
  stats.failQuotaOnPut = false;
  const ok = await backend.putDelta('bin-q', 'names', '0x1', 'recovered');
  assert.equal(ok.revision, 1);

  // Generic open error normalizes to IDB_ERROR.
  const openFail = createMockIndexedDB({ failErrorOnOpen: new Error('disk offline') });
  const broken = new NotesIdbBackend({ indexedDB: openFail.factory });
  await assert.rejects(
    () => broken.open(),
    (err) => {
      assert.equal(err.code, 'IDB_ERROR');
      assert.match(err.message, /disk offline/);
      return true;
    },
  );

  const normalized = normalizeNotesIdbError({ name: 'QuotaExceededError', message: 'full' });
  assert.equal(normalized.code, 'QUOTA_EXCEEDED');

  await backend.close();
});

test('replaceStore(replace: false) after clearStore does not resurrect untouched entries, only applies localDirty', async () => {
  const { factory } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  await backend.putDelta('bin-clear-occ', 'names', '0x1000', 'old_entry_a');
  await backend.putDelta('bin-clear-occ', 'names', '0x2000', 'old_entry_b');
  const cleared = await backend.clearStore('bin-clear-occ', { generation: 'g-clear' });
  assert.equal(cleared.revision, 3);

  // Tab A (stale baseRevision=2) saves with no localDirty -> must stay cleared and not resurrect old entries.
  const resEmpty = await backend.replaceStore('bin-clear-occ', {
    baseRevision: 2,
    names: new Map([['0x1000', 'old_entry_a'], ['0x2000', 'old_entry_b']]),
    localDirty: new Map(),
  }, { replace: false });
  assert.equal(resEmpty.revision, 4);
  const afterEmpty = await backend.loadStore('bin-clear-occ');
  assert.equal(afterEmpty.entries.names.size, 0, 'untouched incomingLive entries must not be resurrected after clearStore');
  assert.equal(afterEmpty.meta.cleared, true, 'cleared flag should stay true when no live localDirty entries were written');

  // Tab B (also stale baseRevision=2) has one localDirty addition -> only localDirty is written, old_entry_a stays gone.
  const resDirty = await backend.replaceStore('bin-clear-occ', {
    baseRevision: 2,
    names: new Map([['0x1000', 'old_entry_a'], ['0x3000', 'new_after_clear']]),
    localDirty: new Map([
      ['names:0x3000', { value: 'new_after_clear', deleted: false, updatedAt: 500 }],
    ]),
  }, { replace: false });
  assert.equal(resDirty.revision, 5);
  const afterDirty = await backend.loadStore('bin-clear-occ');
  assert.equal(afterDirty.entries.names.has('0x1000'), false, 'untouched entry must not resurrect');
  assert.equal(afterDirty.entries.names.get('0x3000'), 'new_after_clear', 'localDirty entry must be applied');
  assert.equal(afterDirty.meta.cleared, false, 'cleared flag turns false once live localDirty entry is written');

  await backend.close();
});

test('db.onclose resets cached handle so subsequent operations reopen cleanly', async () => {
  const { factory } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  const db1 = await backend.open();
  assert.equal(typeof db1.onclose, 'function', 'open() must attach db.onclose handler');
  await backend.putDelta('bin-close', 'names', '0x10', 'before_close');

  // Simulate unexpected browser/GC close event.
  db1.onclose();
  assert.equal(backend._db, null, 'db.onclose must clear cached _db handle');

  const db2 = await backend.open();
  assert.notEqual(db2, db1, 'subsequent open() must acquire a fresh handle');
  const loaded = await backend.loadStore('bin-close');
  assert.equal(loaded.entries.names.get('0x10'), 'before_close');

  await backend.close();
});

test('replaceStore(replace: true) writes new records before deleting stale keys so mid-write QuotaExceededError preserves existing data', async () => {
  const { factory, stats } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });

  await backend.putDelta('bin-quota-replace', 'names', '0x1000', 'existing_safe_1');
  await backend.putDelta('bin-quota-replace', 'names', '0x2000', 'existing_safe_2');

  // Fail on the 2nd put of the replacement (triggers QuotaExceededError during put phase).
  stats.failPutAfter = stats.puts + 1;
  await assert.rejects(
    () => backend.replaceStore('bin-quota-replace', {
      names: new Map([
        ['0x3000', 'new_1'],
        ['0x4000', 'new_2'],
        ['0x5000', 'new_3'],
      ]),
    }, { chunkSize: 1, replace: true }),
    (err) => err?.code === 'QUOTA_EXCEEDED',
  );

  // Existing staleKeys must NOT have been deleted before the failed put phase.
  stats.failPutAfter = Infinity;
  const loaded = await backend.loadStore('bin-quota-replace');
  assert.equal(loaded.entries.names.get('0x1000'), 'existing_safe_1', 'existing entry 1 must survive mid-write QuotaExceededError');
  assert.equal(loaded.entries.names.get('0x2000'), 'existing_safe_2', 'existing entry 2 must survive mid-write QuotaExceededError');

  await backend.close();
});

test('#10217: guarded replacement never publishes half an import or clobbers a newer revision', async () => {
  const { factory, stats } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB:factory });
  const id = 'guarded-import';
  const { revision } = await backend.putDelta(id, 'names', '4', 'original');
  const options = { replace:true, chunkSize:1, guard:() => true, expectedRevision:revision };
  const snapshot = { names:{ 4:'incoming', 8:'more' } };
  stats.failPutAfter = stats.puts + 1;
  await assert.rejects(backend.replaceStore(id, snapshot, options), { code:'QUOTA_EXCEEDED' });
  stats.failPutAfter = Infinity;
  assert.deepEqual([...(await backend.loadStore(id)).entries.names], [['4', 'original']]);
  await assert.rejects(backend.replaceStore(id, snapshot, { ...options, guard:() => false }));
  assert.deepEqual([...(await backend.loadStore(id)).entries.names], [['4', 'original']]);
  await backend.replaceStore(id, snapshot, options);
  await assert.rejects(backend.replaceStore(id, {}, options));
  assert.deepEqual([...(await backend.loadStore(id)).entries.names], [['4', 'incoming'], ['8', 'more']]);
  await backend.close();
});

test('named generations deduplicate unchanged sections, isolate files, and delete only unreferenced data', async () => {
  const {packVersion, saveVersion, listVersions, readVersion, deleteVersion} = await import('../js/project/named-versions.js');
  const {factory, stats} = createMockIndexedDB();
  const db = await new NotesIdbBackend({indexedDB:factory}).open(), ok = () => {};
  const text = JSON.stringify({format:'hexproj',binary:{hash:'A',embedded:false},user:{names:[],comments:['abc']},navigation:{bookmarks:[]}});
  const packed = await packVersion(text);
  const [first] = await saveVersion(db,'A','first',packed,ok), puts=stats.puts;
  assert.deepEqual(await listVersions(db,'B',ok),[]);
  const [second] = await saveVersion(db,'A','second',packed,ok);
  assert.equal(stats.puts - puts,1,'only manifest was written');
  const changed = await packVersion(text.replace('abc','new')); const p0=stats.puts;
  const [third] = await saveVersion(db,'A','changed',changed,ok);
  assert.equal(stats.puts - p0,2,'manifest and changed comments only');
  for(const id of [first.id,second.id]) assert.deepEqual(JSON.parse(await readVersion(db,'A',id,ok)),JSON.parse(text));
  assert.deepEqual(JSON.parse(await readVersion(db,'A',third.id,ok)),JSON.parse(text.replace('abc','new')));
  await deleteVersion(db,'A',first.id,ok);await deleteVersion(db,'A',third.id,ok);
  assert.deepEqual((await listVersions(db,'A',ok)).map(x=>x.id),[second.id]);
  assert.deepEqual(JSON.parse(await readVersion(db,'A',second.id,ok)),JSON.parse(text));
  await assert.rejects(readVersion(db,'B',second.id,ok),{code:'HEX_VERSION_MISSING'});
  const before=await listVersions(db,'A',ok);stats.failQuotaOnPut=true;
  await assert.rejects(saveVersion(db,'A','cannot save',changed,ok));
  stats.failQuotaOnPut=false;assert.deepEqual(await listVersions(db,'A',ok),before);
  await assert.rejects(packVersion('あ'.repeat(6*1024*1024)),{code:'HEX_PROJECT_TOO_LARGE'});
});

test('named versions preserve global display preferences without changing portable export', async () => {
  const {createHexProject,serializeHexProject,parseHexProject} = await import('../js/project/index.js');
  const {serializeVersionProject} = await import('../js/project/named-versions.js');
  const prefs ={language:'ja',theme:'night',textSize:'xl',explain:true,hexJoined:false,noteStyle:'small'};
  const project=createHexProject({binaryHash:'toy',analysisSettings:prefs,comments:[{address:'12',value:'kept'}]});
  const named=parseHexProject(serializeVersionProject(project));
  assert.deepEqual(named.analysis.settings,{});
  assert.deepEqual(named.user.comments,project.user.comments);
  assert.deepEqual(parseHexProject(serializeHexProject(project)).analysis.settings,prefs);
});

test('a damaged but parseable snapshot part cannot silently restore the wrong edits', async () => {
  const {packVersion,saveVersion,readVersion}=await import('../js/project/named-versions.js');
  const {factory}=createMockIndexedDB(); const backend=new NotesIdbBackend({indexedDB:factory});
  const db=await backend.open(),guard=()=>{};
  const packed=await packVersion(JSON.stringify({format:'hexproj',binary:{hash:'toy',embedded:false},user:{comments:['right']}}));
  const [row]=await saveVersion(db,'toy','note',packed,guard);
  const [hash]=[...packed.unique].find(([,payload])=>payload==='["right"]');
  const key=JSON.stringify(['hex.named-versions.v1','toy','part',hash]);
  await backend.saveProject(key,'["wrong"]');
  await assert.rejects(readVersion(db,'toy',row.id,guard),{code:'HEX_VERSION_INCOMPLETE'});
});

test('REG-NOTES-CLEAR-ATOMIC: failed metadata write preserves ordinary notes and prior generation', async () => {
  const { factory, stats } = createMockIndexedDB();
  const backend = new NotesIdbBackend({indexedDB: factory});
  for (const [k, text] of [['1', 'first'], ['2', 'second'], ['3', 'third']]) {
    await backend.putDelta('note-book', 'comments', k, text, {generation:'before'});
  }
  await backend.putDelta('other-book', 'comments', '1', 'unrelated');
  const before = await backend.loadStore('note-book');
  stats.failQuotaOnPut = true;
  await assert.rejects(backend.clearStore('note-book', {generation:'after', chunkSize:1}), {code:'QUOTA_EXCEEDED'});
  stats.failQuotaOnPut = false;
  const after = await backend.loadStore('note-book');
  assert.deepEqual(after.entries.comments, before.entries.comments);
  assert.deepEqual(after.meta, before.meta);
  const done = await backend.clearStore('note-book', {generation:'after', chunkSize:1});
  const final = await backend.loadStore('note-book');
  assert.equal(final.entries.comments.size, 0);
  assert.equal(final.meta.generation, 'after');
  assert.equal(final.meta.revision, done.revision);
  assert.equal((await backend.loadStore('other-book')).entries.comments.get('1'), 'unrelated');
  await backend.close();
});

test('named save repairs missing and same-length damaged shared notes without rewriting healthy parts', async () => {
  const {packVersion,saveVersion,readVersion,listVersions}=await import('../js/project/named-versions.js');
  const {factory,stats}=createMockIndexedDB(); const backend=new NotesIdbBackend({indexedDB:factory});
  const db=await backend.open(),guard=()=>{},owner='notes';
  const text=JSON.stringify({format:'hexproj',binary:{hash:'notes',embedded:false},user:{comments:['right'],names:['desk']}});
  const packed=await packVersion(text), [first]=await saveVersion(db,owner,'one',packed,guard);
  const partKey=value=>JSON.stringify(['hex.named-versions.v1',owner,'part',[...packed.unique].find(([,p])=>p===JSON.stringify([value]))[0]]);
  await backend.saveProject(partKey('right'),'["wrong"]');
  await new Promise((resolve,reject)=>{
    const tx=db.transaction(NOTES_STORE_PROJECTS,'readwrite');
    tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error);
    tx.objectStore(NOTES_STORE_PROJECTS).delete(partKey('desk'));
  });
  await assert.rejects(readVersion(db,owner,first.id,guard),{code:'HEX_VERSION_INCOMPLETE'});
  const before=await listVersions(db,owner,guard); stats.failPutAfter=stats.puts+1;
  await assert.rejects(saveVersion(db,owner,'quota',packed,guard),'failed repair must not publish');
  stats.failPutAfter=Infinity;
  assert.deepEqual(await listVersions(db,owner,guard),before);
  const puts=stats.puts,[second]=await saveVersion(db,owner,'two',packed,guard);
  assert.equal(stats.puts-puts,3,'two damaged parts and the new manifest only');
  for(const row of [first,second]) assert.equal(await readVersion(db,owner,row.id,guard),text);
});

test('mutation of a named pack inspection cannot poison a committed shared part', async () => {
  const {packVersion,saveVersion,readVersion}=await import('../js/project/named-versions.js');
  const {factory}=createMockIndexedDB(), db=await new NotesIdbBackend({indexedDB:factory}).open(),guard=()=>{};
  const text=JSON.stringify({format:'hexproj',binary:{hash:'toy',embedded:false},user:{comments:['right']}});
  const a=await packVersion(text),[old]=await saveVersion(db,'toy','old',a,guard);
  const b=await packVersion(text),pending=saveVersion(db,'toy','new',b,guard);
  const [hash]=[...b.unique].find(([,payload])=>payload==='["right"]');
  b.unique.set(hash,'["wrong"]'); b.refs.find(ref=>ref.hash===hash).path[1]='wrong';
  const [recent]=await pending;
  for(const v of [old,recent])assert.equal(await readVersion(db,'toy',v.id,guard),text);
  const portable=structuredClone(b),[third]=await saveVersion(db,'toy','from clone',portable,guard);
  assert.equal(await readVersion(db,'toy',third.id,guard),text);
  portable.unique.set(hash,'["wrong"]');
  await assert.rejects(saveVersion(db,'toy','fake',portable,guard),{code:'HEX_VERSION_INVALID'});
});

test('recorded damage survives reopen, unrelated saves, deletion and failed repair',async()=>{
  const {packVersion,saveVersion,readVersion,deleteVersion}=await import('../js/project/named-versions.js');
  const {factory,stats}=createMockIndexedDB(),start=()=>new NotesIdbBackend({indexedDB:factory}),owner='prefs',guard=()=>{};
  const fixture=value=>JSON.stringify({format:'hexproj',binary:{hash:'sample',embedded:false},user:{comments:[value]}});
  const p=await packVersion(fixture('one')),q=await packVersion(fixture('two')),b=start(),db=await b.open();
  const [old]=await saveVersion(db,owner,'old',p,guard),[other]=await saveVersion(db,owner,'same',p,guard);
  const [hash]=[...p.unique].find(([,v])=>v==='["one"]');
  const key=JSON.stringify(['hex.named-versions.v1',owner,'part',hash]);
  await b.saveProject(key,'["bad"]');
  stats.failQuotaOnPut=true;
  await assert.rejects(readVersion(db,owner,old.id,guard),{code:'HEX_VERSION_REPAIR_MARK_FAILED'});
  stats.failQuotaOnPut=false;
  await assert.rejects(readVersion(db,owner,old.id,guard),{code:'HEX_VERSION_INCOMPLETE'});
  await b.close(); const reopened=await start().open();
  const [independent]=await saveVersion(reopened,owner,'other',q,guard);
  assert.equal(await readVersion(reopened,owner,independent.id,guard),fixture('two'));
  await deleteVersion(reopened,owner,old.id,guard);
  stats.failQuotaOnPut=true;
  await assert.rejects(saveVersion(reopened,owner,'no room',p,guard));
  stats.failQuotaOnPut=false;
  const [latest]=await saveVersion(reopened,owner,'repair',structuredClone(p),guard);
  for(const v of [other,latest])assert.equal(await readVersion(reopened,owner,v.id,guard),fixture('one'));
});

test('a delayed ordinary note snapshot cannot revive pre-clear text after another writer edits', async () => {
  const { factory } = createMockIndexedDB();
  const client = () => new NotesIdbBackend({ indexedDB: factory });
  const a = client(), b = client();
  for (const chunkSize of [1, 128]) {
    const id = 'notes-' + chunkSize;
    // No clear has happened in this document, even if no base was known.
    await a.replaceStore(id, { baseRevision:-1, entries:{ comments:{ initial:'before clear' } } }, { chunkSize });
    assert.equal((await a.loadStore(id)).entries.comments.get('initial'), 'before clear');
    const { revision: before } = await a.putDelta(id, 'comments', 'old', 'discarded');
    const { revision: clear } = await b.clearStore(id);
    await b.putDelta(id, 'comments', 'new', 'fresh');
    const stale = { entries: { comments: { old: 'discarded', extra: 'also stale' } }, baseRevision: before };
    await a.replaceStore(id, stale, { chunkSize });
    let saved = await client().loadStore(id);
    assert.deepEqual([...saved.entries.comments], [['new', 'fresh']]);
    assert.equal(saved.meta.cleared, false);
    // An explicit user edit survives, but the rest of its old snapshot does not.
    await a.replaceStore(id, { ...stale, localDirty: { 'comments:old': { value: 'recreated on purpose' } } }, { chunkSize });
    saved = await client().loadStore(id);
    assert.deepEqual(Object.fromEntries(saved.entries.comments), { new: 'fresh', old: 'recreated on purpose' });
    // A snapshot starting exactly at the clear revision is not pre-clear.
    await a.replaceStore(id, { entries:{ comments:{ added:'after clear' } }, baseRevision:clear }, { chunkSize });
    assert.equal((await a.loadStore(id)).entries.comments.get('added'), 'after clear');
  }
});

// Pause a backend after the selected transaction really committed, before it
// can schedule another one. Use two independent connections, not two tasks
// waiting for the same single-writer queue.
async function pauseCommittedBatch(backend) {
  const db = await backend.open(), original = db.transaction;
  let arrived, release;
  const paused = new Promise(resolve => { arrived = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  db.transaction = function(stores, mode) {
    const tx = original.call(this, stores, mode);
    if (mode === 'readwrite' && stores.includes(NOTES_STORE_ENTRIES)) {
      db.transaction = original;
      let callback;
      Object.defineProperty(tx, 'oncomplete', {
        set(fn) { callback = fn; },
        get() { return event => { arrived(); resumed.then(() => callback.call(tx, event)); }; },
      });
    }
    return tx;
  };
  return { paused, release };
}

test('REG-NOTES-BULK-CLEAR: a retired save never publishes over clear or deletes a newer staged save', async () => {
  for (const replace of [false, true]) {
    const {factory} = createMockIndexedDB();
    const client = () => new NotesIdbBackend({indexedDB:factory});
    const a = client(), b = client(), id = 'published-text';
    const {revision:base} = await a.putDelta(id, 'comments', 'kept', 'original');
    const stale = {baseRevision:base, comments:{a:'a', b:'b', c:'c'}};
    const blockOld = await pauseCommittedBatch(a);
    const writeOld = a.replaceStore(id, stale, {replace,chunkSize:1});
    await blockOld.paused;
    const clear = await b.clearStore(id);
    const blockNew = await pauseCommittedBatch(b);
    const writeNew = b.replaceStore(id, {baseRevision:clear.revision, comments:{kept:'fresh', b:'new b'}}, {chunkSize:1});
    await blockNew.paused;
    const noStale = assert.rejects(writeOld, /notes-snapshot-cleared/);
    blockOld.release();
    try { await noStale; } finally { blockNew.release(); }
    const fresh = await writeNew;
    const read = async () => {
      const reopened = client();
      try { return await reopened.loadStore(id); } finally { await reopened.close(); }
    };
    let result = await read();
    assert.deepEqual(Object.fromEntries(result.entries.comments), {kept:'fresh', b:'new b'});
    assert.equal(result.meta.revision, fresh.revision);
    assert.equal(result.meta.lastClearRevision, clear.revision);
    await a.replaceStore(id, stale, {chunkSize:1}); // ordinary retry, not a new intent
    result = await read();
    assert.deepEqual(Object.fromEntries(result.entries.comments), {kept:'fresh', b:'new b'});
    await a.replaceStore(id, {...stale, localDirty:{'comments:a':{value:'explicit fresh change'}}}, {chunkSize:1});
    assert.deepEqual(Object.fromEntries((await read()).entries.comments), {kept:'fresh', b:'new b', a:'explicit fresh change'});
    await Promise.all([a.close(),b.close()]);
  }
});

test('REG-NOTES-BULK-CLEAR: a stale metadata commit cannot rewind revision and let an old snapshot equal a later clear', async () => {
  const {factory} = createMockIndexedDB();
  const a = new NotesIdbBackend({indexedDB:factory}), b = new NotesIdbBackend({indexedDB:factory}), id = 'revision-monotonicity';
  const {revision:base} = await a.putDelta(id, 'comments', 'a', 'original');
  const barrier = await pauseCommittedBatch(a);
  const pending = a.replaceStore(id, {baseRevision:base, comments:{x:'x',y:'y'}}, {chunkSize:1});
  await barrier.paused;
  await b.putDelta(id, 'comments', 'first', 'one');
  await b.putDelta(id, 'comments', 'second', 'two');
  const seen = await b.loadStore(id);
  const rejected = assert.rejects(pending, /notes-snapshot-changed/);
  barrier.release();
  await rejected;
  const cleared = await b.clearStore(id);
  assert.ok(cleared.revision > seen.meta.revision);
  await a.replaceStore(id,{baseRevision:seen.meta.revision,comments:seen.entries.comments},{chunkSize:1});
  assert.equal((await b.loadStore(id)).entries.comments.size,0);
  await Promise.all([a.close(),b.close()]);
});

// REG-NAMED-UNREAD (#10282): storage damage need not have been discovered
// by an earlier read. A new generation must never inherit that damage.
test('a named save verifies shared rows before reuse even without a prior read', async () => {
  const {packVersion, saveVersion, readVersion} = await import('../js/project/named-versions.js');
  const {factory, stats} = createMockIndexedDB();
  const backend = new NotesIdbBackend({indexedDB:factory});
  const db = await backend.open(), guard = () => {}, owner = 'unread';
  const text = JSON.stringify({format:'hexproj', binary:{hash:'unread',embedded:false}, user:{names:['desk'], comments:['right']}});
  const packed = await packVersion(text);
  const [first] = await saveVersion(db, owner, 'one', packed, guard);
  const part = value => JSON.stringify(['hex.named-versions.v1', owner, 'part',
    [...packed.unique].find(([, payload]) => payload === JSON.stringify([value]))[0]]);
  await backend.saveProject(part('right'), '["wrong"]');
  await new Promise((resolve, reject) => {
    const tx = db.transaction(NOTES_STORE_PROJECTS, 'readwrite');
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
    tx.objectStore(NOTES_STORE_PROJECTS).delete(part('desk'));
  });
  const before = stats.puts;
  const [second] = await saveVersion(db, owner, 'two', packed, guard);
  for (const row of [second, first]) assert.equal(await readVersion(db, owner, row.id, guard), text);
  assert.equal(stats.puts - before, 3, 'write just two repairs and the manifest');
  await backend.close();
});

// REG-NOTES-CLEAR-BASE (#10282): a successful receipt advances the writer
// revision, but does not replace the stale snapshot held by an offline tab.
test('queued and repeated saves cannot restore notes removed in another tab', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'repeated-clear';
  await remote.putDelta(id, 'comments', 'old', 'before');
  const notes = new NoteStore(id, [], {idb:backend(), enableSync:false, storage:null});
  await notes.hydrateFromIdb();
  assert.equal(notes.comments.get('old'), 'before');
  await remote.clearStore(id);
  await remote.putDelta(id, 'comments', 'new', 'after');
  assert.equal(notes.save(), true);
  assert.equal(notes.save(), true);
  await notes.flush();
  assert.equal(notes.lastSaveError, null);
  assert.equal(await notes.saveAsync(), true);
  assert.deepEqual([...((await remote.loadStore(id)).entries.comments)], [['new', 'after']]);
});

// REG-NOTES-CLEAR-STRUCTS (#10282): TypeStore mutates the array in place.
// Retain an added structure and the remote edits, never the old array.
test('a structure added after a remote clear survives without restoring old structures', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { TypeStore } = await import('../js/types-legacy.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'struct-clear';
  await remote.replaceStore(id, {structs:[{name:'Retired', members:[]}]});
  const notes = new NoteStore(id, [], {idb:backend(), enableSync:false, storage:null});
  await notes.hydrateFromIdb();
  assert.equal(notes.structs[0].name, 'Retired');
  await remote.clearStore(id);
  await remote.putDelta(id, 'comments', 'new', 'after');
  await remote.replaceStore(id, {structs:[{name:'Remote', members:[]}]});
  const types = new TypeStore(notes);
  types.add('Local', []);
  await notes.flush();
  assert.equal(notes.lastSaveError, null);
  for (let i = 0; i < 2; i++) {
    const loaded = await remote.loadStore(id);
    assert.deepEqual(loaded.meta.structs.map(s => s.name).sort(), ['Local','Remote']);
    assert.equal(loaded.entries.comments.get('new'), 'after');
    assert.equal(await notes.saveAsync(), true);
  }
});

// REG-NOTES-CLEAR-BASE (#10282): delta receipts are not full snapshots either.
test('a local delta after a remote clear does not authorize stale rows on save', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'clear-delta';
  await remote.putDelta(id, 'comments', 'old', 'before');
  const notes = new NoteStore(id, [], {idb:backend(), enableSync:false, storage:null});
  await notes.hydrateFromIdb();
  await remote.clearStore(id);
  assert.equal(notes.setComment('1234', 'local'), true);
  await notes.flush();
  assert.equal(await notes.saveAsync(), true);
  assert.deepEqual([...((await remote.loadStore(id)).entries.comments.values())], ['local']);
});

// REG-NOTES-EXPLICIT-TYPE (#10282): imports use raw keys (no ":field"
// suffix). A delta receipt after another tab cleared the store must
// neither drop a subsequent edit nor bring back untouched signatures.
test('explicit workbench signatures and deletions survive a remote clear and later delta', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'clear-signatures';
  await remote.putDelta(id, 'types', '0x10', 'retired');
  await remote.putDelta(id, 'types', '0x20', 'before');
  const notes = new NoteStore(id, [], {idb:backend(), enableSync:false, storage:null});
  await notes.hydrateFromIdb();
  await remote.clearStore(id);
  await remote.putDelta(id, 'types', '0x40', 'remote');
  assert.equal(notes.setComment('1234', 'local'), true);
  await notes.flush();
  assert.equal(notes.types.get('0x10'), 'retired');
  for (const [key, signature] of [['0x20', 'changed'], ['0x30', 'imported']]) {
    notes.types.set(key, signature);
    notes.markTypeEdited(key);
  }
  assert.equal(await notes.saveAsync(), true);
  const loaded = await remote.loadStore(id);
  assert.deepEqual([...loaded.entries.types].sort(), [['0x20','changed'], ['0x30','imported'], ['0x40','remote']]);
  assert.deepEqual([...loaded.entries.comments.values()], ['local']);
  notes.types.delete('0x30');
  notes.markTypeEdited('0x30');
  assert.equal(notes.dirty, true);
  assert.equal(await notes.saveAsync(), true);
  assert.deepEqual([...(await remote.loadStore(id)).entries.types].sort(), [['0x20','changed'], ['0x40','remote']]);
  await remote.clearStore(id);
  assert.equal(await notes.saveAsync(), true);
  assert.equal((await remote.loadStore(id)).entries.types.size, 0);
});

// REG-NOTES-CLEAR-STRUCTS (#10282): conflicting changes must reject the
// whole save before even explicit note edits reach the database.
test('a conflicting structure after clear rejects the save without partial edits', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'struct-conflict';
  await remote.putDelta(id, 'comments', 'old', 'before');
  const notes = new NoteStore(id, [], {idb:backend(), enableSync:false, storage:null});
  await notes.hydrateFromIdb();
  await remote.clearStore(id);
  const structs = [{name:'Same', members:[]}];
  await remote.replaceStore(id, {structs});
  notes.structs.push({name:'Same', members:[{name:'local'}]});
  assert.equal(notes.setComment('1234', 'local', {save:false}), true);
  assert.equal(await notes.saveAsync(), false);
  assert.match(notes.lastSaveError.message, /notes-structure-conflict/);
  const loaded = await remote.loadStore(id);
  assert.deepEqual(loaded.meta.structs, structs);
  assert.equal(loaded.entries.comments.size, 0);
  assert.equal(notes.dirty, true);
});

// REG-NOTES-CLEAR-STRUCTS (#10282): edits after enqueue must neither leak
// into that write nor mutate the baseline used by a subsequent save.
test('a structure alone revives the cleared store and queued members are detached', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'struct-queued';
  await remote.putDelta(id, 'comments', 'old', 'before');
  const notes = new NoteStore(id, [], {idb:backend(), enableSync:false, storage:null});
  await notes.hydrateFromIdb();
  await remote.clearStore(id);
  notes.structs.push({name:'Added', members:[]});
  assert.equal(notes.save(), true);
  notes.structs[0].members.push({name:'later'});
  await notes.flush();
  const first = await remote.loadStore(id);
  assert.equal(first.meta.cleared, false);
  assert.deepEqual(first.meta.structs, [{name:'Added', members:[]}]);
  assert.equal(await notes.saveAsync(), true);
  const second = await remote.loadStore(id);
  assert.deepEqual(second.meta.structs, [{name:'Added', members:[{name:'later'}]}]);
  assert.equal(second.entries.comments.size, 0);
});

// REG-NOTES-CLEAR-BASE (#10282): ordinary row OCC still uses the writer
// revision for consecutive full saves without an intervening remote clear.
test('a later full snapshot updates the same row when no clear intervenes', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const idb = new NotesIdbBackend({indexedDB:factory}), id = 'successive-snapshots';
  const notes = new NoteStore(id, [], {idb, enableSync:false, storage:null});
  notes.comments.set('key', 'one');
  assert.equal(await notes.saveAsync(), true);
  notes.comments.set('key', 'two');
  assert.equal(await notes.saveAsync(), true);
  assert.equal((await idb.loadStore(id)).entries.comments.get('key'), 'two');
});

// REG-NOTES-CONFLICT-RECEIPT (#10282): a later delta has its own receipt.
// It cannot make a rejected structure edit durable or authorize its discard.
test('a successful queued delta cannot hide a structure conflict from sync or retry', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'struct-conflict-delta';
  let successes = 0;
  const notes = new NoteStore(id, [], {
    idb:backend(), enableSync:false, storage:null, onSaveSuccess:() => { successes++; },
  });
  await remote.replaceStore(id, {structs:[{name:'Retired', members:[]}]});
  await notes.hydrateFromIdb();
  await remote.clearStore(id);
  const structs = [{name:'Same', members:[]}];
  await remote.replaceStore(id, {structs});
  const local = {name:'Same', members:[{name:'local'}]};
  notes.structs.push(local);
  assert.equal(notes.save(), true);
  assert.equal(notes.setComment('1234', 'local'), true);
  await notes.flush();
  assert.equal(notes.dirty, true);
  assert.equal(notes.lastMutationSaved, false);
  assert.match(notes.lastSaveError.message, /notes-structure-conflict/);
  assert.equal(successes, 0);
  assert.deepEqual([...((await remote.loadStore(id)).entries.comments.values())], ['local']);
  assert.equal(notes.setComment('1234', 'later'), true);
  assert.equal(notes.dirty, true);
  await notes.flush();
  await remote.putDelta(id, 'comments', 'remote', 'other');
  await notes.hydrateFromIdb();
  assert.equal(notes.comments.get('remote'), 'other');
  assert.equal(notes.structs[1], local);
  assert.equal(await notes.saveAsync(), false);
  assert.deepEqual((await remote.loadStore(id)).meta.structs, structs);
  assert.equal(successes, 0);
  local.name = 'Resolved';
  assert.equal(await notes.saveAsync(), true);
  assert.deepEqual((await remote.loadStore(id)).meta.structs, [...structs, local]);
  assert.equal(notes.dirty, false);
  assert.equal(notes.lastSaveError, null);
  assert.equal(notes.lastMutationSaved, true);
  assert.equal(successes, 1);
});

// REG-NOTES-CONFLICT-RECEIPT (#10282): an empty list can itself be an
// unsaved deletion. A hydrate must not replace it or advance its diff base.
test('a conflicting structure deletion survives hydrate until explicit discard', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const backend = () => new NotesIdbBackend({indexedDB:factory});
  const remote = backend(), id = 'struct-conflict-delete';
  const notes = new NoteStore(id, [], {idb:backend(), enableSync:false, storage:null});
  await remote.replaceStore(id, {structs:[{name:'Same', members:[]}]});
  await notes.hydrateFromIdb();
  await remote.clearStore(id);
  const structs = [{name:'Same', members:[{name:'new'}]}];
  await remote.replaceStore(id, {structs});
  notes.structs.length = 0;
  assert.equal(await notes.saveAsync(), false);
  await notes.hydrateFromIdb();
  assert.deepEqual(notes.structs, []);
  assert.equal(await notes.saveAsync(), false);
  assert.deepEqual((await remote.loadStore(id)).meta.structs, structs);
  assert.equal(await notes.clear({durable:true}), true);
  assert.equal(notes.dirty, false);
  assert.equal(notes.lastSaveError, null);
  assert.deepEqual((await remote.loadStore(id)).meta.structs, []);
});

// REG-NOTES-STRUCT-SYNC (#10282): a pending signature is unrelated to
// structures. The open TypeStore and its diff base must both follow hydration.
test('a pending signature does not mask structures synchronized from another tab', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { TypeStore } = await import('../js/types-legacy.js');
  const { factory } = createMockIndexedDB();
  const remote = new NotesIdbBackend({indexedDB:factory}), id = 'pending-signature';
  const notes = new NoteStore(id, [], {idb:new NotesIdbBackend({indexedDB:factory}), enableSync:false, storage:null});
  const a = {name:'A', members:[]}, b = {name:'B', members:[]};
  await remote.replaceStore(id, {structs:[a]});
  await notes.hydrateFromIdb();
  const editor = new TypeStore(notes);
  notes.types.set('0x10', 'int sig(void)');
  notes.markTypeEdited('0x10');
  await remote.replaceStore(id, {structs:[a,b]});
  await notes.hydrateFromIdb();
  assert.deepEqual(notes.structs, [a,b]);
  assert.deepEqual(editor.list(), [a,b]);
  assert.equal(notes.dirty, true);
  assert.equal(await notes.saveAsync(), true);
  const loaded = await remote.loadStore(id);
  assert.deepEqual(loaded.meta.structs, [a,b]);
  assert.equal(loaded.entries.types.get('0x10'), 'int sig(void)');
  // An unsaved deletion, even of every structure, is a real local edit.
  notes.structs.length = 0;
  notes.dirty = true;
  await notes.hydrateFromIdb();
  assert.deepEqual(notes.structs, []);
  assert.equal(await notes.saveAsync(), true);
  assert.deepEqual((await remote.loadStore(id)).meta.structs, []);
});

// REG-NOTES-STRUCT-SYNC: a remote commit can also beat its notification.
// A retry must preserve disjoint changes and reject competing member edits.
test('ordinary saves merge unsynchronized structure edits against the last local snapshot', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const remote = new NotesIdbBackend({indexedDB:factory}), id = 'ordinary-merge';
  const notes = new NoteStore(id, [], {idb:new NotesIdbBackend({indexedDB:factory}), enableSync:false, storage:null});
  const a = {name:'A', members:[]}, b = {name:'B', members:[]};
  await remote.replaceStore(id, {structs:[a]});
  await notes.hydrateFromIdb();
  const local = {name:'A', members:[{name:'local'}]};
  notes.structs[0].members.push({name:'local'});
  await remote.replaceStore(id, {structs:[a,b]});
  await notes.hydrateFromIdb();
  assert.deepEqual(notes.structs[0], local);
  assert.equal(await notes.saveAsync(), true);
  assert.equal(await notes.saveAsync(), true);
  assert.deepEqual((await remote.loadStore(id)).meta.structs, [local,b]);
  const other = {name:'A', members:[{name:'other'}]};
  await remote.replaceStore(id, {structs:[other,b]});
  notes.structs[0].members.push({name:'more'});
  assert.equal(await notes.saveAsync(), false);
  assert.match(notes.lastSaveError.message, /notes-structure-conflict/);
  assert.deepEqual((await remote.loadStore(id)).meta.structs, [other,b]);
});

// REG-NOTES-STRUCT-SYNC: TypeStore.add() writes back its retained array.
test('an open structure editor cannot restore the old array after clear', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { TypeStore } = await import('../js/types-legacy.js');
  for (const external of [false, true]) {
    const { factory } = createMockIndexedDB();
    const remote = new NotesIdbBackend({indexedDB:factory}), id = 'open-editor';
    const notes = new NoteStore(id, [], {idb:new NotesIdbBackend({indexedDB:factory}), enableSync:false, storage:null});
    await remote.replaceStore(id, {structs:[{name:'Retired', members:[]}]});
    await notes.hydrateFromIdb();
    const editor = new TypeStore(notes);
    if (external) {
      const { revision } = await remote.clearStore(id);
      notes._handleBroadcastMessage({tabId:'other', storeId:id, op:'clear', idbRev:revision});
    } else {
      assert.equal(await notes.clear({durable:true}), true);
    }
    editor.add('New', []);
    await notes.flush();
    assert.deepEqual((await remote.loadStore(id)).meta.structs.map(s => s.name), ['New']);
  }
});

// REG-NOTES-STRUCT-SYNC: an empty database is not a deletion of the
// localStorage structures whose first migration failed.
test('retrying a failed initial migration keeps legacy structures', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB();
  const idb = new NotesIdbBackend({indexedDB:factory}), id = 'legacy-struct';
  const structs = [{name:'Original', members:[]}];
  const storage = {length:0, getItem:key => key === 'hex.notes.' + id ? JSON.stringify({v:2,structs}) : null};
  const notes = new NoteStore(id, [], {idb, storage, enableSync:false});
  assert.deepEqual(notes.structs, structs);
  const write = idb.seedIfMissing.bind(idb);
  idb.seedIfMissing = async () => { throw new Error('migration failed'); };
  assert.match((await notes.hydrateFromIdb()).error.message, /migration failed/);
  idb.seedIfMissing = write;
  assert.equal(await notes.saveAsync(), true);
  assert.deepEqual((await idb.loadStore(id)).meta.structs, structs);
  await notes.hydrateFromIdb();
  assert.deepEqual(notes.structs, structs);
});

// #10290: recovering a failed automatic migration must not seed a partial
// delta over the older format's complete note set and Original structure.
for (const scenario of ['seed-failed', 'read-only-miss', 'peer-won', 'empty-legacy']) {
  test('delta restore gives unfinished localStorage migration priority: ' + scenario, async () => {
    const [{ NoteStore }, { App }] = await Promise.all([import('../js/names.js'), import('../js/app.js')]);
    const { factory } = createMockIndexedDB();
    const idb = new NotesIdbBackend({ indexedDB: factory }), id = 'legacy-retry-' + scenario;
    const structs = [{ name: 'Original', members: [] }];
    const legacy = scenario === 'empty-legacy' ? { v: 2 } : { v: 2, comments: { 7: 'original memo' }, structs };
    const storage = { length: 0, getItem: key => key === 'hex.notes.' + id ? JSON.stringify(legacy) : null };
    const notes = new NoteStore(id, [], { idb, storage, enableSync: false }), info = {};
    const seed = idb.seedIfMissing.bind(idb), load = idb.loadStore.bind(idb);
    const errors = [];
    const app = Object.assign(Object.create(App.prototype), {
      backend: { gen: 1 }, store: { get: k => k === 'fileInfo' ? info : 0, set() {} }, notes,
      _currentDeltaKey: () => id, _isEphemeralMode: () => false,
      deltaSession: { load: async () => ({ savedCount: 1, delta: { comments: { 7: 'older backup' } } }) },
      _applyDeltaRecord() {}, _reportRestoreError: error => errors.push(error),
    });
    try {
      if (scenario === 'read-only-miss') {
        idb.loadStore = async () => { throw new Error('temporary read failure'); };
        assert.ok((await notes.hydrateFromIdb()).error);
        idb.loadStore = load;
        await notes.hydrateFromIdb({ migrate: false });
        assert.equal(notes.canRestoreNotesFromMirror, false);
        assert.equal(notes.canCaptureNotesMirror, false);
      } else {
        idb.seedIfMissing = async () => { throw new Error('temporary migration failure'); };
        assert.ok((await notes.hydrateFromIdb()).error);
        idb.seedIfMissing = seed;
      }
      if (scenario === 'peer-won') await idb.putDelta(id, 'comments', '7', 'peer');
      assert.ok(await app.restoreDeltaSession());
      assert.deepEqual(errors, []);
      const stored = await load(id);
      const expected = scenario === 'peer-won' ? 'peer' : scenario === 'empty-legacy' ? 'older backup' : 'original memo';
      assert.equal(notes.comment('7'), expected);
      assert.equal(stored.entries.comments.get('7'), expected);
      assert.deepEqual(stored.meta.structs, expected === 'original memo' ? structs : []);
      assert.deepEqual(notes.structs, stored.meta.structs);
      assert.equal(notes.canCaptureNotesMirror, true);
    } finally {
      idb.seedIfMissing = seed;
      idb.loadStore = load;
      notes.dispose();
      await idb.close();
    }
  });
}

test('a recovered full read signals even an empty primary, not ordinary misses', async () => {
  const { NoteStore } = await import('../js/names.js');
  const { factory } = createMockIndexedDB(), idb = new NotesIdbBackend({ indexedDB: factory });
  const notes = new NoteStore('read-recovered', [], { idb, storage: null, enableSync: false });
  const load = idb.loadStore.bind(idb), events = [];
  notes.onChange = e => events.push([e.kind, e.detail.source]);
  try {
    await notes.hydrateFromIdb();
    assert.deepEqual(events, []);
    idb.loadStore = async () => { throw new Error('temporary read failure'); };
    assert.ok((await notes.hydrateFromIdb()).error);
    idb.loadStore = load;
    await notes.hydrateFromIdb({ migrate: false });
    await notes.hydrateFromIdb({ migrate: false });
    assert.deepEqual(events, [['remote-sync', 'idb-hydrate']]);
  } finally { notes.dispose(); await idb.close(); }
});

// REG-MEMO-CAS / REG-MEMO-PASSIVE. Authored text only: never let a
// point receipt on a different key certify a stale snapshot or a peer edit.
test('ordinary note drafts retain text on same-key peer update or delete',async()=>{
  const {NoteStore}=await import('../js/names.js');
  for(const peerValue of ['peer text',null]){
    const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory}),b=new NotesIdbBackend({indexedDB:factory});
    const id='plain-conflict';
    await b.putDelta(id,'comments','7','initial text');
    const notes=new NoteStore(id,[],{idb:a,enableSync:false,storage:null});
    await notes.hydrateFromIdb();
    await b.putDelta(id,'comments','7',peerValue);
    notes.setComment('7','my unsaved draft');
    await notes.flush();
    assert.equal(await notes.confirmPrimarySave(),false);
    assert.equal(notes.comment('7'),'my unsaved draft');
    assert.equal((await b.loadStore(id)).entries.comments.get('7')??null,peerValue);
    await notes.hydrateFromIdb();
    assert.equal(notes.persistenceEntries('comments').get('7')??null,peerValue);
    assert.equal(await notes.saveAsync(),false);
    notes.setComment('7','explicit new draft');
    await notes.flush();
    assert.equal(await notes.confirmPrimarySave(),true);
    assert.equal((await b.loadStore(id)).entries.comments.get('7'),'explicit new draft');
    notes.dispose();await a.close();await b.close();
  }
});
test('unrelated point receipt cannot authorize an older passive ordinary comment',async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory}),b=new NotesIdbBackend({indexedDB:factory});
  await b.putDelta('plain-passive','comments','7','old text');
  const notes=new NoteStore('plain-passive',[],{idb:a,enableSync:false,storage:null});
  await notes.hydrateFromIdb();
  const changed=await b.putDelta('plain-passive','comments','7','peer latest');
  notes.setComment('9','my unrelated text');
  await notes.flush();
  assert.equal(await notes.saveAsync(),true);
  assert.equal((await b.loadStore('plain-passive')).entries.comments.get('7'),'peer latest');
  await b.replaceStore('plain-passive',{baseRevision:changed.revision+1,snapshotRevision:changed.revision-1,
    tombstones:new Map([['comments:7',{rev:800,updatedAt:Date.now()+1e6}]])});
  assert.equal((await b.loadStore('plain-passive')).entries.comments.get('7'),'peer latest');
  notes.dispose();await a.close();await b.close();
});
test('automatic memo seed checks primary and row absence inside the committing transaction',async()=>{
  const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory}),b=new NotesIdbBackend({indexedDB:factory});
  for(const peerOp of ['write','clear','delete']){
    const id='plain-seed-'+peerOp;
    assert.equal((await a.loadStore(id)).found,false);
    if(peerOp==='write')await b.putDelta(id,'comments','9','new text');
    if(peerOp==='clear')await b.clearStore(id);
    if(peerOp==='delete')await b.putDelta(id,'comments','7',null);
    assert.equal((await a.seedIfMissing(id,{comments:{7:'old backup'}})).seeded,false);
    const after=await b.loadStore(id);
    assert.equal(after.entries.comments.has('7'),false);
    if(peerOp==='write')assert.equal(after.entries.comments.get('9'),'new text');
  }
  // The lightweight IDB mock does not serialize overlapping readwrite
  // transactions across connections; real two-tab concurrency is covered
  // by the independent Chromium fixture. Here exercise ordered receipts.
  const x=await a.seedIfMissing('plain-race',{comments:{7:'first'}});
  const y=await b.seedIfMissing('plain-race',{comments:{9:'second'}});
  assert.equal([x,y].filter(r=>r.seeded).length,1);
  assert.equal((await a.loadStore('plain-race')).entries.comments.size,1);
  await a.close();await b.close();
});
test('older absent-key draft cannot cross a later explicit replacement',async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory}),b=new NotesIdbBackend({indexedDB:factory});
  const id='plain-aba';
  await b.putDelta(id,'comments','1','initial');
  const notes=new NoteStore(id,[],{idb:a,enableSync:false,storage:null});
  await notes.hydrateFromIdb();
  notes.setComment('9','older absent draft',{save:false});
  await notes._localDirty.get('comments:9').commentBasis.witness?.ready;
  await b.replaceStore(id,{comments:{1:'new replacement'}},{replace:true});
  assert.equal(await notes.saveAsync(),false);
  assert.equal(notes.comment('9'),'older absent draft');
  assert.equal((await b.loadStore(id)).entries.comments.has('9'),false);
  notes.dispose();await a.close();await b.close();
});

test('automatic ordinary memo mirrors wait through unconfirmed clear and replacement',async()=>{
  const {NoteStore}=await import('../js/names.js');
  for (const operation of ['clear','replace']){
    const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory});
    const id='plain-mirror-'+operation;
    await a.putDelta(id,'comments','7','committed text');
    const notes=new NoteStore(id,[],{idb:a,enableSync:false,storage:null});
    await notes.hydrateFromIdb();
    let release;const barrier=new Promise(r=>release=r);
    const method=operation==='clear'?'clearStore':'replaceStore';
    const original=a[method].bind(a);
    a[method]=async()=>{await barrier;throw new DOMException('plain memo quota','QuotaExceededError')};
    if(operation==='clear')notes.clear();
    else notes.replaceAll({comments:{7:'pending replacement'}});
    assert.equal(notes.canCaptureNotesMirror,false);
    release();await notes.flush();
    assert.equal(await notes.confirmPrimarySave(),false);
    a[method]=original;
    await notes.hydrateFromIdb({migrate:false});
    assert.equal(notes.comment('7'),'committed text');
    assert.equal(notes.persistenceEntries('comments').get('7'),'committed text');
    assert.equal(notes.canCaptureNotesMirror,true);
    notes.dispose();await a.close();
  }
});

test('a queued full save does not conflict with its own committed ordinary edit',async()=>{
  const {NoteStore}=await import('../js/names.js');
  for (const newer of [false,true]){
    const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory});
    const id='plain-self-'+newer;
    await a.putDelta(id,'comments','1','old');
    const notes=new NoteStore(id,[],{idb:a,enableSync:false,storage:null});
    await notes.hydrateFromIdb();
    let release;const barrier=new Promise(r=>release=r);
    const original=a.putDelta.bind(a);
    a.putDelta=async(...args)=>{await barrier;return original(...args)};
    notes.setComment('1','first');
    const bulk=notes.saveAsync();
    if(newer)notes.setComment('1','second');
    release();const ok=await bulk;await notes.flush();
    assert.equal(ok,!newer);
    assert.equal(await notes.confirmPrimarySave(),true);
    assert.equal((await a.loadStore(id)).entries.comments.get('1'),newer?'second':'first');
    assert.equal(notes.comment('1'),newer?'second':'first');
    notes.dispose();await a.close();
  }
});

test('failed clear recovers confirmed notes before its negative receipt and a later edit',async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory});
  const id='plain-failed-clear';
  await a.putDelta(id,'comments','1','old note');
  await a.putDelta(id,'names','1','old_label');
  const notes=new NoteStore(id,[],{idb:a,storage:null,enableSync:false});
  await notes.hydrateFromIdb();
  const original=a.clearStore.bind(a);
  a.clearStore=async()=>{throw new DOMException('clear quota failure','QuotaExceededError')};
  assert.equal(await notes.clear({durable:true}),false);
  assert.equal(notes.comment('1'),'old note');
  assert.equal(notes.nameOf('1'),'old_label');
  assert.equal(notes.canCaptureNotesMirror,true);
  a.clearStore=original;
  notes.setComment('2','new later note');
  await notes.flush();
  assert.deepEqual(Object.fromEntries((await a.loadStore(id)).entries.comments),{'1':'old note','2':'new later note'});
  notes.dispose();await a.close();
});

test('a draft entered while an attempted clear fails never silently adopts its fence',async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {factory}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory});
  const id='plain-failed-clear-draft';
  await a.putDelta(id,'comments','1','old note');
  const notes=new NoteStore(id,[],{idb:a,storage:null,enableSync:false});
  await notes.hydrateFromIdb();
  let release;const gate=new Promise(resolve=>release=resolve);
  a.clearStore=async()=>{await gate;throw new DOMException('clear quota failure','QuotaExceededError')};
  const clearing=notes.clear({durable:true});
  notes.setComment('9','draft during failure');
  release();assert.equal(await clearing,false);
  await notes.flush();
  assert.equal(notes.comment('1'),'old note');
  assert.equal(notes.comment('9'),'draft during failure');
  assert.equal((await a.loadStore(id)).entries.comments.has('9'),false);
  assert.equal(await notes.confirmPrimarySave(),false);
  notes.setComment('9','deliberately re-edited');
  await notes.flush();
  assert.equal((await a.loadStore(id)).entries.comments.get('9'),'deliberately re-edited');
  notes.dispose();await a.close();
});

test('reserved native-style point never acknowledges a failed ordinary comment put',async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {factory,stats}=createMockIndexedDB(),a=new NotesIdbBackend({indexedDB:factory});
  const id='plain-reserved-quota';
  await a.putDelta(id,'comments','1','old note');
  let successes=0;
  const notes=new NoteStore(id,[],{idb:a,enableSync:false,storage:null,onSaveSuccess:()=>successes++});
  await notes.hydrateFromIdb();
  // Do not wrap putDelta: this exercises the idle reservation path.
  stats.failQuotaOnPut=true;
  notes.setComment('1','failed draft');
  await notes.flush();
  assert.equal(await notes.confirmPrimarySave(),false);
  assert.equal(successes,0);
  assert.equal(notes.comment('1'),'failed draft');
  assert.equal(notes.persistenceEntries('comments').get('1'),'old note');
  stats.failQuotaOnPut=false;
  assert.equal((await a.loadStore(id)).entries.comments.get('1'),'old note');
  notes.setComment('1','explicit retry');
  await notes.flush();
  assert.equal(await notes.confirmPrimarySave(),true);
  assert.equal((await a.loadStore(id)).entries.comments.get('1'),'explicit retry');
  notes.dispose();await a.close();
});

// REG-COMMENT-SCOPED-RECEIPT (#10285): a staged signature from #10282
// must not turn the committed comment into a failed comment receipt.
test('a comment can commit independently of an unsaved workbench signature',async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {ProductWorkspace}=await import('../js/workspace.js');
  const {factory}=createMockIndexedDB(), idb=new NotesIdbBackend({indexedDB:factory});
  const id='scoped-comment', notes=new NoteStore(id,[],{idb,storage:null,enableSync:false});
  const workspace=Object.assign(Object.create(ProductWorkspace.prototype),{
    app:{notes},isBoundForReset:()=>true,autosave:()=>true,
  });
  await notes.hydrateFromIdb();
  notes.types.set('0x10','int sig(void)');
  notes.markTypeEdited('0x10');
  notes.setComment(7n,'local comment');
  const confirmed=workspace.confirmEditSave({commentAddr:7n});
  const wrongKey=notes.confirmPrimarySave({commentAddr:8n});
  assert.equal(await confirmed,'saved');
  assert.equal(await wrongKey,false);
  assert.equal(await notes.confirmPrimarySave(),false);
  assert.equal(notes.dirty,true);
  const loaded=await idb.loadStore(id);
  assert.equal(loaded.entries.comments.get('7'),'local comment');
  assert.equal(loaded.entries.types.size,0);
  assert.equal(await notes.saveAsync(),true);
  assert.equal((await idb.loadStore(id)).entries.types.get('0x10'),'int sig(void)');
  notes.dispose();await idb.close();
});

// REG-COMMENT-CLEAR-EPOCH (#10285): an old row's receipt must not
// reinstall its revision or consume a post-clear draft's clear ticket.
for(const mode of ['point','snapshot'])for(const timing of ['during','after']){
  test('older '+mode+' receipt cannot invalidate a comment edited '+timing+' clear',async()=>{
    const {NoteStore}=await import('../js/names.js');
    const {factory}=createMockIndexedDB(), idb=new NotesIdbBackend({indexedDB:factory});
    const id='clear-epoch', notes=new NoteStore(id,[],{idb,storage:null,enableSync:false});
    await notes.hydrateFromIdb();
    notes.setComment(1n,'before',{save:mode==='point'});
    if(mode==='snapshot')notes.save();
    const older=notes.confirmPrimarySave({commentAddr:1n});
    const clearing=notes.clear({durable:true});
    if(timing==='during')notes.setComment(1n,'after');
    assert.equal(await clearing,true);
    if(timing==='after')notes.setComment(1n,'after');
    assert.equal(await older,false);
    await notes.flush();
    assert.equal(notes.lastSaveError,null);
    assert.equal((await idb.loadStore(id)).entries.comments.get('1'),'after');
    notes.dispose();await idb.close();
  });
}

test('comment confirmation rejects a same-key successor but ignores other queued writes',async()=>{
  const {NoteStore}=await import('../js/names.js');
  for(const next of [1n,2n]){
    const {factory}=createMockIndexedDB(), idb=new NotesIdbBackend({indexedDB:factory});
    const id='receipt-key', notes=new NoteStore(id,[],{idb,storage:null,enableSync:false});
    await notes.hydrateFromIdb();
    notes.setComment(1n,'first');
    const captured=notes.confirmPrimarySave({commentAddr:1n});
    const global=notes.confirmPrimarySave();
    notes.setComment(next,'second');
    assert.equal(await captured,next===2n);
    assert.equal(await global,false);
    await notes.flush();
    assert.equal(notes.comment(1n),next===1n?'second':'first');
    assert.equal(await notes.confirmPrimarySave(),true);
    notes.dispose();await idb.close();
  }
});

// #10290: the first edit can also precede the very first delta load.
for (const withBackup of [true, false]) {
  test('a point edit between attach and the first delta load survives, backup=' + withBackup, async () => {
    const { App } = await import('../js/app.js');
    const db = new NotesIdbBackend({ indexedDB:createMockIndexedDB().factory });
    const file = Object.assign(new Blob(['test']), { name:'attach.bin' });
    const info = { name:file.name, size:4, slices:[] };
    const state = { file, fileInfo:info, sliceIndex:0 };
    const app = Object.assign(Object.create(App.prototype), {
      backend:{gen:1, ensureBinaryId:async ()=>'bin_sha256_' + '2'.repeat(64)},
      store:{get:k=>state[k],set:patch=>Object.assign(state,patch)}, notesIdb:db,
      _currentDeltaKey:()=> 'key', _isEphemeralMode:()=>false, updateChrome(){},
      scheduleDeltaSave(){}, _clearSaveError(){}, _reportRestoreError:assert.fail,
      deltaSession:{load:async()=>withBackup ? {delta:{comments:{7:'original'}}} : null},
    });
    const notes = await app.attachNotes(file,info,0,1);
    try {
      assert.equal(notes.setName('42','new'),true);
      await notes.flush();
      assert.equal((await db.loadStore(notes.id)).found,false);
      await app.restoreDeltaSession();
      assert.equal(app._isDeltaReady(),true);
      const primary = await db.loadStore(notes.id);
      assert.equal(primary.entries.names.get('42'),'new');
      assert.equal(primary.entries.comments.get('7'),withBackup ? 'original' : undefined);
      assert.equal(notes.canCaptureNotesMirror,true);
    } finally { notes.dispose(); await db.close(); }
  });
}

// #10290: a point write between a failed mirror seed and its retry must
// not become the only durable record in a previously empty primary.
for (const scenario of ['delta', 'project', 'initial-read', 'offline', 'peer', 'peer-clear', 'clear', 'legacy', 'retry', 'batch', 'replace']) {
  test('point save during mirror recovery: ' + scenario, async () => {
    const [{ NoteStore }, { App }] = await Promise.all([import('../js/names.js'), import('../js/app.js')]);
    const { factory } = createMockIndexedDB(), db = new NotesIdbBackend({ indexedDB: factory });
    const id = 'pending-point-' + scenario, info = {};
    const structs = [{ name: 'Original', members: [] }];
    const legacy = { v: 2, comments: { 7: 'localStorage' }, structs };
    const storage = scenario === 'legacy' ? { length: 0, getItem: key => key === 'hex.notes.' + id ? JSON.stringify(legacy) : null } : null;
    const notes = new NoteStore(id, [], { idb: db, storage, enableSync: false });
    const seed = db.seedIfMissing.bind(db), load = db.loadStore.bind(db);
    const app = Object.assign(Object.create(App.prototype), {
      backend: { gen: 1 }, store: { get: k => k === 'fileInfo' ? info : 0, set() {} }, notes,
      _currentDeltaKey: () => id, _isEphemeralMode: () => false,
      deltaSession: { load: async () => ({ savedCount: 1, delta: { comments: { 7: 'delta' }, structs } }) },
      _applyDeltaRecord() {}, _reportRestoreError() {}, _captureDeltaRecord: () => ({}), scheduleDeltaSave() {},
    });
    try {
      db.seedIfMissing = async () => { throw new Error('temporary failure'); };
      if (scenario === 'initial-read') db.loadStore = async () => { throw new Error('temporary read failure'); };
      await notes.hydrateFromIdb();
      if (scenario === 'project') await notes.restoreNotesFromMirror({ comments: [['7', 'project']], structs }, { project: true });
      assert.equal(await app.restoreDeltaSession(), null);
      const put = db.putDelta.bind(db);
      if (scenario === 'offline') db.putDelta = async () => { throw new Error('still offline'); };
      if (scenario === 'batch') {
        notes.transaction(() => {
          assert.equal(notes.setName('42', 'renamed'), true);
          assert.equal(notes.setComment('43', 'batch memo'), true);
        });
      } else assert.equal(notes.setName('42', 'renamed'), true);
      await notes.flush();
      if (scenario === 'retry') {
        assert.equal(notes.save(), false, 'manual save cannot commit a partial primary');
        assert.equal(await notes.saveAsync(), false);
        assert.equal(notes.dirty, true);
      }
      db.putDelta = put;
      assert.equal((await load(id)).found, false, 'a point receipt cannot establish this unknown primary');
      assert.equal(await notes.confirmPrimarySave(), false);
      assert.equal(notes.canCaptureNotesMirror, false);
      assert.equal(notes.nameOf('42'), 'renamed');
      if (scenario === 'delta') {
        notes.setComment('43', 'pending memo');
        notes.setName('42', 'newer');
        await notes.flush();
        assert.equal((await load(id)).found, false);
      }
      db.loadStore = load;
      db.seedIfMissing = seed;
      if (scenario === 'replace') {
        assert.equal(await notes.saveAsync({replace:true}), true);
        assert.ok(await app.restoreDeltaSession());
        const replaced = await load(id);
        assert.equal(replaced.entries.names.get('42'), 'renamed');
        assert.equal(replaced.entries.comments.has('7'), false);
        return;
      }
      if (scenario === 'peer') await db.putDelta(id, 'comments', '7', 'peer');
      if (scenario === 'clear') assert.equal(await notes.clear({ durable: true }), true);
      if (scenario === 'peer-clear') await db.clearStore(id);
      assert.ok(await app.restoreDeltaSession());
      await notes.flush();
      const primary = await load(id);
      const cleared = scenario === 'clear' || scenario === 'peer-clear';
      if (scenario === 'peer-clear') {
        assert.equal(await notes.saveAsync(), false);
        assert.equal((await load(id)).entries.names.has('42'), false, 'do not resurrect a cleared row');
      }
      assert.equal(primary.entries.names.get('42'), cleared ? undefined : scenario === 'delta' ? 'newer' : 'renamed');
      const text = ({ legacy: 'localStorage', project: 'project', peer: 'peer' })[scenario] || 'delta';
      assert.equal(primary.entries.comments.get('7'), cleared ? undefined : text);
      assert.equal(notes.comment('7'), cleared ? null : text);
      assert.deepEqual(primary.meta.structs, cleared || scenario === 'peer' ? [] : structs);
      assert.deepEqual(notes.structs, primary.meta.structs);
      if (scenario === 'batch') assert.equal(primary.entries.comments.get('43'), 'batch memo');
      if (scenario === 'retry') assert.equal(await notes.saveAsync(), true, 'full saves resume after restoration');
      if (scenario === 'delta') assert.equal(notes.confirmedComment('43'), 'pending memo');
      if (scenario !== 'peer-clear') {
        assert.equal(notes.canCaptureNotesMirror, true);
        assert.equal(await notes.confirmPrimarySave(), true);
      }
    } finally { notes.dispose(); await db.close(); }
  });
}

test('a full save of a new structure cannot impersonate a legacy migration', async () => {
  const [{NoteStore},{App}] = await Promise.all([import('../js/names.js'),import('../js/app.js')]);
  const db = new NotesIdbBackend({indexedDB:createMockIndexedDB().factory});
  const id = 'pending-structure', info = {};
  const notes = new NoteStore(id,[],{idb:db,storage:null,enableSync:false});
  const app = Object.assign(Object.create(App.prototype), {
    backend:{gen:1},store:{get:k=>k==='fileInfo'?info:0,set(){}},notes,
    _currentDeltaKey:()=>id,_isEphemeralMode:()=>false,
    deltaSession:{load:async()=>({delta:{comments:{7:'backup'},structs:[{name:'Original'}]}})},
    _applyDeltaRecord(){},_reportRestoreError(){},_captureDeltaRecord:()=>({}),scheduleDeltaSave(){},
  });
  try {
    const seed = db.seedIfMissing.bind(db);
    await notes.hydrateFromIdb();
    db.seedIfMissing = async()=>{throw new Error('offline');};
    assert.equal(await app.restoreDeltaSession(),null);
    notes.structs.push({name:'New'});
    assert.equal(notes.save(),false);
    db.seedIfMissing = seed;
    assert.ok(await app.restoreDeltaSession());
    const primary = await db.loadStore(id);
    assert.equal(primary.entries.comments.get('7'),'backup');
    assert.deepEqual(primary.meta.structs,[{name:'Original'},{name:'New'}]);
    assert.deepEqual(notes.structs,primary.meta.structs);
    assert.equal(await notes.confirmPrimarySave(),true);
  } finally { notes.dispose(); await db.close(); }
});

// #10290: saving a structure edits the shared array in place. A seed
// snapshot taken before that edit cannot acknowledge it, even if it commits.
for (const timing of ['before insert', 'after insert']) {
  test('a newer structure edit stays dirty across a pending seed ' + timing, async () => {
    const {NoteStore} = await import('../js/names.js');
    const db = new NotesIdbBackend({indexedDB:createMockIndexedDB().factory});
    const id = 'structure-race', notes = new NoteStore(id,[],{idb:db,storage:null,enableSync:false});
    const seed = db.seedIfMissing.bind(db);
    const backup = {comments:{7:'backup'},structs:[{name:'Original'}]};
    try {
      await notes.hydrateFromIdb();
      db.seedIfMissing = async()=>{throw new Error('offline');};
      assert.equal((await notes.restoreNotesFromMirror(backup)).refreshed,false);
      notes.structs.push({name:'First'});
      assert.equal(notes.save(),false);
      await notes.hydrateFromIdb();
      const edit = () => {
        notes.structs.push({name:'Later'});
        assert.equal(notes.save(),false);
      };
      db.seedIfMissing = async (...args) => {
        if (timing === 'before insert') edit();
        const result = await seed(...args);
        if (timing === 'after insert') edit();
        return result;
      };
      await notes.restoreNotesFromMirror(backup);
      assert.equal(notes.dirty,true);
      assert.equal(await notes.confirmPrimarySave(),false);
      db.seedIfMissing = seed;
      if (timing === 'before insert') {
        assert.equal((await db.loadStore(id)).found,false);
        assert.equal((await notes.restoreNotesFromMirror(backup)).refreshed,true);
      } else {
        assert.equal(await notes.saveAsync(),true);
        await notes.hydrateFromIdb();
      }
      const stored = await db.loadStore(id);
      assert.equal(stored.entries.comments.get('7'),'backup');
      assert.deepEqual(stored.meta.structs.map(s=>s.name),['Original','First','Later']);
      assert.deepEqual(notes.structs,stored.meta.structs);
    } finally { notes.dispose(); await db.close(); }
  });
}

test('failed full read plus successful single memo save cannot replace the complete mirror', async () => {
  const {NoteStore} = await import('../js/names.js');
  const {factory} = createMockIndexedDB();
  const db = new NotesIdbBackend({indexedDB: factory}), id = 'mirror-incomplete-read';
  await db.putDelta(id, 'comments', '41', 'keep this memo');
  const load = db.loadStore.bind(db);
  const notes = new NoteStore(id, [], {idb: db, storage: null, enableSync: false});
  try {
    db.loadStore = async () => { throw new Error('temporary read failure'); };
    assert.ok((await notes.hydrateFromIdb()).error);
    assert.equal(notes.setComment('42', 'new memo'), true);
    await notes.flush();
    assert.equal(await notes.confirmPrimarySave({commentAddr: '42'}), true);
    assert.equal(notes.comment('41') || '', '');
    assert.equal(notes.canCaptureNotesMirror, false, 'one saved memo is not a complete backup');
    assert.equal(notes.hasAuthoritativeNoteSnapshot, false);
    db.loadStore = load;
    assert.equal((await notes.hydrateFromIdb({migrate: false})).found, true);
    assert.equal(notes.comment('41'), 'keep this memo');
    assert.equal(notes.comment('42'), 'new memo');
    assert.equal(notes.canCaptureNotesMirror, true);
  } finally {
    db.loadStore = load;
    notes.dispose();
    await db.close();
  }
});

for (const peerWon of [false,true]) test('automatic backup restore retries without false success; competing primary = '+peerWon, async () => {
  const [{NoteStore},{App}] = await Promise.all([import('../js/names.js'), import('../js/app.js')]);
  const {factory} = createMockIndexedDB(), db = new NotesIdbBackend({indexedDB:factory}), id='restore-retry';
  const notes = new NoteStore(id,[],{idb:db,storage:null,enableSync:false}), info={};
  const original = db.seedIfMissing.bind(db), events=[], writes=[], errors=[];
  const app = Object.assign(Object.create(App.prototype), {
    backend:{gen:1}, store:{get:k=>k==='fileInfo'?info:0,set:e=>events.push(e)},
    notes,_currentDeltaKey:()=>id,_isEphemeralMode:()=>false,
    deltaSession:{load:async()=>({savedCount:1,delta:{comments:{'7':'remember this'}}})},
    _applyDeltaRecord:r=>writes.push(r),_reportRestoreError:e=>errors.push(e),
  });
  try {
    await notes.hydrateFromIdb({migrate:false});
    db.seedIfMissing=async()=>{throw new Error('temporary seed failure')};
    assert.equal(await app.restoreDeltaSession(),null);
    assert.equal(events.length,0);
    assert.equal(writes.length,0);
    assert.ok(errors.length);
    assert.equal(app._isDeltaReady(),false);
    assert.equal(notes.comment('7'),null);
    db.seedIfMissing=original;
    if(peerWon) await db.putDelta(id,'comments','7','new peer note');
    assert.equal((await app.restoreDeltaSession()).savedCount,1);
    assert.equal(notes.comment('7'),peerWon?'new peer note':'remember this');
    assert.equal((await db.loadStore(id)).entries.comments.get('7'),peerWon?'new peer note':'remember this');
    assert.equal(app._isDeltaReady(),true);
    assert.equal(events.length,1);
    assert.equal(writes.length,1);
  } finally { notes.dispose();await db.close(); }
});

for (const scenario of ['committed','rejected','newer-clear','old-read']) {
  test('full-read failure fence survives until current full clear: '+scenario, async()=>{
    const {NoteStore}=await import('../js/names.js');
    const {factory}=createMockIndexedDB(), db=new NotesIdbBackend({indexedDB:factory}), id='clear-read-fence-'+scenario;
    const notes=new NoteStore(id,[],{idb:db,storage:null,enableSync:false});
    const load=db.loadStore.bind(db), clear=db.clearStore.bind(db);
    try {
      await db.putDelta(id,'comments','11','original');
      db.loadStore=async()=>{throw new Error('temporary read failure')};
      assert.ok((await notes.hydrateFromIdb()).error);
      notes.setComment('22','new memo');await notes.flush();
      assert.equal(notes.canCaptureNotesMirror,false);
      assert.equal(notes.hasAuthoritativeNoteSnapshot,false);
      if(scenario==='rejected'){
        db.clearStore=async()=>{throw new Error('temporary clear failure')};
        assert.equal(await notes.clear({durable:true}),false);
        assert.equal(notes.canCaptureNotesMirror,false);
        assert.equal(notes.hasAuthoritativeNoteSnapshot,false);
        const primary=await load(id);
        assert.equal(primary.entries.comments.get('11'),'original');
        assert.equal(primary.entries.comments.get('22'),'new memo');
      } else if(scenario==='newer-clear'){
        let release,started;const entered=new Promise(r=>started=r),gate=new Promise(r=>release=r);let n=0;
        db.clearStore=async(...args)=>{
          if(++n===1){const result=await clear(...args);started();await gate;return result}
          throw new Error('newer clear failed');
        };
        const older=notes.clear({durable:true});await entered;
        const newer=notes.clear({durable:true});release();
        assert.equal(await older,true);
        assert.equal(await newer,false);
        assert.equal(notes.hasAuthoritativeNoteSnapshot,false,'older generation must not certify newer failed clear');
        assert.equal(notes.canCaptureNotesMirror,false);
      } else {
        let rejectRead, lateRead;
        if(scenario==='old-read'){
          db.loadStore=()=>new Promise((_,reject)=>{rejectRead=reject});
          lateRead=notes.hydrateFromIdb();
        }
        assert.equal(await notes.clear({durable:true}),true);
        if(lateRead){rejectRead(new Error('obsolete read failure'));await lateRead;}
        assert.equal(notes.count,0);
        assert.equal(notes.hasAuthoritativeNoteSnapshot,true);
        assert.equal(notes.canCaptureNotesMirror,true);
        assert.equal((await load(id)).entries.comments.size,0);
      }
    } finally {db.loadStore=load;db.clearStore=clear;notes.dispose();await db.close();}
  });
}

for (const scenario of ['initial-read','superseded-seed-read']) {
  test('restore waits for complete primary proof: '+scenario, async () => {
    const [{NoteStore},{App}] = await Promise.all([import('../js/names.js'), import('../js/app.js')]);
    const {factory}=createMockIndexedDB(), db=new NotesIdbBackend({indexedDB:factory}), id='restore-proof-'+scenario;
    const notes=new NoteStore(id,[],{idb:db,storage:null,enableSync:false}), info={};
    const load=db.loadStore.bind(db),events=[],errors=[];
    const app=Object.assign(Object.create(App.prototype),{
      notes,backend:{gen:1},store:{get:k=>k==='fileInfo'?info:0,set:e=>events.push(e)},
      _currentDeltaKey:()=>id,_isEphemeralMode:()=>false,deltaSession:{load:async()=>({savedCount:1,delta:{comments:{'7':'backup memo'}}})},
      _applyDeltaRecord(){},_reportRestoreError:e=>errors.push(e),
    });
    try {
      if(scenario==='initial-read'){
        db.loadStore=async()=>{throw new Error('temporary full read failure')};
        assert.ok((await notes.hydrateFromIdb()).error);
        assert.equal(await app.restoreDeltaSession(),null);
      } else {
        await notes.hydrateFromIdb({migrate:false});
        const releases=[],starts=[];
        db.loadStore=async()=>{let release;const gate=new Promise(r=>release=r);releases.push(release);starts[releases.length-1]?.();await gate;return load(id)};
        const reached=n=>releases.length>n?Promise.resolve():new Promise(r=>{starts[n]=r});
        const first=app.restoreDeltaSession();await reached(0);
        const competing=notes.hydrateFromIdb({migrate:false});await reached(1);
        releases[0]();
        assert.equal(await first,null);
        assert.equal(app._isDeltaReady(),false);
        const retry=app.restoreDeltaSession();
        // If retry consults the primary it must not announce success before
        // the new read arrives. Supersede that read once, then allow recovery.
        await Promise.race([reached(2),retry]);
        assert.equal(app._isDeltaReady(),false);
        assert.equal(events.length,0);
        assert.equal(releases.length,3);
        // Make the newly-started read yield no authoritative result: start
        // one more, making it stale. The next attempt must still retry.
        const last=notes.hydrateFromIdb({migrate:false});await reached(3);
        releases[2]();assert.equal(await retry,null);
        releases[1]();await competing;
        releases[3]();await last;
        assert.equal(notes.comment('7'),'backup memo');
      }
      assert.equal(app._isDeltaReady(),false);
      assert.equal(events.length,0);
      assert.ok(errors.length);
      db.loadStore=load;
      assert.equal((await app.restoreDeltaSession()).savedCount,1);
      assert.equal(notes.comment('7'),'backup memo');
      assert.equal(app._isDeltaReady(),true);
      assert.equal(events.length,1);
    } finally {db.loadStore=load;notes.dispose();await db.close();}
  });
}

for (const scenario of ['empty','peer','failed-read','cancelled-guard','superseded-read']) {
  test('empty backup restoration distinguishes a valid empty primary: '+scenario, async () => {
    const [{NoteStore},{App}] = await Promise.all([import('../js/names.js'), import('../js/app.js')]);
    const {factory}=createMockIndexedDB(), db=new NotesIdbBackend({indexedDB:factory}), id='empty-backup-'+scenario;
    const notes=new NoteStore(id,[],{idb:db,storage:null,enableSync:false}), info={};
    const load=db.loadStore.bind(db),seed=db.seedIfMissing.bind(db),events=[],errors=[],applied=[];
    const app=Object.assign(Object.create(App.prototype),{
      notes,backend:{gen:1},store:{get:k=>k==='fileInfo'?info:0,set:e=>events.push(e)},
      _currentDeltaKey:()=>id,_isEphemeralMode:()=>false,
      deltaSession:{load:async()=>({savedCount:0,delta:{comments:{}},resume:{lastAddress:'17'}})},
      _applyDeltaRecord:r=>applied.push(r.resume.lastAddress),_reportRestoreError:e=>errors.push(e),
    });
    try {
      await notes.hydrateFromIdb({migrate:false});
      if(scenario==='peer') await db.putDelta(id,'comments','7','peer memo');
      if(scenario==='failed-read') db.loadStore=async()=>{throw new Error('read failed after empty receipt')};
      if(scenario==='cancelled-guard') db.seedIfMissing=(store,snapshot)=>seed(store,snapshot,{guard:()=>false});
      if(scenario==='superseded-read'){
        const release=[],start=[];
        db.loadStore=async()=>{let go;const gate=new Promise(r=>go=r);release.push(go);start[release.length-1]?.();await gate;return load(id)};
        const reached=n=>release.length>n?Promise.resolve():new Promise(r=>{start[n]=r});
        const first=app.restoreDeltaSession();await reached(0);
        const competing=notes.hydrateFromIdb({migrate:false});await reached(1);
        release[0]();assert.equal(await first,null);
        assert.equal(app._isDeltaReady(),false);
        assert.equal(events.length,0);
        release[1]();await competing;
      } else if(['failed-read','cancelled-guard'].includes(scenario)){
        assert.equal(await app.restoreDeltaSession(),null);
        assert.equal(app._isDeltaReady(),false);
        assert.ok(errors.length);
        assert.equal(events.length,0);
      }
      db.loadStore=load;db.seedIfMissing=seed;
      const restored=await app.restoreDeltaSession();
      assert.ok(restored,'empty backup must not prevent normal view restoration');
      assert.deepEqual(applied,['17']);
      assert.equal(app._isDeltaReady(),true);
      assert.equal(events.length,1);
      assert.equal((await load(id)).found,scenario==='peer','normal empty backup need not create a new primary row');
      assert.equal(notes.comment('7'),scenario==='peer'?'peer memo':null);
    } finally {db.loadStore=load;db.seedIfMissing=seed;notes.dispose();await db.close();}
  });
}

// REG-TYPE-PRIMARY-SAVE: "0x10" → "int sig(void)" was only marked as edited.
// #10285 then read a primary receipt that nothing had written: Apply said
// "has not been saved", and the type was gone when the file was opened again.
test('a workbench signature, its undo and an import reach the primary store',async()=>{
  const {NoteStore}=await import('../js/names.js');
  const {ProductWorkspace}=await import('../js/workspace.js');
  const {V6Workbench}=await import('../js/ui/v6-workbench-bridge.js');
  const {factory}=createMockIndexedDB(), idb=new NotesIdbBackend({indexedDB:factory});
  const id='signature-receipt', notes=new NoteStore(id,[],{idb,storage:null,enableSync:false});
  const app={notes}, workspace=Object.assign(Object.create(ProductWorkspace.prototype),{
    app,isBoundForReset:()=>true,autosave:()=>true,
  });
  app.workspace=workspace;
  const wb=new V6Workbench(app), stored=async()=>[...(await idb.loadStore(id)).entries.types].sort();
  const put=idb.putDelta.bind(idb);
  let writes=0;
  idb.putDelta=(...args)=>{writes++;return put(...args);};
  const apply=(va,type)=>{
    wb.typeEditController.openForTarget({kind:'function',va,currentType:notes.types.get(va)??''});
    wb.typeEditController.setDraft(type);
    assert.equal(wb.typeEditController.commit().ok,true);
  };
  try{
    await notes.hydrateFromIdb();
    apply('0x10','int sig(void)');
    assert.equal(await workspace.confirmEditSave(),'saved');
    assert.deepEqual(await stored(),[['0x10','int sig(void)']]);
    assert.equal(writes,1,'confirming reads the receipt of the write under way');
    assert.equal(notes.dirty,false);

    assert.equal(wb.undoTypeEdit().ok,true);
    await notes.flush(); // nobody asks for a receipt after an undo
    assert.deepEqual(await stored(),[],'an undone signature must not come back');
    assert.equal(wb.redoTypeEdit().ok,true);
    await notes.flush();
    assert.deepEqual(await stored(),[['0x10','int sig(void)']]);

    wb.exportInteropController.open({format:'interop-json',model:{functions:[],structs:[],globals:[]}});
    assert.equal(wb.exportInteropController.applyImport(JSON.stringify({schema:'hex-ida-interop/v1',
      functions:[{va:'0x20',name:'imported',sig:'long imported(void)'}],structs:[],globals:[]})).ok,true);
    await notes.flush();
    assert.deepEqual(await stored(),[['0x10','int sig(void)'],['0x20','long imported(void)']]);

    // #10292 review: the first of two imported rows fails, the second is
    // stored and clears the store's own error. The import must still say so.
    const importTwo=(one,two)=>wb.exportInteropController.applyImport(JSON.stringify({schema:'hex-ida-interop/v1',
      functions:[{va:'0x21',name:'one',sig:one},{va:'0x22',name:'two',sig:two}],structs:[],globals:[]}));
    const settled=()=>new Promise(r=>setTimeout(r,20));
    const reported=[];
    app._reportSaveError=error=>reported.push(error);
    idb.putDelta=async(...args)=>{if(args[2]==='0x21')throw new Error('disk full');return put(...args);};
    assert.equal(importTwo('int one(void)','int two(void)').ok,true);
    await notes.flush();await settled();
    assert.equal(notes.lastSaveError,null,'the second row cleared the error of the first');
    assert.equal(reported.length,1);
    assert.equal(reported[0].code,'STORAGE_ERROR');
    idb.putDelta=put;
    assert.equal(importTwo('int one(int)','int two(int)').ok,true);
    await notes.flush();await settled();
    assert.equal(reported.length,1,'a saved import reports nothing');
    assert.deepEqual((await stored()).slice(-2),[['0x21','int one(int)'],['0x22','int two(int)']]);

    // A real failure stays a failure, and Apply again sends the same row.
    idb.putDelta=async()=>{throw new Error('disk full');};
    apply('0x30','void retried(void)');
    await notes.flush();
    assert.equal(await workspace.confirmEditSave(),'failed');
    assert.equal(notes.dirty,true);
    idb.putDelta=put;
    assert.equal(await workspace.confirmEditSave(),'saved');
    assert.deepEqual((await stored()).at(-1),['0x30','void retried(void)']);
  }finally{wb.dispose();notes.dispose();await idb.close();}
});

test('REG-PROJECT-CLOSE-PENDING: close flushes already started saves, including first open', async () => {
  const { factory } = createMockIndexedDB();
  const db = new NotesIdbBackend({indexedDB: factory});
  const payload = '{"title":"mock project"}';
  const saving = db.saveProject('project', payload);
  // Writer queue started, but its first native open is asynchronous.
  await Promise.resolve();
  const closing = db.close();
  const [saved,closed] = await Promise.allSettled([saving,closing]);
  assert.equal(closed.status,'fulfilled');
  const reopened = new NotesIdbBackend({indexedDB:factory});
  assert.equal(saved.status,'fulfilled',saved.reason?.message);
  assert.equal((await reopened.loadProject('project')).payload,payload);
  await reopened.close();
});

test('REG-PROJECT-CLOSE-PENDING: lone pending open still cancels on close',async()=>{
  const { factory }=createMockIndexedDB();
  const db=new NotesIdbBackend({indexedDB:factory});
  const opening=db.open();
  const closing=db.close();
  await assert.rejects(opening,/closed during open/i);
  await closing;
  assert.equal(db._db,null);
});

test('REG-PROJECT-CLOSE-PENDING: multiple pre-close saves persist latest payload',async()=>{
  const {factory}=createMockIndexedDB();
  const db=new NotesIdbBackend({indexedDB:factory});
  const one=db.saveProject('project','{"title":"old"}');
  await Promise.resolve();
  const two=db.saveProject('project','{"title":"new"}');
  const closing=db.close();
  const receipts=await Promise.allSettled([one,two,closing]);
  assert.deepEqual(receipts.map(r=>r.status),['fulfilled','fulfilled','fulfilled']);
  const reopened=new NotesIdbBackend({indexedDB:factory});
  const restored=await reopened.loadProject('project');
  assert.equal(restored.payload,'{"title":"new"}');
  assert.equal(restored.revision,2);
  await reopened.close();
});

test('REG-PROJECT-CLOSE-PENDING: save requested after close reopens rather than racing handle shutdown',async()=>{
  const {factory,databases}=createMockIndexedDB();
  const db=new NotesIdbBackend({indexedDB:factory});
  const first=db.saveProject('project','{"title":"before close"}');
  await Promise.resolve();
  const closing=db.close();
  const second=db.saveProject('project','{"title":"after close"}');
  await Promise.all([first,closing,second]);
  assert.ok(db._db,'the later save should have reopened the closed handle');
  const restored=await db.loadProject('project');
  assert.equal(restored.payload,'{"title":"after close"}');
  assert.equal(restored.revision,2);
  assert.equal(databases.get(NOTES_IDB_NAME).closedCount,1);
  await db.close();
  assert.equal(databases.get(NOTES_IDB_NAME).closedCount,2);
});
test('REG-PROJECT-CLOSE-PENDING: concurrent closes both settle and queued saves persist',async()=>{
  const {factory,databases}=createMockIndexedDB();
  const db=new NotesIdbBackend({indexedDB:factory});
  const first=db.saveProject('project','{"title":"before"}');
  await Promise.resolve();
  const closing=db.close(), laterClose=db.close();
  await Promise.all([first,closing,laterClose]);
  assert.equal(db._db,null);
  assert.equal(databases.get(NOTES_IDB_NAME).closedCount,1);
  const reopened=new NotesIdbBackend({indexedDB:factory});
  assert.equal((await reopened.loadProject('project')).payload,'{"title":"before"}');
  await reopened.close();
});

// An IndexedDB request error bubbles to transaction abort, rejecting two
// independent receipts. Neither should escape as an unhandled rejection.
for (const mode of ['saveProject','loadProject','loadStore']) {
  test('REG-PROJECT-IDB-ERROR: failed request can be retried: '+mode,async()=>{
    const {factory}=createMockIndexedDB();
    const db=new NotesIdbBackend({indexedDB:factory});
    const original='{"title":"original"}', revised='{"title":"revised"}';
    await db.saveProject('mock',original);
    const handle=await db.open(), transaction=handle.transaction;
    try {
      const cause=new Error('temporary project read failure');
      handle.transaction=()=>{
        const tx={error:cause,oncomplete:null,onerror:null,onabort:null,objectStore(){
          const get=()=>{
            const req={error:cause,onerror:null,onsuccess:null};
            queueMicrotask(()=>{req.onerror?.();tx.onabort?.();});
            return req;
          };
          return {get,index(){return {getAll:get};}};
        }};
        return tx;
      };
      await assert.rejects(db[mode]('mock',revised),err=>err.code==='IDB_ERROR'&&/temporary project read failure/.test(err.message));
    } finally {
      handle.transaction=transaction;
    }
    assert.equal((await db.loadProject('mock')).payload,original);
    await db.saveProject('mock',revised);
    await db.close();
    const reopened=new NotesIdbBackend({indexedDB:factory});
    assert.equal((await reopened.loadProject('mock')).payload,revised);
    assert.equal((await reopened.loadProject('mock')).revision,2);
    await reopened.close();
  });
}

import {NoteStore} from '../js/names.js';

const seedTestDelay = () => {let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};};
const seedTestOptions={storage:null,enableSync:false};
const seedTestSetup=()=>{const db=new NotesIdbBackend({indexedDB:createMockIndexedDB().factory});const id='synthetic-notes';const notes=new NoteStore(id,[],{...seedTestOptions,idb:db,awaitingDelta:()=>true});return {db,id,notes};};
const seedTestRead=async(db,id)=>await db.loadStore(id);
const seedTestBackup={comments:{'7':'backup memo'}};
function seedTestValue(notes,kind,key){return kind==='names'?notes.nameOf(key):notes.comment(key);}
function seedTestEdit(notes,kind,key,val){return kind==='names'?notes.setName(key,val):notes.setComment(key,val);}
for (const timing of ['delayed initial load','before seed commit','after seed commit']) for (const mode of ['names','comments','batch']){
 test('REG-NOTES-OWN-SEED-SUCCESSOR '+timing+' / '+mode,async()=>{
  const {db,id,notes}=seedTestSetup(),rawLoad=db.loadStore.bind(db),rawSeed=db.seedIfMissing.bind(db);
  const key='42', kind=mode==='batch'?'comments':mode;
  const apply=(text)=>{
    if(mode==='batch')notes.transaction(()=>{assert.equal(notes.setName('43',text),true);assert.equal(notes.setComment(key,text),true)});
    else assert.equal(seedTestEdit(notes,kind,key,text),true);
  };
  try{
    if(timing==='delayed initial load'){
      const entered=seedTestDelay(), release=seedTestDelay();
      db.loadStore=async(...args)=>{const got=await rawLoad(...args);entered.resolve();await release.promise;return got;};
      const hydrating=notes.hydrateFromIdb();await entered.promise;
      apply('first');await notes.flush();apply('latest');await notes.flush();
      release.resolve();await hydrating;db.loadStore=rawLoad;
      assert.equal(notes.dirty,true);
      assert.equal(await notes.confirmPrimarySave(),false);
      assert.equal((await notes.restoreNotesFromMirror(seedTestBackup)).refreshed,true);
    } else {
      await notes.hydrateFromIdb();
      apply('first');await notes.flush();
      db.seedIfMissing=async (...args)=>{
        if(timing==='before seed commit') {apply('latest');await notes.flush();}
        const got=await rawSeed(...args);
        if(timing==='after seed commit') {apply('latest');await notes.flush();}
        return got;
      };
      await notes.restoreNotesFromMirror(seedTestBackup);
      db.seedIfMissing=rawSeed;
      assert.equal(seedTestValue(notes,kind,key),'latest');
      assert.equal(notes.dirty,true);
      assert.equal(await notes.confirmPrimarySave(),false);
      if(timing==='before seed commit') assert.equal((await notes.restoreNotesFromMirror(seedTestBackup)).refreshed,true);
      else {
        const one=(await seedTestRead(db,id));assert.equal(one.entries[kind].get(key),'first');
        const saved=await notes.saveAsync();
        assert.equal(saved,true,'a same-editor newer edit must be retryable without retyping');
      }
    }
    await notes.flush();
    const stored=await seedTestRead(db,id);assert.equal(stored.entries[kind].get(key),'latest');
    assert.equal(stored.entries.comments.get('7'),'backup memo');
    if(mode==='batch')assert.equal(stored.entries.names.get('43'),'latest');
    const reopened=new NoteStore(id,[],{...seedTestOptions,idb:db});
    try{assert.equal((await reopened.hydrateFromIdb()).found,true);assert.equal(seedTestValue(reopened,kind,key),'latest');if(mode==='batch')assert.equal(reopened.nameOf('43'),'latest');}
    finally{reopened.dispose();}
    assert.equal(await notes.confirmPrimarySave(),true);
  }finally{db.loadStore=rawLoad;db.seedIfMissing=rawSeed;notes.dispose();await db.close();}
 });
}

for (const mode of ['names','comments','batch']) {
 test('REG-NOTES-OWN-SEED-SUCCESSOR peer changed before complete seed read / '+mode,async()=>{
  const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db);
  const kind=mode==='batch'?'comments':mode,key='42';
  const set=(text)=>{if(mode==='batch')notes.transaction(()=>{notes.setName('43',text);notes.setComment(key,text)});else seedTestEdit(notes,kind,key,text);};
  try {
    await notes.hydrateFromIdb();
    set('first');await notes.flush();
    db.seedIfMissing=async(...args)=>{
      const receipt=await seed(...args);
      assert.equal(receipt.seeded,true);
      set('latest');await notes.flush();
      assert.ok(await db.putDelta(id,kind,key,'peer'));
      if(mode==='batch') assert.ok(await db.putDelta(id,'names','43','peer'));
      return receipt;
    };
    await notes.restoreNotesFromMirror(seedTestBackup);db.seedIfMissing=seed;
    assert.equal(seedTestValue(notes,kind,key),'latest');
    assert.equal(notes.dirty,true);
    assert.equal(await notes.confirmPrimarySave(),false);
    assert.equal(await notes.saveAsync(),false,'must not rebase over a competing write');
    const stored=await db.loadStore(id);
    assert.equal(stored.entries[kind].get(key),'peer');
    if(mode==='batch')assert.equal(stored.entries.names.get('43'),'peer');
  } finally {db.seedIfMissing=seed;notes.dispose();await db.close();}
 });
}
for (const kind of ['names','comments']) {
 test('REG-NOTES-OWN-SEED-SUCCESSOR complete read fails, later retry succeeds / '+kind,async()=>{
  const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db),load=db.loadStore.bind(db);
  try{
    await notes.hydrateFromIdb();seedTestEdit(notes,kind,'42','first');await notes.flush();
    db.seedIfMissing=async(...args)=>{
      const receipt=await seed(...args);assert.equal(receipt.seeded,true);
      seedTestEdit(notes,kind,'42','latest');await notes.flush();
      db.loadStore=()=>Promise.reject(new Error('temporary read failure'));
      return receipt;
    };
    const restored=await notes.restoreNotesFromMirror(seedTestBackup);assert.equal(restored.refreshed,false);
    assert.equal(notes.dirty,true);assert.equal(await notes.confirmPrimarySave(),false);assert.equal(await notes.saveAsync(),false);
    db.seedIfMissing=seed;db.loadStore=load;assert.equal((await notes.hydrateFromIdb()).found,true);
    assert.equal(notes.dirty,true);assert.equal(await notes.confirmPrimarySave(),false);
    assert.equal(await notes.saveAsync(),true);
    assert.equal((await load(id)).entries[kind].get('42'),'latest');
  }finally{db.seedIfMissing=seed;db.loadStore=load;notes.dispose();await db.close();}
 });
}
test('REG-NOTES-OWN-SEED-SUCCESSOR comment CAS still rejects peer after complete read',async()=>{
 const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db);
 try{
  await notes.hydrateFromIdb();notes.setComment('42','first');await notes.flush();
  db.seedIfMissing=async(...args)=>{const receipt=await seed(...args);notes.setComment('42','latest');await notes.flush();return receipt;};
  assert.equal((await notes.restoreNotesFromMirror(seedTestBackup)).refreshed,true);db.seedIfMissing=seed;
  await db.putDelta(id,'comments','42','peer');
  assert.equal(await notes.saveAsync(),false);
  assert.equal(notes.dirty,true);assert.equal(notes.comment('42'),'latest');assert.equal((await db.loadStore(id)).entries.comments.get('42'),'peer');
 }finally{db.seedIfMissing=seed;notes.dispose();await db.close();}
});

for (const kind of ['names','comments']) {
 test('REG-NOTES-OWN-SEED-SUCCESSOR competing clear before complete seed read / '+kind,async()=>{
  const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db);
  try{
    await notes.hydrateFromIdb();seedTestEdit(notes,kind,'42','first');await notes.flush();
    db.seedIfMissing=async(...args)=>{
      const committed=await seed(...args);assert.equal(committed.seeded,true);
      seedTestEdit(notes,kind,'42','latest');await notes.flush();
      await db.clearStore(id);return committed;
    };
    await notes.restoreNotesFromMirror(seedTestBackup);db.seedIfMissing=seed;
    assert.equal(seedTestValue(notes,kind,'42'),'latest');
    assert.equal(notes.dirty,true);
    assert.equal(await notes.confirmPrimarySave(),false);
    assert.equal(await notes.saveAsync(),false);
    const primary=await db.loadStore(id);
    assert.equal(primary.entries[kind].has('42'),false);
    assert.equal(primary.entries.comments.has('7'),false);
  }finally{db.seedIfMissing=seed;notes.dispose();await db.close();}
 });
}

for (const kind of ['names','comments']) for (const during of [false,true]){
test('REG-NOTES-OWN-SEED-SUCCESSOR edit after receipt before full hydrate / '+kind+' / predecessor successor='+during,async()=>{
 const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db),load=db.loadStore.bind(db);
 try{
   await notes.hydrateFromIdb();seedTestEdit(notes,kind,'42','first');await notes.flush();
   db.seedIfMissing=async(...args)=>{const receipt=await seed(...args);if(during){seedTestEdit(notes,kind,'42','second');await notes.flush();}return receipt;};
   const entered=seedTestDelay(), release=seedTestDelay();
   db.loadStore=async(...args)=>{const got=await load(...args);entered.resolve();await release.promise;return got;};
   const restoring=notes.restoreNotesFromMirror(seedTestBackup);await entered.promise;
   seedTestEdit(notes,kind,'42','third');await notes.flush(); release.resolve();await restoring;
   db.loadStore=load;db.seedIfMissing=seed;
   assert.equal(seedTestValue(notes,kind,'42'),'third');
   const before=await load(id);
   if(before.entries[kind].get('42')!=='third'){
     assert.equal(notes.dirty,true);
     assert.equal(await notes.confirmPrimarySave(),false);
     await notes.hydrateFromIdb();
     assert.equal(await notes.saveAsync(),true,'latest draft should be saveable without retyping');
   }
   assert.equal((await load(id)).entries[kind].get('42'),'third');
 }finally{db.loadStore=load;db.seedIfMissing=seed;notes.dispose();await db.close();}
});
}
for(const interference of ['peer-write','peer-clear'])for(const earlierSuccessor of [false,true]){
 test('REG-NOTES-OWN-SEED-SUCCESSOR peer interference during exact receipt verify read '+interference+' earlierSuccessor='+earlierSuccessor,async()=>{
  const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db),load=db.loadStore.bind(db);
  const entered=seedTestDelay(),release=seedTestDelay();
  try {
    await notes.hydrateFromIdb();
    notes.setComment('42','first');await notes.flush();
    db.seedIfMissing=async(...args)=>{
      const result=await seed(...args);assert.equal(result.seeded,true);
      if(earlierSuccessor){notes.setComment('42','second');await notes.flush();}
      return result;
    };
    let loads=0;
    db.loadStore=async(...args)=>{
      const actual=await load(...args);
      if(++loads===1){entered.resolve();await release.promise;}
      return actual;
    };
    const restoration=notes.restoreNotesFromMirror(seedTestBackup);
    await entered.promise;
    if(interference==='peer-write')await db.putDelta(id,'comments','42','peer');
    else await db.clearStore(id);
    notes.setComment('42','latest');await notes.flush();release.resolve();await restoration;
    db.loadStore=load;db.seedIfMissing=seed;
    assert.equal(notes.comment('42'),'latest');
    if(interference==='peer-write'){
      assert.equal(notes.dirty,true);
      assert.equal(await notes.confirmPrimarySave(),false);
      assert.equal(await notes.saveAsync(),false,'a stale verification must not authorize replacing other editor input');
      assert.equal((await load(id)).entries.comments.get('42'),'peer');
    } else {
      // Fresh explicit local edit took place after clear; edit-time witness
      // is allowed to establish an absent key under existing semantics.
      assert.equal(await notes.confirmPrimarySave(),true);
      assert.equal((await load(id)).entries.comments.get('42'),'latest');
      assert.equal((await load(id)).entries.comments.has('7'),false);
    }
  }finally{release.resolve();db.loadStore=load;db.seedIfMissing=seed;notes.dispose();await db.close();}
 });
}
test('REG-NOTES-OWN-SEED-SUCCESSOR clear after local edit during delayed verification must not resurrect earlier memo',async()=>{
  const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db),load=db.loadStore.bind(db),put=db.putDelta.bind(db);
  const readEntered=seedTestDelay(),readRelease=seedTestDelay(),writeEntered=seedTestDelay(),writeRelease=seedTestDelay();
  try{
    await notes.hydrateFromIdb();notes.setComment('42','first');await notes.flush();
    let reads=0;db.loadStore=async(...args)=>{const got=await load(...args);if(++reads===1){readEntered.resolve();await readRelease.promise;}return got;};
    const restoration=notes.restoreNotesFromMirror(seedTestBackup);await readEntered.promise;
    db.putDelta=async(...args)=>{
      if(args[1]==='comments'&&args[2]==='42'&&args[3]==='latest'){writeEntered.resolve();await writeRelease.promise;}
      return put(...args);
    };
    notes.setComment('42','latest');
    // A held edit may correctly not call putDelta before verification;
    // allow either held or a submitted write, but make clear happen after edit.
    await Promise.race([writeEntered.promise,new Promise(resolve=>setTimeout(resolve,0))]);
    await db.clearStore(id);
    writeRelease.resolve();readRelease.resolve();
    await notes.flush();await restoration;db.loadStore=load;db.putDelta=put;
    assert.equal(notes.comment('42'),'latest');
    assert.equal(notes.dirty,true);assert.equal(await notes.confirmPrimarySave(),false);
    assert.equal(await notes.saveAsync(),false);
    const actual=await load(id);
    assert.equal(actual.entries.comments.has('42'),false);
    assert.equal(actual.entries.comments.has('7'),false);
  }finally{readRelease.resolve();writeRelease.resolve();db.loadStore=load;db.putDelta=put;db.seedIfMissing=seed;notes.dispose();await db.close();}
});

for (const failure of ['stale guard','dispose']) {
 test('REG-NOTES-OWN-SEED-SUCCESSOR owner unavailable while receipt confirmation delayed / '+failure,async()=>{
  const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db),load=db.loadStore.bind(db);
  const entered=seedTestDelay(),release=seedTestDelay();let live=true;
  try{
    await notes.hydrateFromIdb();notes.setComment('42','first');await notes.flush();
    db.seedIfMissing=async(...args)=>{const receipt=await seed(...args);notes.setComment('42','latest');await notes.flush();return receipt;};
    db.loadStore=async(...args)=>{const got=await load(...args);entered.resolve();await release.promise;return got;};
    const restoring=notes.restoreNotesFromMirror(seedTestBackup,{guard:()=>live});await entered.promise;
    if(failure==='dispose')notes.dispose();
    else live=false;
    release.resolve();const result=await restoring;
    assert.equal(result.detached,true);
    assert.equal(await notes.confirmPrimarySave(),false);
    assert.equal(await notes.saveAsync(),false);
    assert.equal((await load(id)).entries.comments.get('42'),'first');
  }finally{release.resolve();db.loadStore=load;db.seedIfMissing=seed;notes.dispose();await db.close();}
 });
}
test('REG-NOTES-OWN-SEED-SUCCESSOR held name retry cannot clobber peer after complete read',async()=>{
 const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db);
 try{
  await notes.hydrateFromIdb();notes.setName('42','first');await notes.flush();
  db.seedIfMissing=async(...args)=>{const receipt=await seed(...args);notes.setName('42','latest');await notes.flush();return receipt;};
  assert.equal((await notes.restoreNotesFromMirror(seedTestBackup)).refreshed,true);db.seedIfMissing=seed;
  await db.putDelta(id,'names','42','peer');
  assert.equal(await notes.saveAsync(),false);
  assert.equal(notes.dirty,true);assert.equal(notes.nameOf('42'),'latest');assert.equal((await db.loadStore(id)).entries.names.get('42'),'peer');
 }finally{db.seedIfMissing=seed;notes.dispose();await db.close();}
});

test('REG-NOTES-OWN-SEED-SUCCESSOR ordinary name caller-wins is unchanged',async()=>{
 const {db,id,notes}=seedTestSetup();
 try{
   await db.putDelta(id,'names','42','first');
   assert.equal((await notes.hydrateFromIdb()).found,true);
   notes.setName('42','local',{save:false});
   await db.putDelta(id,'names','42','peer');
   assert.equal(await notes.saveAsync(),true);
   assert.equal((await db.loadStore(id)).entries.names.get('42'),'local');
 }finally{notes.dispose();await db.close();}
});

for (const peer of [false,true]) for (const laterKind of ['memo','name']) for (const failure of [false,true]) for (const deletion of [false,true]) {
 test('REG-NOTES-OWN-SEED-QUEUED peer='+peer+' later='+laterKind+' failed='+failure+' deleted='+deletion,async()=>{
  const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db),replace=db.replaceStore.bind(db),entered=seedTestDelay(),release=seedTestDelay();
  try {
    await notes.hydrateFromIdb(); notes.setName('42','first'); await notes.flush();
    const finalName=deletion?'':'own-successor';
    db.seedIfMissing=async(...args)=>{const receipt=await seed(...args);notes.setName('42',finalName);await notes.flush();return receipt;};
    assert.equal((await notes.restoreNotesFromMirror(seedTestBackup)).refreshed,true);db.seedIfMissing=seed;
    let count=0;
    db.replaceStore=async(...args)=>{
      if(++count===1){const saved=failure?null:await replace(...args);entered.resolve();await release.promise;if(failure)throw Error('injected first-save failure');return saved;}
      return replace(...args);
    };
    const first=notes.saveAsync();await entered.promise;
    if(laterKind==='memo') notes.setComment('43','independent latest',{save:false});
    else notes.setName('43','independent latest',{save:false});
    const second=notes.saveAsync();
    if(peer)await db.putDelta(id,'names','42','peer');
    release.resolve();await first;
    const canRetry=!(failure&&peer);
    assert.equal(await second,canRetry,'second full save receipt');
    const primary=await db.loadStore(id),kind=laterKind==='memo'?'comments':'names';
    assert.equal(primary.entries[kind].get('43'),canRetry?'independent latest':undefined);
    assert.equal(primary.entries.names.get('42'),peer?'peer':finalName||undefined);
    assert.equal(primary.entries.comments.get('7'),'backup memo');
    if (canRetry) {
      notes.setComment('44','third independent',{save:false});
      assert.equal(await notes.saveAsync(),true);
      const third=await db.loadStore(id);
      assert.equal(third.entries.comments.get('44'),'third independent');
      assert.equal(third.entries.names.get('42'),peer?'peer':finalName||undefined);
    }
  }finally{release.resolve();db.replaceStore=replace;db.seedIfMissing=seed;notes.dispose();await db.close();}
 });
}
for (const mode of ['same-key','same-key-peer','replace']) test('REG-NOTES-OWN-SEED-QUEUED '+mode,async()=>{
 const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db),replace=db.replaceStore.bind(db),entered=seedTestDelay(),release=seedTestDelay();
 try {
  await notes.hydrateFromIdb();notes.setName('42','first');await notes.flush();
  db.seedIfMissing=async(...args)=>{const receipt=await seed(...args);notes.setName('42','own-successor');await notes.flush();return receipt;};
  assert.equal((await notes.restoreNotesFromMirror(seedTestBackup)).refreshed,true);db.seedIfMissing=seed;
  let calls=0;db.replaceStore=async(...args)=>{const receipt=await replace(...args);if(++calls===1){entered.resolve();await release.promise;}return receipt;};
  const first=notes.saveAsync();await entered.promise;
  if(mode==='replace')notes.setName('43','independent',{save:false});else notes.setName('42','third',{save:false});
  const second=notes.saveAsync({replace:mode==='replace'});
  if(mode==='same-key-peer')await db.putDelta(id,'names','42','peer');
  release.resolve();await first;assert.equal(await second,true);
  const actual=await db.loadStore(id);assert.equal(actual.entries.names.get('42'),mode==='replace'?'own-successor':'third');
  if(mode==='replace')assert.equal(actual.entries.names.get('43'),'independent');
 }finally{release.resolve();db.replaceStore=replace;db.seedIfMissing=seed;notes.dispose();await db.close();}
});

for (const route of ['replace','single','chunked']) for (const field of ['meta','entries']) for (const timing of ['async','sync']) {
  test('REG-NOTES-REPLACE-READ-ERROR '+route+'/'+field+'/'+timing, async()=>{
    const {factory}=createMockIndexedDB(), backend=new NotesIdbBackend({indexedDB:factory}), id='synthetic-notes';
    await backend.putDelta(id,'comments','7','prior note');
    const db=await backend.open(), original=db.transaction;
    const cause=new Error('synthetic '+timing+' read failure '+route+'/'+field);
    let aborts=0;
    db.transaction=()=>{
      const tx={error:cause,onerror:null,onabort:null,oncomplete:null,abort(){aborts++;throw new Error('abort already happened');},objectStore(name){
        const read=()=>{
          const bad=(name===NOTES_STORE_META)===(field==='meta');
          if(bad&&timing==='sync'){queueMicrotask(()=>tx.onabort?.());throw cause;}
          const req={};
          queueMicrotask(()=>{
            if(bad){req.error=cause;req.onerror?.();tx.onabort?.();}
            else{req.result=name===NOTES_STORE_META?undefined:[];req.onsuccess?.();}
          }); return req;
        };
        return {get:read,index(){return {getAll:read}}};
      }}; return tx;
    };
    const options=route==='replace'?{replace:true,chunkSize:1}:route==='chunked'?{chunkSize:1}:{chunkSize:3};
    const snapshot={comments:{'7':'edited','8':'another'}};
    try {
      await assert.rejects(backend.replaceStore(id,snapshot,options),e=>e.code==='IDB_ERROR'&&e.message===cause.message);
      // Node test runner fails on an escaped second transaction rejection.
      await new Promise(resolve=>setImmediate(resolve));
      if(route==='single')assert.equal(aborts,1);
    } finally {db.transaction=original;}
    try {
      assert.equal((await backend.loadStore(id)).entries.comments.get('7'),'prior note');
      assert.equal((await backend.replaceStore(id,snapshot,options)).revision,2);
      assert.equal((await backend.loadStore(id)).entries.comments.get('7'),'edited');
      assert.equal((await backend.loadStore(id)).entries.comments.get('8'),'another');
    } finally {await backend.close();}
  });
}
test('REG-NOTES-REPLACE-READ-ERROR synchronous second put rolls back first', async()=>{
  const backend=new NotesIdbBackend({indexedDB:{}}),id='mock';
  const persisted=new Map([['7','prior']]),staged=[];
  const cause=new Error('synchronous synthetic second put failed');
  let aborted=false,puts=0;
  backend.open=async()=>({transaction(){
    const tx={error:null,abort(){aborted=true;tx.error=new Error('rollback abort');tx.onabort?.();},objectStore(name){
      const reqFor=result=>{const req={result};queueMicrotask(()=>req.onsuccess?.());return req;};
      if(name===NOTES_STORE_META)return{get:()=>reqFor({storeId:id,revision:1}),put:()=>{}};
      return {index:()=>({getAll:()=>reqFor([{storeId:id,kind:'comments',key:'7',value:'prior',rev:1}])}),put(rec){if(++puts===2)throw cause;staged.push(rec);}};
    }};
    setImmediate(()=>{if(!aborted){for(const row of staged)persisted.set(row.key,row.value);tx.oncomplete?.();}});
    return tx;
  }});
  await assert.rejects(backend.replaceStore(id,{comments:{'7':'edited','8':'new'}},{chunkSize:3}),e=>e.code==='IDB_ERROR'&&e.message===cause.message);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(puts,2);assert.equal(aborted,true);assert.equal(persisted.get('7'),'prior');
});

for(const post of ['hydrate','clear','dispose','replace']) test('REG-NOTES-OWN-SEED-QUEUED lifecycle '+post,async()=>{
 const {db,id,notes}=seedTestSetup(),seed=db.seedIfMissing.bind(db);
 try{
  await notes.hydrateFromIdb();notes.setName('42','first');await notes.flush();
  db.seedIfMissing=async(...args)=>{const receipt=await seed(...args);notes.setName('42','own-successor');await notes.flush();return receipt;};
  assert.equal((await notes.restoreNotesFromMirror(seedTestBackup)).refreshed,true);db.seedIfMissing=seed;
  assert.equal(await notes.saveAsync(),true);
  await db.putDelta(id,'names','42','peer');
  if(post==='hydrate'){
    assert.equal((await notes.hydrateFromIdb()).found,true);assert.equal(notes.nameOf('42'),'peer');
    notes.setComment('44','new memo',{save:false});assert.equal(await notes.saveAsync(),true);assert.equal((await db.loadStore(id)).entries.names.get('42'),'peer');
    notes.setName('42','explicit',{save:false});await db.putDelta(id,'names','42','later-peer');assert.equal(await notes.saveAsync(),true);assert.equal((await db.loadStore(id)).entries.names.get('42'),'explicit');
  }else if(post==='clear'){
    assert.equal(await notes.clear({durable:true}),true);notes.setName('42','fresh',{save:false});assert.equal(await notes.saveAsync(),true);const r=await db.loadStore(id);assert.equal(r.entries.names.get('42'),'fresh');assert.equal(r.entries.comments.has('7'),false);
  }else if(post==='dispose'){
    notes.dispose();const reopened=new NoteStore(id,[],{idb:db,storage:null,enableSync:false});try{assert.equal((await reopened.hydrateFromIdb()).found,true);assert.equal(reopened.nameOf('42'),'peer');reopened.setComment('44','new memo',{save:false});assert.equal(await reopened.saveAsync(),true);assert.equal((await db.loadStore(id)).entries.names.get('42'),'peer');}finally{reopened.dispose();}
  }else{
    notes.setName('43','independent',{save:false});assert.equal(await notes.saveAsync({replace:true}),true);const r=await db.loadStore(id);assert.equal(r.entries.names.get('42'),'own-successor');assert.equal(r.entries.names.get('43'),'independent');
  }
 }finally{db.seedIfMissing=seed;notes.dispose();await db.close();}
});

test('NOTES-ATOMIC-REPLACE a failed chunk cannot overwrite existing notes or expose a partial migration', async () => {
  const { factory, stats, databases } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });
  await backend.putDelta('notes', 'names', '1', 'old');
  await backend.putDelta('notes', 'comments', '1', 'keep until commit');
  const original = await backend.loadStore('notes');
  const entries = databases.get(NOTES_IDB_NAME).stores.get(NOTES_STORE_ENTRIES);
  const snapshot = { names: { 1: 'changed', 2: 'new' }, generation: 'replacement' };

  for (const id of ['notes', 'migration']) {
    stats.failPutAfter = stats.puts + 1;
    await assert.rejects(backend.replaceStore(id, snapshot, { replace: true, chunkSize: 1 }),
      { code: 'QUOTA_EXCEEDED' });
    assert.deepEqual(await backend.loadStore('notes'), original);
    assert.equal((await backend.loadStore('migration')).found, false);
    assert.equal(entries.records.size, 2, 'staging data is removed even while puts fail');
  }
  stats.failPutAfter = Infinity;
  const saved = await backend.replaceStore('notes', snapshot, { replace: true, chunkSize: 1 });
  assert.equal(saved.revision, original.meta.revision + 1);
  const result = await backend.loadStore('notes');
  assert.deepEqual(Object.fromEntries(result.entries.names), snapshot.names);
  assert.equal(result.entries.comments.size, 0);
  assert.equal(entries.records.size, 2);
  await backend.close();
});

test('NOTES-ATOMIC-REPLACE metadata quota failure rolls back overwrites, inserts and stale deletes', async () => {
  for (const [replace, chunkSize] of [[true, 1], [true, 2000], [false, 1], [false, 2000]]) {
    const { factory, stats } = createMockIndexedDB();
    const backend = new NotesIdbBackend({ indexedDB: factory });
    await backend.putDelta('notes', 'names', '1', 'old');
    await backend.putDelta('notes', 'comments', '1', 'still here');
    const original = await backend.loadStore('notes');
    stats.failMetaPut = true;
    stats.bubbleRequestError = true;
    await assert.rejects(backend.replaceStore('notes', { names: { 1: 'changed', 2: 'new' } }, { replace, chunkSize }),
      { code: 'QUOTA_EXCEEDED' });
    assert.deepEqual(await backend.loadStore('notes'), original);
    await backend.close();
  }
});

test('NOTES-ATOMIC-REPLACE a failed large merge cannot expose uncommitted rows', async () => {
  const { factory, stats } = createMockIndexedDB();
  const backend = new NotesIdbBackend({ indexedDB: factory });
  await backend.putDelta('merge', 'names', '1', 'original');
  const original = await backend.loadStore('merge');
  stats.failPutAfter = stats.puts + 1;
  await assert.rejects(backend.replaceStore('merge', { names: { 1: 'changed', 2: 'new' } },
    { chunkSize: 1 }), { code: 'QUOTA_EXCEEDED' });
  assert.deepEqual(await backend.loadStore('merge'), original);
  await backend.close();
});

for (const [kind, key, set] of [
  ['names', '7', (notes, value, save) => notes.setName('7', value, { save })],
  ['vars', '7:a1', (notes, value, save) => notes.setVarName(7n, 'a1', value, { save })],
  ['types', '7:t', (notes, value, save) => notes.setType(7n, 't', value, { save })],
]) {
  test(`REG-NOTES-PASSIVE-ROW: a disjoint receipt cannot authorize stale ${kind} after peer edits`, async () => {
    const { NoteStore } = await import('../js/names.js');
    const { factory } = createMockIndexedDB();
    const a = new NotesIdbBackend({ indexedDB: factory });
    const b = new NotesIdbBackend({ indexedDB: factory });
    for (const operation of ['rename', 'delete', 'replace']) {
      const id = 'passive-name-' + operation;
      await b.putDelta(id, kind, key, 'old');
      const notes = new NoteStore(id, [], { idb: a, enableSync: false, storage: null });
      await notes.hydrateFromIdb();
      if (operation === 'replace') await b.replaceStore(id, { names: { 21: 'replacement' } }, { replace: true });
      else await b.putDelta(id, kind, key, operation === 'rename' ? 'peer' : null);
      notes.setName('9', 'mine');
      await notes.flush();
      assert.equal(await notes.saveAsync(), true);
      const { entries } = await b.loadStore(id);
      assert.equal(entries[kind].get(key), operation === 'rename' ? 'peer' : undefined, operation);
      assert.equal(entries.names.get('9'), 'mine');
      if (operation === 'replace') assert.equal(entries.names.get('21'), 'replacement');
      assert.equal(set(notes, 'local_change', false), true);
      assert.equal(await notes.saveAsync(), true);
      assert.equal((await b.loadStore(id)).entries[kind].get(key), 'local_change');
      notes.dispose();
    }
    await a.close();
    await b.close();
  });

  test(`REG-NOTES-PASSIVE-ROW: queued snapshot cannot replay acknowledged ${kind} over a successor`, async () => {
    const { NoteStore } = await import('../js/names.js');
    for (const point of [true, false]) {
      const { factory } = createMockIndexedDB();
      const a = new NotesIdbBackend({ indexedDB: factory });
      const b = new NotesIdbBackend({ indexedDB: factory });
      const id = 'queued-name';
      await b.putDelta(id, kind, key, 'old');
      const notes = new NoteStore(id, [], { idb: a, enableSync: false, storage: null });
      await notes.hydrateFromIdb();
      const method = point ? 'putDelta' : 'replaceStore';
      const write = a[method].bind(a);
      a[method] = async (...args) => {
        a[method] = write;
        const receipt = await write(...args);
        await b.putDelta(id, kind, key, 'peer');
        return receipt;
      };
      assert.equal(set(notes, 'mine', point), true);
      if (!point) notes.save();
      assert.equal(await notes.saveAsync(), true);
      assert.equal((await b.loadStore(id)).entries[kind].get(key), 'peer', method);
      notes.dispose();
      await a.close();
      await b.close();
    }
  });
}

test('REG-NOTES-STAGE-OPEN (#10297) collects crashed batches without racing a live tab', async () => {
  const { factory, databases } = createMockIndexedDB();
  const client = () => new NotesIdbBackend({ indexedDB:factory });
  const writer = client();
  await writer.putDelta('live', 'names', '1', 'original');
  const entries = databases.get(NOTES_IDB_NAME).stores.get(NOTES_STORE_ENTRIES).records;
  const stages = () => [...entries.values()].filter(row => Array.isArray(row.storeId));
  const held = new Set();
  const locks = {
    async request(name, options, run) {
      if (options.mode === 'shared') {
        held.add(name);
        try { return await run({ name }); } finally { held.delete(name); }
      }
      assert.equal(options.ifAvailable, true);
      return run(held.has(name) ? null : { name });
    },
  };
  const previous = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const range = Object.getOwnPropertyDescriptor(globalThis, 'IDBKeyRange');
  Object.defineProperty(navigator, 'locks', { configurable:true, value:locks });
  Object.defineProperty(globalThis, 'IDBKeyRange', { configurable:true, value:{
    lowerBound(key) { assert.deepEqual(key, [[]]); return { privateStages:true }; },
  } });
  try {
    const block = await pauseCommittedBatch(writer);
    const save = writer.replaceStore('other', { names:{ 2:'two', 3:'three' } }, { chunkSize:1 });
    await block.paused;
    const [orphan] = stages();
    assert.equal(orphan.kind, 'stage');
    try {
      const reader = client();
      await reader.open();
      assert.deepEqual(stages(), [orphan]);
      await reader.close();
    } finally { block.release(); }
    await save;
    assert.equal(stages().length, 0);
    // Restore the exact committed chunk left by closing before publication.
    entries.set(JSON.stringify([orphan.storeId, orphan.kind, orphan.key]), orphan);
    const reopened = client();
    await reopened.open();
    assert.equal(stages().length, 0);
    assert.equal((await reopened.loadStore('live')).entries.names.get('1'), 'original');
    assert.deepEqual(Object.fromEntries((await reopened.loadStore('other')).entries.names), { 2:'two', 3:'three' });
    await reopened.close();
  } finally {
    if (previous) Object.defineProperty(navigator, 'locks', previous);
    else delete navigator.locks;
    if (range) Object.defineProperty(globalThis, 'IDBKeyRange', range);
    else delete globalThis.IDBKeyRange;
    await writer.close();
  }
});
