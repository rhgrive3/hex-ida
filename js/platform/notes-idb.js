/**
 * IndexedDB delta/snapshot store for Hex NoteStore and ProductWorkspace.
 *
 * Database: `hex-notes-v1` (version 1)
 * Object stores:
 *  - `entries`:  keyPath `['storeId', 'kind', 'key']`, index `byStore` on `storeId`
 *  - `meta`:     keyPath `'storeId'`
 *  - `projects`: keyPath `'projectKey'`
 *
 * All mutating operations are serialized through a single-writer Promise queue
 * (`_enqueueWrite`) to avoid overlapping IndexedDB transactions. Errors are
 * normalized with `{ code: 'QUOTA_EXCEEDED' | 'IDB_ERROR', message, cause }`.
 */

import { recordFallback } from '../core/wasm-telemetry.js';
export const NOTES_IDB_NAME = 'hex-notes-v1';
export const NOTES_IDB_VERSION = 1;
export const NOTES_STORE_ENTRIES = 'entries';
export const NOTES_STORE_META = 'meta';
export const NOTES_STORE_PROJECTS = 'projects';
export const NOTES_INDEX_BY_STORE = 'byStore';

const VALID_KINDS = new Set(['names', 'comments', 'vars', 'types']);
const DEFAULT_CHUNK_SIZE = 2000;

/**
 * Return true when IndexedDB is usable in the given environment.
 * Returns false in Node test environments, opaque `origin === 'null'` contexts,
 * or when `indexedDB.open` is absent.
 *
 * @param {object} [env=globalThis]
 * @returns {boolean}
 */
export function isNotesIdbAvailable(env = globalThis) {
  try {
    if (!env) return false;
    if (env.location && env.location.origin === 'null') return false;
    const factory = env.indexedDB;
    return Boolean(factory && typeof factory.open === 'function');
  } catch {
    return false;
  }
}

function isQuotaError(err) {
  if (!err) return false;
  if (err.code === 'QUOTA_EXCEEDED') return true;
  if (err.name === 'QuotaExceededError') return true;
  if (err.code === 22 || err.code === 1014) return true;
  if (typeof err.message === 'string' && /quota/i.test(err.message)) return true;
  return false;
}

/**
 * Normalize any IndexedDB / DOMException error into a structured Error
 * carrying `{ code: 'QUOTA_EXCEEDED' | 'IDB_ERROR', message, cause }`.
 *
 * @param {unknown} err
 * @param {string} [fallbackMessage]
 * @returns {Error & { code: 'QUOTA_EXCEEDED' | 'IDB_ERROR', cause: unknown }}
 */
export function normalizeNotesIdbError(err, fallbackMessage = 'IndexedDB operation failed') {
  if (err && typeof err === 'object' && (err.code === 'QUOTA_EXCEEDED' || err.code === 'IDB_ERROR') && err instanceof Error) {
    return err;
  }
  const quota = isQuotaError(err);
  const code = quota ? 'QUOTA_EXCEEDED' : 'IDB_ERROR';
  const rawMessage = err && typeof err === 'object' && typeof err.message === 'string' && err.message
    ? err.message
    : (typeof err === 'string' && err ? err : fallbackMessage);
  const out = new Error(rawMessage);
  out.name = quota ? 'QuotaExceededError' : 'NotesIdbError';
  out.code = code;
  out.cause = err ?? null;
  return out;
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(normalizeNotesIdbError(req.error, 'IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    tx.oncomplete = () => finish(resolve);
    // NOTES-ATOMIC-REPLACE (tests/notes-idb.test.mjs): the metadata put
    // can bubble QuotaExceededError before abort has set tx.error.
    tx.onerror = event => finish(reject, normalizeNotesIdbError(tx.error ?? event?.target?.error, 'IndexedDB transaction failed'));
    tx.onabort = () => finish(reject, normalizeNotesIdbError(tx.error, 'IndexedDB transaction aborted'));
  });
}

// Unlike the current cleared flag, this fence survives subsequent edits.
function clearRevision(meta) {
  return Number.isFinite(meta?.lastClearRevision) ? meta.lastClearRevision
    : (meta?.cleared === true && Number.isFinite(meta.revision) ? meta.revision : 0);
}

// REG-NOTES-CLEAR-STRUCTS (#10282, tests/notes-idb.test.mjs): structures
// have no per-key localDirty records. Replay only edits since the last local
// snapshot, rejecting ambiguous legacy names or concurrent edits before I/O.
function mergeConcurrentStructs(base, local, remote, remotelyCleared) {
  if (!Array.isArray(local)) return remote;
  if (!Array.isArray(base)) return remotelyCleared ? remote : local;
  // REG-NOTES-STRUCT-SYNC (#10282, tests/notes-idb.test.mjs): an
  // ordinary remote save can race notification just like a clear.
  // Preserve local ordering if nobody changed the stored structures.
  if (!remotelyCleared && JSON.stringify(remote) === JSON.stringify(base)) return local;
  const byName = rows => {
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row?.name)) groups.set(row?.name, []);
      groups.get(row?.name).push(row);
    }
    return groups;
  };
  const before = byName(base), after = byName(local), current = byName(remote);
  const changes = new Map();
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(name) || [], next = after.get(name) || [], stored = current.get(name) || [];
    const value = JSON.stringify(next);
    if (value === JSON.stringify(old) || value === JSON.stringify(stored)) continue;
    if (typeof name !== 'string' || !name || old.length > 1 || next.length > 1 ||
        JSON.stringify(stored) !== JSON.stringify(old)) {
      throw new Error('notes-structure-conflict');
    }
    changes.set(name, next);
  }
  const merged = remote.flatMap(row => changes.get(row?.name) ?? [row]);
  for (const [name, rows] of changes) {
    if (!current.has(name)) merged.push(...rows);
  }
  return merged;
}

// A full replacement may physically remove a key. Keep its revision
// separately from the clear fence so an older absent-key edit cannot ABA.
function commentFence(meta) {
  return Math.max(clearRevision(meta), Number.isSafeInteger(meta?.lastNoteReplacementRevision) ? meta.lastNoteReplacementRevision : 0);
}
function sameCommentWitness(meta, row, basis) {
  if (!basis) return true;
  return Number.isSafeInteger(basis.entryRevision) && Number.isSafeInteger(basis.fenceRevision)
    && (Number.isSafeInteger(row?.rev) ? row.rev : 0) === basis.entryRevision
    && commentFence(meta) === basis.fenceRevision;
}

// REG-NOTES-BULK-CLEAR (tests/notes-idb.test.mjs): clear may commit
// between two bulk batches. Check its durable watermark in the SAME
// transaction as every subsequent put/delete/publication, including the last
// metadata write. A losing task may remove only its own staging records.
async function writeBulkBatch(db, id, plannedMeta, apply) {
  const tx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readwrite');
  const done = txDone(tx);
  let conflict = null, cause;
  const abort = error => { cause = error; tx.abort(); };
  const schedule = () => {
    const meta = tx.objectStore(NOTES_STORE_META);
    const req = meta.get(id);
    req.onsuccess = () => {
      const actual = req.result;
      if (clearRevision(actual) !== clearRevision(plannedMeta)) { conflict = 'notes-snapshot-cleared'; return; }
      // Never put an older metadata revision. Otherwise a later clear can
      // reuse the same revision as a snapshot taken before that clear.
      if ((actual?.revision ?? 0) !== (plannedMeta?.revision ?? 0)) { conflict = 'notes-snapshot-changed'; return; }
      try { apply(tx.objectStore(NOTES_STORE_ENTRIES), meta, abort); }
      catch (error) { abort(error); }
    };
  };
  try { schedule(); } catch (error) { cause = error; tx.abort(); }
  try { await done; } catch (err) { throw cause || err; }
  if (conflict) throw new Error(conflict);
}

// REG-NOTES-STAGE-OPEN (#10297, tests/notes-idb.test.mjs): closing a
// tab after batch one skips the catch cleanup. Hold a shared Web Lock
// across all batches so another tab can sweep only when no save is live.
// Without cross-tab coordination leave private rows alone.
function stageLockName(db) {
  return 'hex.notes.staging:' + db.name;
}

async function collectAbandonedStages(db) {
  try {
    const locks = globalThis.navigator?.locks;
    if (!locks) return;
    await locks.request(stageLockName(db), { mode:'exclusive', ifAvailable:true }, async lock => {
      if (!lock) return;
      const tx = db.transaction(NOTES_STORE_ENTRIES, 'readwrite');
      // IndexedDB sorts array store IDs after every public (string) ID.
      // Delete by primary key range without materializing any note values.
      tx.objectStore(NOTES_STORE_ENTRIES).delete(IDBKeyRange.lowerBound([[]]));
      await txDone(tx);
    });
  } catch (error) {
    recordFallback('notes-idb:open-stage-cleanup', error);
  }
}

// NOTES-ATOMIC-REPLACE (tests/notes-idb.test.mjs): with chunkSize 1,
// failing after overwriting names:1 but before names:2 exposed the new
// name under the old revision. Stage batches under array IDs (all public
// store IDs are strings), then change live rows and metadata atomically.
async function publishBulkSnapshot(db, id, existingMeta, nextMeta, records, staleKeys, batchSize) {
  const count = Math.max(records.length, staleKeys.length);
  const publish = () => commitBulkSnapshot(db, id, existingMeta, nextMeta, records, staleKeys, batchSize);
  const locks = count > batchSize && globalThis.navigator?.locks;
  return locks ? locks.request(stageLockName(db), { mode:'shared' }, publish) : publish();
}

async function commitBulkSnapshot(db, id, existingMeta, nextMeta, records, staleKeys, batchSize) {
  const staged = [];
  const count = Math.max(records.length, staleKeys.length);
  try {
    if (count > batchSize) {
      const stageId = [id, crypto.getRandomValues(new Uint32Array(4)).join('-')];
      for (let i = 0; i < count; i += batchSize) {
        const chunk = {
          storeId: stageId, kind: 'stage', key: i,
          puts: records.slice(i, i + batchSize),
          deletes: staleKeys.slice(i, i + batchSize),
        };
        await writeBulkBatch(db, id, existingMeta, entries => entries.put(chunk));
        staged.push([stageId, chunk.kind, i]);
      }
    }
    await writeBulkBatch(db, id, existingMeta, (entries, meta, abort) => {
      function write(puts, deletes) {
        for (const record of puts) entries.put(record);
        for (const key of deletes) entries.delete(key);
      }
      // Queue each batch inside an active request callback so WebKit
      // cannot auto-commit the transaction between batches.
      function publish(index) {
        if (index === staged.length) {
          meta.put(nextMeta);
          return;
        }
        const key = staged[index];
        const request = entries.get(key);
        request.onsuccess = () => {
          try {
            entries.delete(key);
            write(request.result.puts, request.result.deletes);
            publish(index + 1);
          } catch (error) { abort(error); }
        };
      }
      if (!staged.length) write(records, staleKeys);
      publish(0);
    });
  } catch (error) {
    if (staged.length) {
      try {
        const cleanup = db.transaction([NOTES_STORE_ENTRIES], 'readwrite');
        const entries = cleanup.objectStore(NOTES_STORE_ENTRIES);
        for (const key of staged) entries.delete(key);
        await txDone(cleanup);
      } catch { recordFallback('notes-idb:bulk-stage-cleanup'); }
    }
    throw error;
  }
}

function normalizeChunkSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CHUNK_SIZE;
  return Math.floor(n);
}

function toEntriesList(source) {
  if (!source) return [];
  if (source instanceof Map) return [...source.entries()];
  if (Array.isArray(source)) {
    const out = [];
    for (const item of source) {
      if (Array.isArray(item) && item.length >= 2) {
        out.push([String(item[0]), item[1]]);
      } else if (item && typeof item === 'object' && item.key != null) {
        out.push([String(item.key), item.value]);
      }
    }
    return out;
  }
  if (typeof source === 'object') return Object.entries(source);
  return [];
}

function toRecordMap(source) {
  const map = new Map();
  if (!source) return map;
  if (source instanceof Map) {
    for (const [k, v] of source.entries()) map.set(String(k), v);
    return map;
  }
  if (typeof source === 'object') {
    for (const [k, v] of Object.entries(source)) map.set(String(k), v);
  }
  return map;
}

function makeCompositeKey(kind, key) {
  return `${kind}:${key}`;
}

function parseCompositeKey(compositeKey) {
  const idx = compositeKey.indexOf(':');
  if (idx <= 0) return null;
  const kind = compositeKey.slice(0, idx);
  const key = compositeKey.slice(idx + 1);
  if (!VALID_KINDS.has(kind)) return null;
  return { kind, key };
}

function normalizeStoreId(storeId) {
  if (typeof storeId !== 'string' || !storeId) {
    throw normalizeNotesIdbError(new TypeError('storeId must be a non-empty string'), 'Invalid storeId');
  }
  return storeId;
}

function normalizeKind(kind) {
  if (!VALID_KINDS.has(kind)) {
    throw normalizeNotesIdbError(new TypeError(`Unsupported entry kind: ${String(kind)}`), 'Invalid entry kind');
  }
  return kind;
}

export class NotesIdbBackend {
  constructor({ dbName = NOTES_IDB_NAME, indexedDB = globalThis.indexedDB } = {}) {
    this._dbName = dbName || NOTES_IDB_NAME;
    this._idbFactory = indexedDB ?? null;
    this._db = null;
    this._openPromise = null;
    this._writeQueue = Promise.resolve();
    this._writePending = 0;
    this._commentFenceReads = new Map();
    this._closed = false;
  }

  // #10290 (issue-458-ghidra-trigger.mjs, notes-idb.test.mjs): names.js
  // also serves the decompiler. Reuse the active storage adapter for late
  // edits without pulling browser persistence into the decompiler graph.
  mergeRecoveredStructs(base, local, meta) {
    return mergeConcurrentStructs(base, local, meta.structs, !!meta.cleared);
  }

  /**
   * Open (or return the already-open) IndexedDB database.
   * Concurrent calls share a single in-flight open request.
   *
   * @returns {Promise<IDBDatabase>}
   */
  async open() {
    if (this._db) return this._db;
    if (this._openPromise) return this._openPromise;
    if (!this._idbFactory || typeof this._idbFactory.open !== 'function') {
      throw normalizeNotesIdbError(new Error('IndexedDB is unavailable'), 'IndexedDB is unavailable');
    }

    this._closed = false;
    let syncFailed = false;
    const openPromise = new Promise((resolve, reject) => {
      let settled = false;
      let req;
      try {
        req = this._idbFactory.open(this._dbName, NOTES_IDB_VERSION);
      } catch (err) {
        settled = true;
        syncFailed = true;
        reject(normalizeNotesIdbError(err, 'Failed to open IndexedDB'));
        return;
      }

      req.onupgradeneeded = (event) => {
        const db = event?.target?.result || req.result;
        if (!db.objectStoreNames.contains(NOTES_STORE_ENTRIES)) {
          const entryStore = db.createObjectStore(NOTES_STORE_ENTRIES, {
            keyPath: ['storeId', 'kind', 'key'],
          });
          entryStore.createIndex(NOTES_INDEX_BY_STORE, 'storeId', { unique: false });
        } else if (req.transaction) {
          const entryStore = req.transaction.objectStore(NOTES_STORE_ENTRIES);
          if (!entryStore.indexNames.contains(NOTES_INDEX_BY_STORE)) {
            entryStore.createIndex(NOTES_INDEX_BY_STORE, 'storeId', { unique: false });
          }
        }
        if (!db.objectStoreNames.contains(NOTES_STORE_META)) {
          db.createObjectStore(NOTES_STORE_META, { keyPath: 'storeId' });
        }
        if (!db.objectStoreNames.contains(NOTES_STORE_PROJECTS)) {
          db.createObjectStore(NOTES_STORE_PROJECTS, { keyPath: 'projectKey' });
        }
      };

      req.onsuccess = async () => {
        const db = req.result;
        if (!settled && !this._closed) await collectAbandonedStages(db);
        if (settled || this._closed) {
          try { db?.close?.(); } catch { recordFallback('notes-idb:catch_L223'); }
          if (!settled) {
            settled = true;
            this._openPromise = null;
            reject(normalizeNotesIdbError(new Error('IndexedDB closed during open'), 'IndexedDB closed during open'));
          }
          return;
        }
        settled = true;
        this._db = db;
        this._openPromise = null;
        if (typeof db.onversionchange !== 'undefined' || 'onversionchange' in db) {
          db.onversionchange = () => {
            try { db.close(); } catch { recordFallback('notes-idb:catch_L236'); }
            if (this._db === db) this._db = null;
          };
        }
        try {
          db.onclose = () => {
            if (this._db === db) this._db = null;
          };
        } catch { recordFallback('notes-idb:catch_L244'); }
        resolve(db);
      };

      req.onerror = () => {
        if (settled) return;
        settled = true;
        this._openPromise = null;
        reject(normalizeNotesIdbError(req.error, 'Failed to open IndexedDB'));
      };

      req.onblocked = () => {
        if (settled) return;
        settled = true;
        this._openPromise = null;
        reject(normalizeNotesIdbError(new Error('IndexedDB open blocked'), 'IndexedDB open blocked'));
      };
    });

    if (!syncFailed) this._openPromise = openPromise;
    return openPromise;
  }

  /**
   * Serialize all mutating operations through a single-writer Promise chain.
   * A failure in one write does not poison subsequent queued writes.
   */
  _enqueueWrite(fn, { reserve = false } = {}) {
    // Only an idle already-open ordinary point writer may reserve a native
    // transaction at the edit action. Other operations retain FIFO order.
    const immediate=reserve&&this._writePending===0&&Boolean(this._db);
    this._writePending++;
    let run;
    if(immediate){
      try{run=Promise.resolve(fn(true));}catch(error){run=Promise.reject(error);}
    }else{
      const start=()=>fn(false);
      run=this._writeQueue.then(start,start);
    }
    const finish=()=>{this._writePending--;};
    this._writeQueue=run.then(finish,finish);
    return run;
  }

  /**
   * Load all entries, tombstones, and metadata for a given storeId.
   *
   * @param {string} storeId
   * @returns {Promise<{ found: boolean, entries: { names: Map, comments: Map, vars: Map, types: Map }, tombstones: Map<string, { rev: number, updatedAt: number }>, commentRevisions: Map<string,number>, meta: object | null }>}
   */
  async loadStore(storeId) {
    const id = normalizeStoreId(storeId);
    const db = await this.open();
    try {
      const tx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readonly');
      const done = txDone(tx);
      const metaStore = tx.objectStore(NOTES_STORE_META);
      const entryStore = tx.objectStore(NOTES_STORE_ENTRIES);
      const byStore = entryStore.index(NOTES_INDEX_BY_STORE);

      // REG-PROJECT-IDB-ERROR (tests/notes-idb.test.mjs): a failed request
      // may also reject the transaction receipt, which must be observed.
      const [meta, rows] = await Promise.all([
        requestToPromise(metaStore.get(id)),
        requestToPromise(byStore.getAll(id)),
        done,
      ]);

      const entries = {
        names: new Map(),
        comments: new Map(),
        vars: new Map(),
        types: new Map(),
      };
      const tombstones = new Map();
      const commentRevisions = new Map();
      const list = Array.isArray(rows) ? rows : [];

      for (const row of list) {
        if (!row || !VALID_KINDS.has(row.kind) || typeof row.key !== 'string') continue;
        if (row.kind === 'comments') commentRevisions.set(row.key, Number.isSafeInteger(row.rev) ? row.rev : 0);
        if (row.deleted) {
          tombstones.set(makeCompositeKey(row.kind, row.key), {
            rev: Number.isFinite(row.rev) ? row.rev : 0,
            updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
          });
        } else {
          entries[row.kind].set(row.key, row.value == null ? '' : String(row.value));
        }
      }

      const found = Boolean(meta || list.length > 0);
      return {
        found,
        entries,
        tombstones,
        commentRevisions,
        meta: meta || null,
      };
    } catch (err) {
      throw normalizeNotesIdbError(err, 'Failed to load store from IndexedDB');
    }
  }

  // Reserve a real metadata read at a genuinely new comment's edit
  // action, not when a queued write later drains. An already-observed
  // absent key may be created after a preceding clear, but a later clear
  // must not resurrect an older unsubmitted draft.
  captureCommentFence(storeId) {
    if (!this._db) return null;
    // Synchronous burst edits may conservatively share an earlier action-time
    // fence in this same turn; never refresh it at writer-queue drain.
    const previous=this._commentFenceReads.get(storeId);
    if(previous)return previous;
    try {
      const tx=this._db.transaction([NOTES_STORE_META],'readonly');
      const done=txDone(tx);
      const witness={revision:null,ready:null};
      this._commentFenceReads.set(storeId,witness);
      queueMicrotask(()=>{if(this._commentFenceReads.get(storeId)===witness)this._commentFenceReads.delete(storeId);});
      witness.ready=Promise.all([requestToPromise(tx.objectStore(NOTES_STORE_META).get(storeId)),done])
        .then(([meta])=>{witness.revision=commentFence(meta);},error=>{recordFallback('notes-idb:comment-fence-unavailable',error);});
      return witness;
    } catch(error) { recordFallback('notes-idb:comment-fence-unavailable',error); return null; }
  }

  // REG-NOTES-MIRROR-SEED (tests/notes-idb.test.mjs): a prior missing
  // read is only a hint. A peer's first write or clear must win if it
  // commits before this transaction; never replace an existing primary.
  /** @param {string} storeId @param {{[key:string]:any}} snapshot @param {{guard?:()=>boolean, pending?:Map<string,any>, localStructs?:object[], baseStructs?:object[]}} [options] */
  seedIfMissing(storeId, snapshot = {}, { guard = () => true, pending, localStructs, baseStructs } = {}) {
    const id = normalizeStoreId(storeId);
    const rows = new Map();
    const ts = Date.now();
    for (const kind of VALID_KINDS) {
      for (const [key, value] of toEntriesList(snapshot?.[kind])) {
        if (value == null || !String(key)) continue;
        rows.set(makeCompositeKey(kind, key), { storeId:id, kind, key:String(key),
          value:String(value), deleted:false, rev:1, updatedAt:ts });
      }
    }
    for (const [compKey] of toRecordMap(snapshot?.tombstones)) {
      const parsed = parseCompositeKey(compKey);
      if (!parsed || !parsed.key) continue;
      rows.set(compKey, { storeId:id, ...parsed, value:null, deleted:true, rev:1, updatedAt:ts });
    }
    // #10290 (notes-idb.test.mjs): commit the user's queued edits in the
    // same insert-only transaction as the mirror, including any deletions.
    for (const [key, edit] of pending || []) {
      rows.set(key, { storeId:id, kind:edit.kind, key:edit.key, value:edit.value,
        deleted:edit.deleted, rev:1, updatedAt:edit.updatedAt });
    }
    const meta = { storeId:id, revision:1, generation:snapshot?.generation || '',
      structs:Array.isArray(snapshot?.structs) ? snapshot.structs : [],
      cleared:false, lastClearRevision:0, lastNoteReplacementRevision:0, updatedAt:ts,
      migratedFromLocalStorage:Boolean(snapshot?.migratedFromLocalStorage) };
    return this._enqueueWrite(async () => {
      const db = await this.open();
      const tx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readwrite');
      const done = txDone(tx);
      try {
        const metas = tx.objectStore(NOTES_STORE_META);
        const entries = tx.objectStore(NOTES_STORE_ENTRIES);
        const existing = await requestToPromise(metas.get(id));
        // Count orphan rows too. Some supported test adapters expose getAll
        // rather than count; both checks belong to this exact transaction.
        const index = entries.index(NOTES_INDEX_BY_STORE);
        const count = existing ? 0 : (typeof index.count === 'function'
          ? await requestToPromise(index.count(id))
          : (await requestToPromise(index.getAll(id))).length);
        if (existing || count) {
          await done;
          return { seeded:false, primaryPresent:true, revision:existing?.revision ?? null };
        }
        if (!guard()) {
          await done;
          return { seeded:false, primaryPresent:false, revision:0 };
        }
        // #10290 (notes-idb.test.mjs): a structure added before recovery
        // is an edit to the backup, not a complete legacy snapshot.
        if (localStructs) meta.structs = mergeConcurrentStructs(baseStructs, localStructs, meta.structs, false);
        if (!rows.size && !meta.structs.length) {
          await done;
          return { seeded:false, primaryPresent:false, revision:0, empty:true };
        }
        // Do not publish metadata or any prefix unless every row commits.
        for (const row of rows.values()) entries.put(row);
        metas.put(meta);
        await done;
        return { seeded:true, primaryPresent:true, revision:1 };
      } catch (error) {
        try { tx.abort(); } catch { recordFallback('notes-idb:seed-abort-failed'); }
        await Promise.allSettled([done]);
        throw normalizeNotesIdbError(error, 'Failed to seed missing notes');
      }
    });
  }

  // Returning null means the caller must keep the original action-time
  // witness path; a delayed/wrapped backend cannot pretend it reserved now.
  tryReserveCommentDelta(storeId,key,value,options) {
    if(!this._db||this._writePending||this.putDelta!==NotesIdbBackend.prototype.putDelta)return null;
    return this.putDelta(storeId,'comments',key,value,{...options,reserveEditFence:true});
  }

  /**
   * Persist a single delta entry in O(1).
   * When `value == null`, writes a tombstone record (`deleted: true`) rather than
   * physically deleting, so concurrent tabs performing OCC merges preserve the deletion.
   *
   * @param {string} storeId
   * @param {'names'|'comments'|'vars'|'types'} kind
   * @param {string} key
   * @param {string|null|undefined} value
   * @param {{ generation?: string, rev?: number, updatedAt?: number, commentBasis?: {entryRevision:number,fenceRevision:number}, reserveEditFence?:boolean, recovering?:boolean }} [options]
   * @returns {Promise<{ revision: number, commentConflict?:boolean, commentFenceRevision?:number, pendingSeed?:boolean }>}
   */
  putDelta(storeId, kind, key, value, { generation, rev, updatedAt, commentBasis, reserveEditFence = false, recovering = false } = {}) {
    const id = normalizeStoreId(storeId);
    const validKind = normalizeKind(kind);
    const entryKey = String(key);

    return this._enqueueWrite(async reserved => {
      const db = this._db || await this.open();
      try {
        const tx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readwrite');
        const done = txDone(tx);
        const metaStore = tx.objectStore(NOTES_STORE_META);
        const entryStore = tx.objectStore(NOTES_STORE_ENTRIES);

        let nextRevision = 0, fenceRevision = 0, conflict = false, cause;
        let existingMeta, row, metaReady=false;
        let pendingSeed=false;
        const checkRow=recovering || (validKind==='comments' && Boolean(commentBasis));
        let rowReady=!checkRow;
        const fail=error=>{
          if(cause)return;
          cause=error;
          try { tx.abort(); } catch { recordFallback('notes-idb:point-abort-failed'); }
        };
        const writeWhenReady=()=>{
          if(!metaReady||!rowReady||cause)return;
          try{
            const currentRev=Number.isFinite(existingMeta?.revision)?existingMeta.revision:0;
            fenceRevision=commentFence(existingMeta);
            // #10290 (notes-idb.test.mjs): do not establish a partial
            // primary while a backup is pending. On peer creation only a
            // disjoint new key may be added; never undo a clear or deletion.
            if (recovering && (!existingMeta || row || fenceRevision)) {
              pendingSeed = true;
              return;
            }
            if(commentBasis){
              // An idle native transaction reserved at this edit action may
              // establish a new key's fence. Never relax the row CAS.
              const witness=reserved&&reserveEditFence&&commentBasis.entryRevision===0&&!row
                ?{...commentBasis,fenceRevision}:commentBasis;
              if(!sameCommentWitness(existingMeta,row,witness)){
                conflict=true;nextRevision=currentRev;return;
              }
            }
            nextRevision=Math.max(currentRev+1,Number.isFinite(rev)?rev:0);
            const ts=Number.isFinite(updatedAt)?updatedAt:Date.now();
            const deleted=value==null;
            entryStore.put({storeId:id,kind:validKind,key:entryKey,
              value:deleted?null:String(value),deleted,updatedAt:ts,rev:nextRevision});
            metaStore.put({
              storeId:id,revision:nextRevision,
              generation:generation??existingMeta?.generation??'',
              structs:Array.isArray(existingMeta?.structs)?existingMeta.structs:[],
              lastClearRevision:clearRevision(existingMeta),
              lastNoteReplacementRevision:existingMeta?.lastNoteReplacementRevision??0,
              cleared:false,updatedAt:ts,
              migratedFromLocalStorage:Boolean(existingMeta?.migratedFromLocalStorage),
            });
          }catch(error){fail(error);}
        };
        // REG-MEMO-CAS-RECEIPT: both reads are issued together; enqueue
        // the writes during the LAST successful request's active callback.
        // Do not let a Promise.all continuation outlive a short transaction.
        const completion=done.then(()=>null,error=>error);
        try{
          const metaReq=metaStore.get(id);
          metaReq.onsuccess=()=>{existingMeta=metaReq.result;metaReady=true;writeWhenReady();};
          metaReq.onerror=()=>fail(metaReq.error||new Error('IndexedDB meta get failed'));
          if(checkRow){
            const rowReq=entryStore.get([id,validKind,entryKey]);
            rowReq.onsuccess=()=>{row=rowReq.result;rowReady=true;writeWhenReady();};
            rowReq.onerror=()=>fail(rowReq.error||new Error('IndexedDB comment get failed'));
          }
        }catch(error){fail(error);}
        const failure=await completion;
        if(cause||failure)throw cause||failure;
        if (pendingSeed) return { revision:0, pendingSeed:true };
        return { revision:nextRevision, ...(validKind==='comments'?{commentFenceRevision:fenceRevision}:{}),
          ...(conflict?{commentConflict:true}:{}) };
      } catch (err) {
        throw normalizeNotesIdbError(err, 'Failed to write delta to IndexedDB');
      }
    }, {reserve:reserveEditFence&&validKind==='comments'});
  }

  /**
   * Persist a full store snapshot in chunks to avoid memory spikes and long
   * main-thread stalls.
   *
   * - `replace === true`: explicit full replacement (e.g. `.hexproj` import or
   *   migration); removes stale records not in the new snapshot and writes new
   *   records in `chunkSize` batches.
   * - `replace === false`: OCC merge against existing IDB records so concurrent
   *   edits from another tab are never silently overwritten.
   *
   * @param {string} storeId
   * @param {{
   *   v?: number, generation?: string, revision?: number, rev?: number, updatedAt?: number,
   *   baseRevision?: number, snapshotRevision?: number, baseStructs?: object[], structs?: object[],
   *   commentViewRevision?:number, commentRevisions?:Map<string,number>,
   *   entries?: object, names?: object, comments?: object, vars?: object, types?: object,
   *   tombstones?: object, localDirty?: object, cleared?: boolean, migratedFromLocalStorage?: boolean
   * }} snapshot
   * @param {{ chunkSize?: number, replace?: boolean, guard?: () => boolean, expectedRevision?: number }} [options]
   * @returns {Promise<{ revision: number }>}
   */
  replaceStore(storeId, snapshot = {}, { chunkSize = DEFAULT_CHUNK_SIZE, replace = false, guard, expectedRevision } = {}) {
    const id = normalizeStoreId(storeId);
    const batchSize = normalizeChunkSize(chunkSize);

    return this._enqueueWrite(async () => {
      const db = await this.open();
      try {
        const ts = Number.isFinite(snapshot?.updatedAt) ? snapshot.updatedAt : Date.now();
        const snapshotEntries = snapshot?.entries && typeof snapshot.entries === 'object'
          ? snapshot.entries
          : snapshot;

        // Collect incoming live entries into a composite map.
        const incomingLive = new Map();
        for (const kind of VALID_KINDS) {
          for (const [k, v] of toEntriesList(snapshotEntries?.[kind])) {
            if (v == null) continue;
            incomingLive.set(makeCompositeKey(kind, k), {
              kind,
              key: String(k),
              value: String(v),
            });
          }
        }
        const incomingTombstones = toRecordMap(snapshot?.tombstones);
        const localDirty = toRecordMap(snapshot?.localDirty);

        if (replace) {
          // Every batch and final publication recheck this revision.
          const readTx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readonly');
          const readDone = txDone(readTx);
          // REG-NOTES-REPLACE-READ-ERROR: observe the receipt before issuing requests.
          void Promise.allSettled([readDone]);
          const metaReq = readTx.objectStore(NOTES_STORE_META).get(id);
          const rowsReq = readTx.objectStore(NOTES_STORE_ENTRIES).index(NOTES_INDEX_BY_STORE).getAll(id);
          const [existingMeta, existingRows] = await Promise.all([
            requestToPromise(metaReq), requestToPromise(rowsReq), readDone,
          ]);

          const currentRev = Number.isFinite(existingMeta?.revision) ? existingMeta.revision : 0;
          const requestedRev = Number.isFinite(snapshot?.revision)
            ? snapshot.revision
            : (Number.isFinite(snapshot?.rev) ? snapshot.rev : 0);
          const nextRevision = Math.max(currentRev + 1, requestedRev);

          const toWrite = [];
          const keepCompositeKeys = new Set();

          for (const [compKey, item] of incomingLive.entries()) {
            keepCompositeKeys.add(compKey);
            toWrite.push({
              storeId: id,
              kind: item.kind,
              key: item.key,
              value: item.value,
              deleted: false,
              updatedAt: ts,
              rev: nextRevision,
            });
          }
          for (const [compKey, tomb] of incomingTombstones.entries()) {
            if (keepCompositeKeys.has(compKey)) continue;
            const parsed = parseCompositeKey(compKey);
            if (!parsed) continue;
            keepCompositeKeys.add(compKey);
            toWrite.push({
              storeId: id,
              kind: parsed.kind,
              key: parsed.key,
              value: null,
              deleted: true,
              updatedAt: Number.isFinite(tomb?.updatedAt) ? tomb.updatedAt : ts,
              rev: Number.isFinite(tomb?.rev) ? Math.max(tomb.rev, nextRevision) : nextRevision,
            });
          }

          const staleKeys = [];
          for (const row of Array.isArray(existingRows) ? existingRows : []) {
            if (!row || typeof row.kind !== 'string' || typeof row.key !== 'string') continue;
            if (!keepCompositeKeys.has(makeCompositeKey(row.kind, row.key))) {
              staleKeys.push([id, row.kind, row.key]);
            }
          }

          const nextMeta = {
            storeId: id,
            revision: nextRevision,
            generation: snapshot?.generation ?? existingMeta?.generation ?? '',
            structs: Array.isArray(snapshot?.structs)
              ? snapshot.structs
              : (Array.isArray(existingMeta?.structs) ? existingMeta.structs : []),
            lastClearRevision: snapshot?.cleared ? nextRevision : clearRevision(existingMeta),
            lastNoteReplacementRevision: nextRevision,
            cleared: Boolean(snapshot?.cleared),
            updatedAt: ts,
            migratedFromLocalStorage: snapshot?.migratedFromLocalStorage != null
              ? Boolean(snapshot.migratedFromLocalStorage)
              : Boolean(existingMeta?.migratedFromLocalStorage),
          };

          // #10217 (notes-idb.test.mjs): writing an existing key in one
          // chunk and failing in the next leaves half an import. Guarded
          // replacements commit data, removals and metadata together.
          if (guard) {
            const tx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readwrite');
            const done = txDone(tx);
            try {
              const meta = tx.objectStore(NOTES_STORE_META);
              const latest = await requestToPromise(meta.get(id));
              if (!guard() || currentRev !== expectedRevision || (latest?.revision ?? 0) !== currentRev) {
                throw new Error('delta-preview-changed');
              }
              const entries = tx.objectStore(NOTES_STORE_ENTRIES);
              for (const rec of toWrite) entries.put(rec);
              for (const key of staleKeys) entries.delete(key);
              meta.put(nextMeta);
            } catch (error) {
              try { tx.abort?.(); } catch { recordFallback('notes-idb:replace-abort-failed'); }
              // Wait for rollback without masking the original write or guard error.
              await Promise.allSettled([done]);
              throw error;
            }
            await done;
            return { revision: nextRevision, commentFenceRevision:nextRevision, commentKeys:toWrite.filter(row=>row.kind==='comments').map(row=>row.key) };
          }

          const expectedClear = clearRevision(existingMeta);
          if (Number.isFinite(snapshot?.baseRevision) && expectedClear > 0 && expectedClear > snapshot.baseRevision) {
            throw new Error('notes-snapshot-cleared');
          }
          await publishBulkSnapshot(db, id, existingMeta, nextMeta, toWrite, staleKeys, batchSize);
          return { revision: nextRevision, commentFenceRevision:nextRevision, commentKeys:toWrite.filter(row=>row.kind==='comments').map(row=>row.key) };
        }

        // OCC merge path (`replace === false`):
        // Read existing records & meta, merge without clobbering untouched entries
        // written by concurrent tabs, then write merged records.
        const buildMergedRecords = (existingMeta, existingRows) => {
          const currentRev = Number.isFinite(existingMeta?.revision) ? existingMeta.revision : 0;
          const requestedRev = Number.isFinite(snapshot?.revision)
            ? snapshot.revision
            : (Number.isFinite(snapshot?.rev) ? snapshot.rev : 0);
          const baseRev = Number.isFinite(snapshot?.baseRevision)
            ? snapshot.baseRevision
            : (Number.isFinite(snapshot?.revision) ? snapshot.revision : currentRev);
          const nextRevision = Math.max(currentRev + 1, requestedRev);
          const priorClear = clearRevision(existingMeta);
          // REG-NOTES-CLEAR-BASE (#10282, tests/notes-idb.test.mjs): the
          // row OCC receipt may be newer than the last full snapshot.
          const snapshotRev = Number.isFinite(snapshot?.snapshotRevision) ? snapshot.snapshotRevision : baseRev;
          const remotelyCleared = priorClear > 0 && priorClear > snapshotRev;

          const existingByComp = new Map();
          for (const row of Array.isArray(existingRows) ? existingRows : []) {
            if (!row || !VALID_KINDS.has(row.kind) || typeof row.key !== 'string') continue;
            existingByComp.set(makeCompositeKey(row.kind, row.key), row);
          }

          const commentViewRevision = Number.isSafeInteger(snapshot?.commentViewRevision) ? snapshot.commentViewRevision : Math.min(baseRev,snapshotRev);
          const commentRevisions = snapshot?.commentRevisions instanceof Map ? snapshot.commentRevisions : null;
          const recordsToPut = [];
          const handled = new Set();

          // 1. Apply explicit localDirty mutations first (caller-wins for keys edited in this tab).
          for (const [compKey, dirty] of localDirty.entries()) {
            const parsed = parseCompositeKey(compKey);
            if (!parsed || !dirty) continue;
            handled.add(compKey);
            const isDeleted = Boolean(dirty.deleted) || dirty.value == null;
            recordsToPut.push({
              storeId: id,
              kind: parsed.kind,
              key: parsed.key,
              value: isDeleted ? null : String(dirty.value),
              deleted: isDeleted,
              updatedAt: Number.isFinite(dirty.updatedAt) ? dirty.updatedAt : ts,
              rev: nextRevision,
            });
          }

          if (!remotelyCleared) {
            // 2. Apply incoming tombstones not already handled via localDirty.
            for (const [compKey, tomb] of incomingTombstones.entries()) {
              if (handled.has(compKey)) continue;
              const parsed = parseCompositeKey(compKey);
              if (!parsed) continue;
              const existing = existingByComp.get(compKey);
              const existingRev = Number.isFinite(existing?.rev) ? existing.rev : 0;
              const tombRev = Number.isFinite(tomb?.rev) ? tomb.rev : 0;
              const tombTs = Number.isFinite(tomb?.updatedAt) ? tomb.updatedAt : ts;
              if (parsed.kind==='comments') {
                const visibleBase=Math.max(commentViewRevision,commentRevisions?.get(parsed.key)??0);
                if ((existing&&existingRev>visibleBase)||(commentFence(existingMeta)>0&&commentFence(existingMeta)>visibleBase)) {
                  handled.add(compKey);continue;
                }
              }
              // Keep newer remote live entry if remote rev > baseRev and remote is strictly newer.
              if (existing && !existing.deleted && existingRev > baseRev && existingRev > tombRev && (existing.updatedAt ?? 0) > tombTs) {
                handled.add(compKey);
                continue;
              }
              handled.add(compKey);
              recordsToPut.push({
                storeId: id,
                kind: parsed.kind,
                key: parsed.key,
                value: null,
                deleted: true,
                updatedAt: tombTs,
                rev: nextRevision,
              });
            }

            // 3. Apply incoming live entries, respecting newer concurrent remote entries/tombstones.
            for (const [compKey, item] of incomingLive.entries()) {
              if (handled.has(compKey)) continue;
              const existing = existingByComp.get(compKey);
              // REG-NOTES-PASSIVE-ROW (tests/notes-idb.test.mjs): a point
              // receipt on another key does not refresh this row's snapshot.
              // A replacement can remove a key without leaving a tombstone.
              const visibleBase = item.kind === 'comments'
                ? Math.max(commentViewRevision, commentRevisions?.get(item.key) ?? 0)
                : Math.min(baseRev, snapshotRev);
              if (commentFence(existingMeta) > 0 && commentFence(existingMeta) > visibleBase) continue;
              if (existing) {
                const existingRev = Number.isFinite(existing.rev) ? existing.rev : 0;
                if (existingRev > visibleBase) {
                  handled.add(compKey);
                  continue;
                }
                // Unchanged value already persisted: skip redundant write.
                if (!existing.deleted && existing.value === item.value) {
                  handled.add(compKey);
                  continue;
                }
              }
              handled.add(compKey);
              recordsToPut.push({
                storeId: id,
                kind: item.kind,
                key: item.key,
                value: item.value,
                deleted: false,
                updatedAt: ts,
                rev: nextRevision,
              });
            }
          }

          // Note: Any existing records in IDB not in incomingLive / incomingTombstones / localDirty
          // are untouched entries from another tab and are deliberately preserved!

          const remoteStructs = Array.isArray(existingMeta?.structs) ? existingMeta.structs : [];
          // REG-NOTES-STRUCT-SYNC: a failed first migration has no stored
          // base. Only an existing metadata row can represent a deletion.
          const baseStructs = existingMeta ? snapshot?.baseStructs : undefined;
          const structs = mergeConcurrentStructs(baseStructs, snapshot?.structs, remoteStructs, remotelyCleared);
          for (const [compKey, dirty] of localDirty.entries()) {
            // REG-NOTES-OWN-SEED-SUCCESSOR (tests/notes-idb.test.mjs):
            // a local name released from initial seed recovery must not
            // overwrite a peer's row if the complete read went stale.
            // Ordinary explicitly edited names keep their caller-wins policy.
            const basis = compKey.startsWith('comments:') ? dirty?.commentBasis
              : compKey.startsWith('names:') ? dirty?.ownSeedWitness : null;
            if (!basis) continue;
            if (!sameCommentWitness(existingMeta, existingByComp.get(compKey), basis))
              return { nextRevision:currentRev, recordsToPut:[], nextMeta:existingMeta, commentConflict:true };
          }
          const hasLiveWrite = structs.length > 0 || recordsToPut.some((rec) => !rec.deleted);
          const nextCleared = snapshot?.cleared === true
            ? true
            : (remotelyCleared && existingMeta?.cleared === true && !hasLiveWrite);

          const nextMeta = {
            storeId: id,
            revision: nextRevision,
            generation: snapshot?.generation ?? existingMeta?.generation ?? '',
            structs,
            lastClearRevision: snapshot?.cleared === true ? nextRevision : priorClear,
            lastNoteReplacementRevision: existingMeta?.lastNoteReplacementRevision ?? 0,
            cleared: nextCleared,
            updatedAt: ts,
            migratedFromLocalStorage: snapshot?.migratedFromLocalStorage != null
              ? Boolean(snapshot.migratedFromLocalStorage)
              : Boolean(existingMeta?.migratedFromLocalStorage),
          };

          return { nextRevision, recordsToPut, nextMeta, commentConflict:false };
        };

        // Fast path: when total incoming items fit inside a single chunk, perform
        // read + OCC merge + write atomically inside ONE readwrite transaction.
        const estimatedWork = incomingLive.size + incomingTombstones.size + localDirty.size;
        if (estimatedWork <= batchSize) {
          const tx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readwrite');
          const done = txDone(tx);
          // REG-NOTES-REPLACE-READ-ERROR (tests/notes-idb.test.mjs): observe
          // failure now, but schedule writes before awaiting the transaction.
          const settled = Promise.allSettled([done]);
          let result;
          try {
            const metaStore = tx.objectStore(NOTES_STORE_META);
            const entryStore = tx.objectStore(NOTES_STORE_ENTRIES);
            // NOTES-ATOMIC-REPLACE: a Promise.all continuation after both
            // reads can run after auto-commit, losing the metadata failure.
            // Keep the next request on the immediate continuation.
            const existingMeta = await requestToPromise(metaStore.get(id));
            const existingRows = await requestToPromise(entryStore.index(NOTES_INDEX_BY_STORE).getAll(id));
            const { nextRevision, recordsToPut, nextMeta, commentConflict } = buildMergedRecords(existingMeta, existingRows);
            if (commentConflict) result = { revision:nextRevision, commentConflict:true };
            else {
              for (const rec of recordsToPut) entryStore.put(rec);
              metaStore.put(nextMeta);
              result = { revision:nextRevision, commentFenceRevision:commentFence(nextMeta), commentKeys:recordsToPut.filter(row=>row.kind==='comments').map(row=>row.key) };
            }
          } catch (error) {
            try { tx.abort?.(); } catch { recordFallback('notes-idb:merge-abort-failed'); }
            await settled;
            throw error;
          }
          await done;
          return result;
        }

        // Chunked path for large snapshots (> batchSize).
        const readTx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readonly');
        const readDone = txDone(readTx);
        // REG-NOTES-REPLACE-READ-ERROR: observe the receipt before issuing requests.
        void Promise.allSettled([readDone]);
        const metaReq = readTx.objectStore(NOTES_STORE_META).get(id);
        const rowsReq = readTx.objectStore(NOTES_STORE_ENTRIES).index(NOTES_INDEX_BY_STORE).getAll(id);
        const [existingMeta, existingRows] = await Promise.all([
          requestToPromise(metaReq), requestToPromise(rowsReq), readDone,
        ]);

        const { nextRevision, recordsToPut, nextMeta, commentConflict } = buildMergedRecords(existingMeta, existingRows);
        if (commentConflict) return { revision:nextRevision, commentConflict:true };
        await publishBulkSnapshot(db, id, existingMeta, nextMeta, recordsToPut, [], batchSize);
        return { revision: nextRevision, commentFenceRevision:commentFence(nextMeta), commentKeys:recordsToPut.filter(row=>row.kind==='comments').map(row=>row.key) };
      } catch (err) {
        throw normalizeNotesIdbError(err, 'Failed to replace store in IndexedDB');
      }
    });
  }

  /**
   * Remove all entry records for `storeId` and mark `meta.cleared = true`.
   *
   * @param {string} storeId
   * @param {{ generation?: string, rev?: number, updatedAt?: number, chunkSize?: number }} [options]
   * @returns {Promise<{ revision: number }>}
   */
  clearStore(storeId, { generation, rev, updatedAt, chunkSize = DEFAULT_CHUNK_SIZE } = {}) {
    const id = normalizeStoreId(storeId);
    const batchSize = normalizeChunkSize(chunkSize);

    return this._enqueueWrite(async () => {
      const db = await this.open();
      try {
        // REG-NOTES-CLEAR-ATOMIC (notes-idb.test.mjs): if the metadata put
        // fails, the old note rows and revision must survive together. Keep
        // all batches in one transaction; enumerate keys, not note bodies.
        const tx = db.transaction([NOTES_STORE_META, NOTES_STORE_ENTRIES], 'readwrite');
        const done = txDone(tx);
        let nextRevision, cause;
        const schedule = fn => {
          try { fn(); } catch (err) {
            cause = err;
            tx.abort();
          }
        };
        schedule(() => {
          const entries = tx.objectStore(NOTES_STORE_ENTRIES);
          const meta = tx.objectStore(NOTES_STORE_META);
          const get = meta.get(id);
          get.onsuccess = () => schedule(() => {
            const old = get.result;
            nextRevision = Math.max((Number.isFinite(old?.revision) ? old.revision : 0) + 1,
              Number.isFinite(rev) ? rev : 0);
            const keys = entries.index(NOTES_INDEX_BY_STORE).getAllKeys(id);
            keys.onsuccess = () => {
              let pos = 0;
              const batch = () => schedule(() => {
                const end = Math.min(pos + batchSize, keys.result.length);
                let last;
                while (pos < end) last = entries.delete(keys.result[pos++]);
                if (pos < keys.result.length) {
                  last.onsuccess = batch;
                } else {
                  meta.put({ storeId:id, revision:nextRevision, generation:generation ?? old?.generation ?? '',
                    structs:[], cleared:true, lastClearRevision:nextRevision, lastNoteReplacementRevision:nextRevision, updatedAt:Number.isFinite(updatedAt) ? updatedAt : Date.now(),
                    migratedFromLocalStorage:Boolean(old?.migratedFromLocalStorage) });
                }
              });
              batch();
            };
          });
        });
        try { await done; } catch (err) { throw cause || err; }
        return { revision: nextRevision };
      } catch (err) {
        throw normalizeNotesIdbError(err, 'Failed to clear store in IndexedDB');
      }
    });
  }

  /**
   * Persist a serialized compact `.hexproj` JSON string in the `projects` store.
   *
   * @param {string} projectKey
   * @param {string} compactJson
   * @param {{ revision?: number }} [options]
   * @returns {Promise<void>}
   */
  saveProject(projectKey, compactJson, { revision } = {}) {
    if (typeof projectKey !== 'string' || !projectKey) {
      return Promise.reject(normalizeNotesIdbError(new TypeError('projectKey must be a non-empty string'), 'Invalid projectKey'));
    }
    const payload = typeof compactJson === 'string' ? compactJson : String(compactJson ?? '');

    return this._enqueueWrite(async () => {
      const db = await this.open();
      try {
        const tx = db.transaction([NOTES_STORE_PROJECTS], 'readwrite');
        const done = txDone(tx);
        const store = tx.objectStore(NOTES_STORE_PROJECTS);
        const write = new Promise((resolve, reject) => {
          const getReq = store.get(projectKey);
          getReq.onerror = () => reject(getReq.error || new Error('IndexedDB project get failed'));
          getReq.onsuccess = () => {
            try {
              const existing = getReq.result;
              const currentRev = Number.isFinite(existing?.revision) ? existing.revision : 0;
              const nextRev = Number.isFinite(revision) ? Math.max(currentRev + 1, revision) : currentRev + 1;
              store.put({
                projectKey,
                payload,
                revision: nextRev,
                updatedAt: Date.now(),
              });
              resolve(undefined);
            } catch (putErr) {
              try { tx.abort(); } catch { recordFallback('notes-idb:catch_L812'); }
              reject(putErr);
            }
          };
        });
        // REG-PROJECT-IDB-ERROR (tests/notes-idb.test.mjs): a failed
        // request also aborts the transaction. Observe both promises.
        await Promise.all([write, done]);
      } catch (err) {
        throw normalizeNotesIdbError(err, 'Failed to save project to IndexedDB');
      }
    });
  }

  /**
   * Load a saved `.hexproj` JSON record from the `projects` store.
   *
   * @param {string} projectKey
   * @returns {Promise<{ payload: string, revision: number, updatedAt: number } | null>}
   */
  async loadProject(projectKey) {
    if (typeof projectKey !== 'string' || !projectKey) return null;
    const db = await this.open();
    try {
      const tx = db.transaction([NOTES_STORE_PROJECTS], 'readonly');
      const done = txDone(tx);
      const [row] = await Promise.all([
        requestToPromise(tx.objectStore(NOTES_STORE_PROJECTS).get(projectKey)),
        done,
      ]);
      if (!row || typeof row.payload !== 'string') return null;
      return {
        payload: row.payload,
        revision: Number.isFinite(row.revision) ? row.revision : 0,
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
      };
    } catch (err) {
      throw normalizeNotesIdbError(err, 'Failed to load project from IndexedDB');
    }
  }

  /**
   * Wait for all currently queued write operations to finish.
   *
   * @returns {Promise<void>}
   */
  async flush() {
    await this._writeQueue;
  }

  /**
   * Flush pending writes and close the database connection.
   *
   * @returns {Promise<void>}
   */
  async close() {
    if (this._closed && !this._db && !this._openPromise && !this._writePending) return;
    // REG-PROJECT-CLOSE-PENDING (tests/notes-idb.test.mjs): a save can be
    // awaiting its first open; only cancel a lone open. Queue the close
    // behind admitted writes and ahead of any subsequent writers.
    if (!this._writePending) this._closed = true;
    return this._enqueueWrite(async () => {
      this._closed = true;
      if (this._openPromise) {
        try { await this._openPromise; } catch { recordFallback('notes-idb:catch_L868'); }
      }
      if (this._db) {
        try { this._db.close(); } catch { recordFallback('notes-idb:catch_L871'); }
        this._db = null;
      }
      this._openPromise = null;
    });
  }
}
