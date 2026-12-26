/**
 * HEX-DB Tier B IndexedDB Fallback Sharded Backend
 *
 * Used when OPFS FileSystemSyncAccessHandle is unavailable (e.g. Safari main
 * thread or restricted worker contexts). Implements the unified HEX-DB storage
 * adapter interface: open, get, put, del, batch, checkpoint, stats, close.
 *
 * Hardening:
 * - Single-writer Promise serialization queue (`_enqueueWrite`) preventing
 *   concurrent write interleaving or lost updates.
 * - Pre-check `_shardMaxBytes` (4 MiB) before WAL append / mutation.
 * - Transactional `checkpoint()`: commits `this._wal.compact()`, `_checkpointCount`,
 *   and `_dirtyKeys.clear()` ONLY AFTER `await txDone(tx)` succeeds.
 * - `QuotaExceededError` LRU eviction protects the current write's key(s) and
 *   rolls back both in-memory state and WAL if recovery fails.
 */

import { HexDbWal, WAL_DEFAULT_MAX_BYTES, WAL_FRAME_OVERHEAD, WAL_OP_PUT, WAL_OP_DEL } from './hexdb-wal.js';
import {
  HEXDB_SHARD_HEADER_SIZE,
  HEXDB_DEFAULT_SHARD_MAX_BYTES,
  normalizeValueBytes,
} from './hexdb-memory.js';

export const IDB_DEFAULT_DB_NAME = 'hex-db-v1';
// v2 readers cannot read segmented WAL records. An explicit version bump
// makes them fail closed rather than silently reopening an incomplete log.
export const IDB_DB_VERSION = 3;
export const IDB_STORE_SHARDS = 'shards';
export const IDB_STORE_WAL = 'wal';
export const IDB_STORE_META = 'meta';

export const IDB_PROTECTED_SHARDS = Object.freeze([
  'session_state',
  'delta_wal',
  'wal',
  'user_data',
  'user_notes',
  'notes',
  'bookmarks',
  'annotations',
]);

const TEXT_ENCODER = new TextEncoder();
const WAL_SEGMENT_FORMAT = 'hexdb-idb-wal-segments-v1';


export function isIdbAvailable(env = globalThis) {
  try {
    if (env?.location?.origin === 'null') return false;
    return Boolean(env?.indexedDB && typeof env.indexedDB.open === 'function');
  } catch {
    return false;
  }
}

function idbRequestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('HEXDB_IDB_REQUEST_FAILED'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('HEXDB_IDB_TX_FAILED'));
    tx.onabort = () => reject(tx.error || new Error('HEXDB_IDB_TX_ABORTED'));
  });
}

function isQuotaError(err) {
  if (!err) return false;
  return err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014 || err.code === 'HEXDB_QUOTA_EXCEEDED';
}

function makeQuotaExceededError(err, reason) {
  /** @type {Error & { code?: string }} */
  const quotaErr = new Error(
    `QuotaExceededError (HEXDB_QUOTA_EXCEEDED): ${reason} (${err?.message || 'quota full'})`,
    { cause: err },
  );
  quotaErr.name = 'QuotaExceededError';
  return Object.assign(quotaErr, { code: 'HEXDB_QUOTA_EXCEEDED' });
}

const EMPTY_SHARD_BYTES = HEXDB_SHARD_HEADER_SIZE + 4;

export class HexDbIdbBackend {
  constructor(options = {}) {
    this.tier = 'idb';
    this._idbFactory = options.indexedDB ?? null;
    this._dbName = options.dbName ?? IDB_DEFAULT_DB_NAME;
    this._binaryKey = options.binaryKey == null ? 'default' : String(options.binaryKey);
    this._shardMaxBytes = options.shardMaxBytes ?? HEXDB_DEFAULT_SHARD_MAX_BYTES;
    this._walMaxBytes = options.walMaxBytes ?? WAL_DEFAULT_MAX_BYTES;
    this._quotaRetryLimit = Number.isSafeInteger(options.quotaRetryLimit) && options.quotaRetryLimit >= 0
      ? options.quotaRetryLimit
      : 1;
    this._protectedShards = new Set(IDB_PROTECTED_SHARDS);
    if (options.protectedShards) {
      for (const s of options.protectedShards) {
        if (s != null && String(s)) this._protectedShards.add(String(s));
      }
    }
    this._db = null;
    this._open = false;
    this._shards = new Map();
    this._shardSerializedBytes = new Map();
    this._lru = new Map();
    this._dirtyKeys = new Map();
    this._legacyRecordIds = new Map();
    this._totalBytes = 0;
    this._evictedCount = 0;
    this._degraded = false;
    this._checkpointCount = 0;
    this._lastCheckpointLsn = 0;
    this._wal = null;
    this._durableWal = null;
    this._walRevision = 0;
    this._walSegments = 0;
    this._walKeyRange = null;
    this._writeQueue = Promise.resolve();
  }

  _assertOpen() {
    if (!this._open || !this._db) {
      throw new Error('HEXDB_NOT_OPEN: IDB backend is not open');
    }
  }

  _enqueueWrite(fn) {
    const next = this._writeQueue.then(fn, fn);
    this._writeQueue = next.then(() => {}, () => {});
    return next;
  }

  _recordKey(shard, key) {
    const b = String(this._binaryKey);
    const s = String(shard);
    const k = String(key);
    return `v2:${b.length}:${b}:${s.length}:${s}:${k}`;
  }

  _compositeKey(shard, key) {
    const s = String(shard);
    return `${s.length}:${s}\u0000${key}`;
  }

  _touchLru(shard, key, bytes) {
    const ck = this._compositeKey(shard, key);
    if (this._lru.has(ck)) this._lru.delete(ck);
    this._lru.set(ck, { shard, key, bytes });
  }

  _removeLru(shard, key) {
    this._lru.delete(this._compositeKey(shard, key));
  }

  _snapshotMemoryState() {
    const shardsCopy = new Map();
    for (const [s, m] of this._shards) {
      shardsCopy.set(s, new Map(m));
    }
    return {
      shards: shardsCopy,
      shardSerializedBytes: new Map(this._shardSerializedBytes),
      lru: new Map(this._lru),
      dirtyKeys: new Map(this._dirtyKeys),
      legacyRecordIds: new Map(this._legacyRecordIds),
      totalBytes: this._totalBytes,
      evictedCount: this._evictedCount,
      degraded: this._degraded,
      wal: this._wal.snapshotState(),
      evictedEntries: [],
    };
  }

  _restoreMemoryState(snap) {
    this._shards = snap.shards;
    this._shardSerializedBytes = snap.shardSerializedBytes;
    this._lru = snap.lru;
    this._dirtyKeys = snap.dirtyKeys;
    this._legacyRecordIds = snap.legacyRecordIds;
    this._totalBytes = snap.totalBytes;
    this._evictedCount = snap.evictedCount;
    this._degraded = snap.degraded;
    this._wal.restoreState(snap.wal);
    if (Array.isArray(snap.evictedEntries) && snap.evictedEntries.length > 0) {
      for (const item of snap.evictedEntries) {
        this._wal.appendDel(item.shard, item.key);
      }
    }
  }

  _adjustShardSerializedBytes(shard, delta, sizes = this._shardSerializedBytes) {
    const bytes = (sizes.get(shard) ?? EMPTY_SHARD_BYTES) + delta;
    if (bytes === EMPTY_SHARD_BYTES) sizes.delete(shard);
    else sizes.set(shard, bytes);
  }

  _storeMemoryValue(shard, key, bytes, keyByteLen) {
    let map = this._shards.get(shard);
    if (!map) {
      map = new Map();
      this._shards.set(shard, map);
    }
    const previous = map.get(key)?.byteLength;
    const valueDelta = bytes.byteLength - (previous ?? 0);
    map.set(key, bytes);
    this._totalBytes += valueDelta;
    this._adjustShardSerializedBytes(shard, valueDelta + (previous === undefined ? 8 + keyByteLen : 0));
  }

  _deleteMemoryValue(shard, key, keyByteLen) {
    const map = this._shards.get(shard);
    const previous = map?.get(key)?.byteLength;
    if (previous === undefined) return false;
    this._totalBytes -= previous;
    this._adjustShardSerializedBytes(shard, -(8 + keyByteLen + previous));
    map.delete(key);
    if (map.size === 0) this._shards.delete(shard);
    return true;
  }

  _assertShardSize(shard, projectedSize) {
    if (projectedSize > this._shardMaxBytes) {
      const err = new Error(`HEXDB_SHARD_OVERFLOW: shard '${shard}' would exceed ${this._shardMaxBytes} bytes (${projectedSize})`);
      throw Object.assign(err, { code: 'HEXDB_SHARD_OVERFLOW' });
    }
  }

  _assertShardFitsPut(shard, key, valueBytes, keyByteLen) {
    const baseSize = this._shardSerializedBytes.get(shard) ?? EMPTY_SHARD_BYTES;
    const previous = this._shards.get(shard)?.get(key)?.byteLength;
    this._assertShardSize(shard, baseSize + valueBytes.byteLength - (previous ?? 0)
      + (previous === undefined ? 8 + keyByteLen : 0));
  }

  _assertBatchFitsShards(normalizedOps) {
    const simulated = new Map();
    for (const item of normalizedOps) {
      let state = simulated.get(item.shard);
      if (!state) {
        state = { bytes: this._shardSerializedBytes.get(item.shard) ?? EMPTY_SHARD_BYTES, updated: new Map() };
        simulated.set(item.shard, state);
      }
      const previous = state.updated.has(item.key)
        ? state.updated.get(item.key) : this._shards.get(item.shard)?.get(item.key)?.byteLength;
      const next = item.bytes?.byteLength;
      if (previous !== undefined) state.bytes -= 8 + item.keyByteLen + previous;
      if (next !== undefined) state.bytes += 8 + item.keyByteLen + next;
      state.updated.set(item.key, next);
    }
    // Check final sizes only, preserving existing atomic batch admission even
    // when an intermediate put exceeds the cap and a later delete brings it back.
    for (const [shard, state] of simulated) this._assertShardSize(shard, state.bytes);
  }

  _openDatabase(factory) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const req = factory.open(this._dbName, IDB_DB_VERSION);
      req.onupgradeneeded = () => {
        if (settled) {
          req.transaction?.abort();
          return;
        }
        const db = req.result;
        let shardStore;
        if (!db.objectStoreNames.contains(IDB_STORE_SHARDS)) {
          shardStore = db.createObjectStore(IDB_STORE_SHARDS, { keyPath: 'id' });
        } else {
          shardStore = req.transaction?.objectStore?.(IDB_STORE_SHARDS);
        }
        if (typeof shardStore?.createIndex === 'function' && !shardStore.indexNames?.contains?.('binaryKey')) {
          shardStore.createIndex('binaryKey', 'binaryKey', { unique: false });
        }
        if (!db.objectStoreNames.contains(IDB_STORE_WAL)) {
          db.createObjectStore(IDB_STORE_WAL, { keyPath: 'binaryKey' });
        }
        if (!db.objectStoreNames.contains(IDB_STORE_META)) {
          db.createObjectStore(IDB_STORE_META, { keyPath: 'binaryKey' });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          if (db) { try { db.close(); } catch { /* ignore */ } }
          return;
        }
        settled = true;
        if (db) {
          db.onversionchange = () => {
            try { db.close(); } catch { /* ignore */ }
            if (this._db === db) {
              this._db = null;
              this._open = false;
            }
          };
        }
        resolve(db);
      };
      req.onblocked = () => {
        if (settled) return;
        settled = true;
        const err = new Error('HEXDB_IDB_OPEN_BLOCKED: IndexedDB upgrade blocked by another connection');
        err.code = 'HEXDB_IDB_OPEN_BLOCKED';
        reject(err);
      };
      req.onerror = () => {
        if (settled) return;
        settled = true;
        reject(req.error || new Error('HEXDB_IDB_OPEN_FAILED'));
      };
    });
  }

  _walSegmentId(index) {
    return [WAL_SEGMENT_FORMAT, this._binaryKey, index];
  }

  _walSegmentRange() {
    return this._walKeyRange.bound(this._walSegmentId(0), this._walSegmentId(Number.MAX_SAFE_INTEGER));
  }

  _readWalRecords(store) {
    const req = store.get(this._binaryKey);
    return new Promise((resolve, reject) => {
      req.onerror = () => reject(req.error || new Error('HEXDB_IDB_WAL_READ_FAILED'));
      req.onsuccess = () => {
        const header = req.result;
        if (header?.format !== WAL_SEGMENT_FORMAT) {
          resolve({ header, bytes: header?.bytes });
          return;
        }
        // Read the header and segments in the same database snapshot. Keep the
        // follow-up requests in the callback so Safari keeps the tx active.
        try {
          const { segmentCount, byteLength } = header;
          if (!this._walKeyRange || !Number.isSafeInteger(byteLength) || byteLength < WAL_FRAME_OVERHEAD
              || !Number.isInteger(segmentCount) || segmentCount < 1 || segmentCount >= 0xffffffff
              || segmentCount > Math.floor(byteLength / WAL_FRAME_OVERHEAD)) {
            throw new Error('HEXDB_IDB_WAL_SEGMENTS_INVALID');
          }
          // Ask for at most one extra record to detect an inconsistent
          // prefix without cloning unrelated spill records.
          const segments = store.getAll(this._walSegmentRange(), segmentCount + 1);
          segments.onerror = () => reject(segments.error || new Error('HEXDB_IDB_WAL_READ_FAILED'));
          segments.onsuccess = () => {
            try {
              const records = segments.result;
              if (records.length !== segmentCount) throw new Error('HEXDB_IDB_WAL_SEGMENTS_INVALID');
              let actual = 0;
              for (let i = 0; i < records.length; i++) {
                const { binaryKey, bytes } = records[i] ?? {};
                if (!Array.isArray(binaryKey) || binaryKey[2] !== i || !(bytes instanceof Uint8Array)
                    || bytes.byteLength < WAL_FRAME_OVERHEAD) {
                  throw new Error('HEXDB_IDB_WAL_SEGMENTS_INVALID');
                }
                actual += bytes.byteLength;
              }
              if (actual !== byteLength) throw new Error('HEXDB_IDB_WAL_SEGMENTS_INVALID');
              const bytes = new Uint8Array(actual);
              let cursor = 0;
              for (const record of records) {
                bytes.set(record.bytes, cursor);
                cursor += record.bytes.byteLength;
              }
              resolve({ header, bytes });
            } catch (err) { reject(err); }
          };
        } catch (err) { reject(err); }
      };
    });
  }

  async _writeIfWalCurrent(tx, write) {
    const done = txDone(tx);
    // The legacy path is kept for limited adapters without IDBKeyRange.
    if (!this._walKeyRange) {
      try { write(); }
      catch (err) { tx.abort?.(); await done.catch(() => {}); throw err; }
      await done;
      return;
    }
    let failure;
    const read = tx.objectStore(IDB_STORE_WAL).get(this._binaryKey);
    read.onsuccess = () => {
      try {
        if ((read.result?.revision ?? 0) !== this._walRevision) {
          throw Object.assign(new Error('HEXDB_IDB_WAL_STALE: reopen before writing'), { code: 'HEXDB_IDB_WAL_STALE' });
        }
        write();
      } catch (err) {
        failure = err;
        tx.abort();
      }
    };
    try { await done; }
    catch (err) { throw failure ?? err; }
  }

  async _persistWalBytes() {
    const revision = this._walRevision + 1;
    const now = Date.now();
    const segmented = !!this._walKeyRange && this._wal.byteLength > 0;
    let segmentCount = 0;
    let start = 0;
    let chunks = [];
    if (segmented) {
      const prev = this._walSegments > 0 ? this._durableWal : null;
      const delta = this._wal.chunksChangedSince(prev);
      // On reopen valid persisted segments are one in-memory prefix; derive
      // the IDB index from the last committed state, not that in-memory index.
      start = this._walSegments - ((prev?.chunkCount ?? 0) - delta.start);
      chunks = delta.chunks;
      segmentCount = start + chunks.length;
    }
    const tx = this._db.transaction([IDB_STORE_WAL], 'readwrite');
    const store = tx.objectStore(IDB_STORE_WAL);
    await this._writeIfWalCurrent(tx, () => {
      if (segmented) {
        for (let i = 0; i < chunks.length; i++) {
          store.put({ binaryKey: this._walSegmentId(start + i), bytes: chunks[i] });
        }
        for (let i = segmentCount; i < this._walSegments; i++) store.delete(this._walSegmentId(i));
        store.put({
          binaryKey: this._binaryKey, format: WAL_SEGMENT_FORMAT, segmentCount,
          byteLength: this._wal.byteLength, lastLsn: this._wal.lastLsn, revision, updatedAt: now,
        });
      } else {
        if (this._walSegments > 0) store.delete(this._walSegmentRange());
        store.put({
          binaryKey: this._binaryKey, bytes: this._wal.exportBytes(),
          lastLsn: this._wal.lastLsn, revision, updatedAt: now,
        });
      }
    });
    this._walRevision = revision;
    this._walSegments = segmentCount;
    this._durableWal = this._wal.snapshotState();
  }

  _isProtectedEntry(ck, entry, protectedCompositeKeys = null) {
    if (protectedCompositeKeys && protectedCompositeKeys.has(ck)) return true;
    if (entry && this._protectedShards && this._protectedShards.has(entry.shard)) return true;
    return false;
  }

  _countEvictableEntries(protectedCompositeKeys = null) {
    let count = 0;
    for (const [ck, entry] of this._lru) {
      if (!this._isProtectedEntry(ck, entry, protectedCompositeKeys)) count += 1;
    }
    return count;
  }

  async _evictOldestEntries(count = 16, protectedCompositeKeys = null, rollbackSnap = null) {
    let evicted = 0;
    const toDelete = [];
    const evictedEntries = [];
    for (const [ck, entry] of this._lru) {
      if (evictedEntries.length >= count) break;
      if (this._isProtectedEntry(ck, entry, protectedCompositeKeys)) continue;
      const keyByteLen = TEXT_ENCODER.encode(entry.key).byteLength;
      const wasDirty = this._dirtyKeys.has(ck);
      const canonicalId = this._recordKey(entry.shard, entry.key);
      toDelete.push(canonicalId);
      const legacyId = this._legacyRecordIds.get(ck);
      if (legacyId != null && legacyId !== canonicalId) {
        toDelete.push(legacyId);
      }
      evictedEntries.push({ ck, shard: entry.shard, key: entry.key, keyByteLen, wasDirty });
    }
    // #10194 ERR-R2-001 (tests/audit-track-01-data-loss.test.mjs):
    // appendDel can reject a dirty victim. Stage every tombstone before
    // deleting any durable shard, then publish the eviction in memory.
    const walBefore = this._wal?.snapshotState();
    try {
      for (const item of evictedEntries) {
        if (item.wasDirty && this._wal) this._wal.appendDel(item.shard, item.key);
      }
      if (toDelete.length > 0 && this._db) {
        const tx = this._db.transaction(
          this._walKeyRange ? [IDB_STORE_SHARDS, IDB_STORE_WAL] : [IDB_STORE_SHARDS], 'readwrite',
        );
        const store = tx.objectStore(IDB_STORE_SHARDS);
        await this._writeIfWalCurrent(tx, () => {
          for (const id of toDelete) store.delete(id);
        });
      }
    } catch (err) {
      this._wal?.restoreState(walBefore);
      throw err;
    }
    for (const item of evictedEntries) {
      this._deleteMemoryValue(item.shard, item.key, item.keyByteLen);
      this._lru.delete(item.ck);
      this._dirtyKeys.delete(item.ck);
      this._evictedCount += 1;
      this._degraded = true;
      evicted += 1;
      this._legacyRecordIds.delete(item.ck);
      if (rollbackSnap) {
        const snapMap = rollbackSnap.shards.get(item.shard);
        if (snapMap && snapMap.has(item.key)) {
          const prev = snapMap.get(item.key);
          rollbackSnap.totalBytes -= prev.byteLength;
          this._adjustShardSerializedBytes(item.shard, -(8 + item.keyByteLen + prev.byteLength), rollbackSnap.shardSerializedBytes);
          snapMap.delete(item.key);
          if (snapMap.size === 0) rollbackSnap.shards.delete(item.shard);
        }
        rollbackSnap.lru.delete(item.ck);
        rollbackSnap.dirtyKeys.delete(item.ck);
        rollbackSnap.legacyRecordIds.delete(item.ck);
        if (item.wasDirty && Array.isArray(rollbackSnap.evictedEntries)) {
          rollbackSnap.evictedEntries.push({ shard: item.shard, key: item.key });
        }
      }
    }
    if (rollbackSnap && evicted > 0) {
      rollbackSnap.evictedCount = this._evictedCount;
      rollbackSnap.degraded = this._degraded;
    }
    return evicted;
  }

  async _withQuotaRetry(fn, protectedCompositeKeys = null, rollbackSnap = null) {
    let retries = 0;
    while (true) {
      try {
        return await fn();
      } catch (err) {
        if (!isQuotaError(err)) throw err;
        if (retries >= this._quotaRetryLimit) {
          throw makeQuotaExceededError(err, 'persistent data and WAL preserved; quota retry budget exhausted');
        }
        const evictable = this._countEvictableEntries(protectedCompositeKeys);
        if (evictable === 0) {
          throw makeQuotaExceededError(err, 'persistent data and WAL preserved; no regenerable cache entries remain to evict');
        }
        const evictBatch = Math.max(1, Math.ceil(evictable * 0.25));
        const evicted = await this._evictOldestEntries(evictBatch, protectedCompositeKeys, rollbackSnap);
        if (evicted === 0) {
          throw makeQuotaExceededError(err, 'persistent data and WAL preserved; no regenerable cache entries could be evicted');
        }
        retries += 1;
      }
    }
  }

  async open(options = {}) {
    return this._enqueueWrite(async () => {
      if (options.indexedDB != null) this._idbFactory = options.indexedDB;
      if (options.dbName != null) this._dbName = options.dbName;
      if (options.binaryKey != null) this._binaryKey = String(options.binaryKey);
      if (options.shardMaxBytes != null) this._shardMaxBytes = options.shardMaxBytes;
      if (options.walMaxBytes != null) this._walMaxBytes = options.walMaxBytes;

      const factory = this._idbFactory ?? globalThis.indexedDB;
      if (!factory || typeof factory.open !== 'function') {
        throw new Error('HEXDB_IDB_UNAVAILABLE: indexedDB is unavailable');
      }

      if (this._db && typeof this._db.close === 'function') {
        try {
          this._db.close();
        } catch {
          // Best-effort close of previous connection before reopening
        }
      }
      this._db = null;
      this._open = false;
      this._db = await this._openDatabase(factory);
      this._shards.clear();
      this._shardSerializedBytes.clear();
      this._lru.clear();
      this._dirtyKeys.clear();
      this._legacyRecordIds.clear();
      this._totalBytes = 0;
      this._evictedCount = 0;
      this._degraded = false;

      const readTx = this._db.transaction([IDB_STORE_SHARDS, IDB_STORE_WAL, IDB_STORE_META], 'readonly');
      const shardStore = readTx.objectStore(IDB_STORE_SHARDS);
      const useBinaryKeyIndex = typeof shardStore.index === 'function' && Boolean(shardStore.indexNames?.contains?.('binaryKey'));
      this._walKeyRange = typeof globalThis.IDBKeyRange?.bound === 'function' ? globalThis.IDBKeyRange : null;
      const [allShards, { header: walRec, bytes: walBytes }, metaRec] = await Promise.all([
        idbRequestToPromise(useBinaryKeyIndex ? shardStore.index('binaryKey').getAll(this._binaryKey) : shardStore.getAll()),
        this._readWalRecords(readTx.objectStore(IDB_STORE_WAL)),
        idbRequestToPromise(readTx.objectStore(IDB_STORE_META).get(this._binaryKey)),
      ]).catch(err => {
        this._db?.close();
        this._db = null;
        throw err;
      });
      this._walRevision = walRec?.revision ?? 0;
      this._walSegments = walRec?.format === WAL_SEGMENT_FORMAT ? walRec.segmentCount : 0;

      for (let i = 0; i < allShards.length; i++) {
        const rec = allShards[i];
        if (!rec || rec.binaryKey !== this._binaryKey) continue;
        if (typeof rec.shard !== 'string' || typeof rec.key !== 'string') continue;
        let bytes;
        try {
          bytes = normalizeValueBytes(rec.value);
        } catch {
          continue;
        }
        const canonicalId = this._recordKey(rec.shard, rec.key);
        const ck = this._compositeKey(rec.shard, rec.key);
        if (rec.id !== canonicalId) {
          this._legacyRecordIds.set(ck, rec.id);
          if (this._shards.get(rec.shard)?.has(rec.key)) continue;
        }
        this._storeMemoryValue(rec.shard, rec.key, bytes, TEXT_ENCODER.encode(rec.key).byteLength);
        this._touchLru(rec.shard, rec.key, bytes.byteLength);
      }

      const rawCheckpointLsn = metaRec?.checkpointLsn;
      const checkpointLsn = Number.isSafeInteger(rawCheckpointLsn) && rawCheckpointLsn >= 0 ? rawCheckpointLsn : 0;
      this._lastCheckpointLsn = checkpointLsn;
      const rawCheckpointCount = metaRec?.checkpointCount;
      this._checkpointCount = Number.isSafeInteger(rawCheckpointCount) && rawCheckpointCount >= 0 ? rawCheckpointCount : 0;
      this._wal = new HexDbWal({ maxBytes: this._walMaxBytes, initialLsn: checkpointLsn, coalesceConsecutivePuts: true });

      let replayedMutations = 0;
      let corruptWalFrames = 0;
      if (walBytes && walBytes.byteLength > 0) {
        const replay = this._wal.replay(walBytes);
        corruptWalFrames = replay.corruptFrames;
        // Segment transactions never leave a torn log. Refuse to overwrite a
        // corrupt segmented log rather than accepting a prefix as complete.
        if (this._walSegments > 0 && (corruptWalFrames > 0 || replay.lastValidLsn !== walRec.lastLsn)) {
          this._db.close();
          this._db = null;
          throw new Error('HEXDB_IDB_WAL_SEGMENTS_INVALID');
        }
        for (let i = 0; i < replay.entries.length; i++) {
          const entry = replay.entries[i];
          if (entry.lsn <= checkpointLsn) continue;
          if (entry.op === WAL_OP_PUT) {
            this._storeMemoryValue(entry.shard, entry.key, entry.value, TEXT_ENCODER.encode(entry.key).byteLength);
            this._touchLru(entry.shard, entry.key, entry.value.byteLength);
            this._dirtyKeys.set(this._compositeKey(entry.shard, entry.key), {
              op: 'put',
              shard: entry.shard,
              key: entry.key,
              value: entry.value,
            });
            replayedMutations += 1;
          } else if (entry.op === WAL_OP_DEL) {
            this._deleteMemoryValue(entry.shard, entry.key, TEXT_ENCODER.encode(entry.key).byteLength);
            this._removeLru(entry.shard, entry.key);
            this._dirtyKeys.set(this._compositeKey(entry.shard, entry.key), {
              op: 'del',
              shard: entry.shard,
              key: entry.key,
            });
            replayedMutations += 1;
          }
        }
      }

      this._durableWal = this._wal.snapshotState();
      this._open = true;
      return {
        tier: this.tier,
        binaryKey: this._binaryKey,
        checkpointLsn,
        recoveredEntries: replayedMutations,
        corruptWalFrames,
        lastLsn: this._wal.lastLsn,
      };
    });
  }

  async get(shard, key) {
    this._assertOpen();
    const s = String(shard);
    const k = String(key);
    const map = this._shards.get(s);
    if (!map || !map.has(k)) return null;
    const val = map.get(k);
    this._touchLru(s, k, val.byteLength);
    return val.slice();
  }

  async _checkpointUnlocked(protectedCompositeKeys = null) {
    const nextCheckpointCount = this._checkpointCount + 1;
    const snap = this._snapshotMemoryState();

    let durableLsn = this._wal.lastLsn;
    let builtWal = null;
    let clearedLegacyKeys = [];
    try {
      await this._withQuotaRetry(async () => {
        durableLsn = this._wal.lastLsn;
        // Build compacted WAL buffer on each attempt so evicted entries are reflected
        const attemptWal = this._wal.buildCompactedBuffer({ writeCheckpointMarker: true });
        const txClearedLegacy = [];
        // Re-snapshot dirty keys on each attempt so entries evicted during quota retry are not re-written.
        const dirtySnapshot = [...this._dirtyKeys.values()];
        const tx = this._db.transaction([IDB_STORE_SHARDS, IDB_STORE_WAL, IDB_STORE_META], 'readwrite');
        const shardStore = tx.objectStore(IDB_STORE_SHARDS);
        await this._writeIfWalCurrent(tx, () => {
          for (let i = 0; i < dirtySnapshot.length; i++) {
            const entry = dirtySnapshot[i];
            const ck = this._compositeKey(entry.shard, entry.key);
            const id = this._recordKey(entry.shard, entry.key);
            const legacyId = this._legacyRecordIds.get(ck);
            if (entry.op === 'put') {
              shardStore.put({
                id,
                binaryKey: this._binaryKey,
                shard: entry.shard,
                key: entry.key,
                value: entry.value,
              });
            } else {
              shardStore.delete(id);
            }
            if (legacyId != null && legacyId !== id) {
              shardStore.delete(legacyId);
              txClearedLegacy.push(ck);
            }
          }
          if (this._walSegments > 0) tx.objectStore(IDB_STORE_WAL).delete(this._walSegmentRange());
          tx.objectStore(IDB_STORE_WAL).put({
            binaryKey: this._binaryKey,
            bytes: attemptWal.buffer,
            lastLsn: attemptWal.lastLsn,
            revision: this._walRevision + 1,
            updatedAt: Date.now(),
          });
          tx.objectStore(IDB_STORE_META).put({
            binaryKey: this._binaryKey,
            checkpointLsn: durableLsn,
            checkpointCount: nextCheckpointCount,
            updatedAt: Date.now(),
          });
        });
        builtWal = attemptWal;
        clearedLegacyKeys = txClearedLegacy;
      }, protectedCompositeKeys, snap);
    } catch (err) {
      this._restoreMemoryState(snap);
      throw err;
    }

    // Commit in-memory WAL compaction, checkpoint counter, and dirtyKeys ONLY AFTER txDone succeeds!
    const compactRes = this._wal.applyCompactedBuffer(builtWal);
    this._walRevision += 1;
    this._walSegments = 0;
    this._durableWal = this._wal.snapshotState();
    this._checkpointCount = nextCheckpointCount;
    this._lastCheckpointLsn = durableLsn;
    this._dirtyKeys.clear();
    for (const ck of clearedLegacyKeys) {
      this._legacyRecordIds.delete(ck);
    }

    return {
      checkpointCount: this._checkpointCount,
      checkpointLsn: durableLsn,
      walMarkerLsn: compactRes.checkpointLsn,
      compactedFromBytes: compactRes.compactedFromBytes,
      walBytes: compactRes.newBytes,
    };
  }

  async put(shard, key, value) {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      const s = String(shard);
      const k = String(key);
      const bytes = normalizeValueBytes(value);
      const keyByteLen = TEXT_ENCODER.encode(k).byteLength;

      // Pre-check 4 MiB shard boundary BEFORE WAL append
      this._assertShardFitsPut(s, k, bytes, keyByteLen);

      const snap = this._snapshotMemoryState();
      const protectedKeys = new Set([this._compositeKey(s, k)]);

      let lsn;
      try {
        ({ lsn } = this._wal.appendPut(s, k, bytes));
        this._storeMemoryValue(s, k, bytes, keyByteLen);
        this._touchLru(s, k, bytes.byteLength);
        this._dirtyKeys.set(this._compositeKey(s, k), { op: 'put', shard: s, key: k, value: bytes });

        await this._withQuotaRetry(() => this._persistWalBytes(), protectedKeys, snap);
      } catch (err) {
        this._restoreMemoryState(snap);
        if (snap.evictedEntries.length > 0) {
          try { await this._persistWalBytes(); } catch (walErr) { this._degraded = true; if (walErr && !isQuotaError(walErr)) console.warn?.('[hexdb-idb] rollback WAL persist failed:', walErr); }
        }
        throw err;
      }

      if (this._wal.needsCompaction()) {
        try {
          await this._checkpointUnlocked(protectedKeys);
        } catch (err) {
          if (!isQuotaError(err)) throw err;
          this._degraded = true;
        }
      }
      return { lsn, bytes: bytes.byteLength, degraded: this._degraded };
    });
  }

  async del(shard, key) {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      const s = String(shard);
      const k = String(key);
      const snap = this._snapshotMemoryState();

      let lsn;
      let deleted = false;
      try {
        ({ lsn } = this._wal.appendDel(s, k));
        deleted = this._deleteMemoryValue(s, k, TEXT_ENCODER.encode(k).byteLength);
        this._removeLru(s, k);
        this._dirtyKeys.set(this._compositeKey(s, k), { op: 'del', shard: s, key: k });

        await this._withQuotaRetry(() => this._persistWalBytes(), null, snap);
      } catch (err) {
        this._restoreMemoryState(snap);
        if (snap.evictedEntries.length > 0) {
          try { await this._persistWalBytes(); } catch (walErr) { this._degraded = true; if (walErr && !isQuotaError(walErr)) console.warn?.('[hexdb-idb] rollback WAL persist failed:', walErr); }
        }
        throw err;
      }

      if (this._wal.needsCompaction()) {
        try {
          await this._checkpointUnlocked();
        } catch (err) {
          if (!isQuotaError(err)) throw err;
          this._degraded = true;
        }
      }
      return { lsn, deleted };
    });
  }

  async batch(ops) {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      if (!Array.isArray(ops)) {
        throw new TypeError('HEXDB_BATCH_INVALID: ops must be an array');
      }
      const normalized = [];
      const protectedKeys = new Set();
      for (let i = 0; i < ops.length; i++) {
        const item = ops[i];
        if (!item || typeof item !== 'object') {
          throw new TypeError(`HEXDB_BATCH_UNKNOWN_OP: ${item}`);
        }
        const s = String(item.shard);
        const k = String(item.key);
        if (item.op === 'put' || item.op === WAL_OP_PUT) {
          normalized.push({ op: 'put', shard: s, key: k, keyByteLen: TEXT_ENCODER.encode(k).byteLength, bytes: normalizeValueBytes(item.value) });
          protectedKeys.add(this._compositeKey(s, k));
        } else if (item.op === 'del' || item.op === WAL_OP_DEL) {
          normalized.push({ op: 'del', shard: s, key: k, keyByteLen: TEXT_ENCODER.encode(k).byteLength, bytes: undefined });
        } else {
          throw new TypeError(`HEXDB_BATCH_UNKNOWN_OP: ${item.op}`);
        }
      }

      // Pre-check 4 MiB shard cap across all affected shards BEFORE WAL append
      this._assertBatchFitsShards(normalized);

      const snap = this._snapshotMemoryState();
      let applied = 0;
      try {
        for (let i = 0; i < normalized.length; i++) {
          const item = normalized[i];
          if (item.op === 'put') {
            this._wal.appendPut(item.shard, item.key, item.bytes);
            this._storeMemoryValue(item.shard, item.key, item.bytes, item.keyByteLen);
            this._touchLru(item.shard, item.key, item.bytes.byteLength);
            this._dirtyKeys.set(this._compositeKey(item.shard, item.key), {
              op: 'put',
              shard: item.shard,
              key: item.key,
              value: item.bytes,
            });
            applied += 1;
          } else {
            this._wal.appendDel(item.shard, item.key);
            this._deleteMemoryValue(item.shard, item.key, item.keyByteLen);
            this._removeLru(item.shard, item.key);
            this._dirtyKeys.set(this._compositeKey(item.shard, item.key), {
              op: 'del',
              shard: item.shard,
              key: item.key,
            });
            applied += 1;
          }
        }

        await this._withQuotaRetry(() => this._persistWalBytes(), protectedKeys, snap);
      } catch (err) {
        this._restoreMemoryState(snap);
        if (snap.evictedEntries.length > 0) {
          try { await this._persistWalBytes(); } catch (walErr) { this._degraded = true; if (walErr && !isQuotaError(walErr)) console.warn?.('[hexdb-idb] rollback WAL persist failed:', walErr); }
        }
        throw err;
      }

      if (this._wal.needsCompaction()) {
        try {
          await this._checkpointUnlocked(protectedKeys);
        } catch (err) {
          if (!isQuotaError(err)) throw err;
          this._degraded = true;
        }
      }
      return { applied, lsn: this._wal.lastLsn, degraded: this._degraded };
    });
  }

  async checkpoint() {
    return this._enqueueWrite(async () => {
      this._assertOpen();
      return await this._checkpointUnlocked();
    });
  }

  async listKeys(shard) {
    this._assertOpen();
    const map = this._shards.get(String(shard));
    return map ? [...map.keys()] : [];
  }

  async stats() {
    const shards = Object.create(null);
    let entryCount = 0;
    for (const [name, map] of this._shards) {
      let bytes = 0;
      for (const v of map.values()) bytes += v.byteLength;
      shards[name] = { entries: map.size, bytes };
      entryCount += map.size;
    }
    return {
      tier: this.tier,
      open: this._open,
      binaryKey: this._binaryKey,
      totalBytes: this._totalBytes,
      shardMaxBytes: this._shardMaxBytes,
      shardCount: this._shards.size,
      entryCount,
      walBytes: this._wal ? this._wal.byteLength : 0,
      walLsn: this._wal ? this._wal.lastLsn : 0,
      checkpointLsn: this._lastCheckpointLsn,
      checkpointCount: this._checkpointCount,
      evictedCount: this._evictedCount,
      degraded: this._degraded,
      complete: !this._degraded,
      shards,
    };
  }

  async close() {
    return this._enqueueWrite(async () => {
      if (!this._open) return { closed: true };
      if (this._db && typeof this._db.close === 'function') {
        this._db.close();
      }
      this._db = null;
      this._open = false;
      return { closed: true };
    });
  }
}
