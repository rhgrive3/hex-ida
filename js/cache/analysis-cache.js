export const ANALYSIS_CACHE_SCHEMA = 1;
export const ANALYSIS_CACHE_FALLBACK = Object.freeze({ MEMORY:'memory', ERROR:'error' });
const ALLOWED_FIELDS = new Set(['formatMetadata', 'functionSeeds', 'stringsIndex', 'imports', 'analysisSummaries']);
const CANONICAL_ARTIFACT_ID = /^artifact_[0-9a-f]{32}$/i;

const MAX_STABLE_VALUE_DEPTH = 32;
const MAX_MEMORY_CACHE_ENTRIES = 512;

const MAX_MEMORY_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_IDB_RETRY_DELAY_MS = 8000;
const INITIAL_IDB_RETRY_DELAY_MS = 250;

// Estimate retained cache payload, not process RSS. A view retains its entire
// backing buffer; sharing within a record is charged once.
function memoryRecordBytes(record, limit) {
  const seen = new WeakSet();
  let total = 0;
  const visit = (value, depth = 0) => {
    if (total > limit) return;
    if (depth > 64) { total = Infinity; return; }
    if (typeof value === 'string') { total += 16 + 2 * value.length; return; }
    if (typeof value === 'bigint') { total += 16 + value.toString(16).length; return; }
    if (value == null || typeof value !== 'object') { total += 8; return; }
    if (seen.has(value)) { total += 8; return; }
    seen.add(value);
    total += 64;
    if (value instanceof ArrayBuffer || isSharedArrayBuffer(value)) total += value.byteLength;
    else if (ArrayBuffer.isView(value)) visit(value.buffer, depth + 1);
    else if (typeof Blob === 'function' && value instanceof Blob) total += value.size;
    else if (value instanceof Date) total += 8;
    else if (value instanceof RegExp) visit(value.source, depth + 1);
    else if (value instanceof Map) {
      for (const [key, item] of value) {
        visit(key, depth + 1);
        visit(item, depth + 1);
        if (total > limit) break;
      }
    } else if (value instanceof Set) {
      for (const item of value) {
        visit(item, depth + 1);
        if (total > limit) break;
      }
    } else {
      const proto = Object.getPrototypeOf(value);
      if (Array.isArray(value)) total += value.length * 8;
      else if (proto !== null && proto !== Object.prototype) { total = Infinity; return; }
      if (total <= limit) {
        for (const key of Object.keys(value)) {
          visit(key, depth + 1);
          visit(value[key], depth + 1);
          if (total > limit) break;
        }
      }
    }
  };
  visit(record);
  return total;
}

function stableValue(value, depth = 0, seen = new Set()) {
  if (value == null) return value;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object') throw new TypeError('analysis-cache-settings-invalid');
  if (depth > MAX_STABLE_VALUE_DEPTH || seen.has(value)) throw new TypeError('analysis-cache-settings-invalid');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length) throw new TypeError('analysis-cache-settings-invalid');
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc || !Object.hasOwn(desc, 'value')) throw new TypeError('analysis-cache-settings-invalid');
        out[i] = stableValue(desc.value, depth + 1, seen);
      }
      if (Object.getOwnPropertyNames(value).length !== value.length + 1) {
        throw new TypeError('analysis-cache-settings-invalid');
      }
      return out;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) throw new TypeError('analysis-cache-settings-invalid');
    if (Object.getOwnPropertySymbols(value).length) throw new TypeError('analysis-cache-settings-invalid');
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !Object.hasOwn(desc, 'value')) throw new TypeError('analysis-cache-settings-invalid');
      Object.defineProperty(out, key, { value:stableValue(desc.value, depth + 1, seen), enumerable:true, configurable:true, writable:true });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function analysisIdentity(options = {}) {
  const candidate = options.analyzerVersion ?? options.analysisVersion ?? options.buildVersion;
  if (candidate != null && (typeof candidate !== 'string' || candidate.length === 0)) {
    throw new TypeError('analysis-cache-version-invalid');
  }
  const version = candidate ?? 'unknown';
  const settings = stableValue(options.semanticOptions ?? options.analysisSettings ?? options.settings ?? {});
  return `${version}:${JSON.stringify(settings)}`;
}

function canonicalArtifactId(options = {}) {
  const raw = options?.artifactId;
  if (raw == null) return null;
  if (typeof raw !== 'string') throw new TypeError('analysis-cache-artifact-id-not-canonical');
  const value = raw.trim();
  if (!value) return null;
  if (!CANONICAL_ARTIFACT_ID.test(value)) throw new TypeError('analysis-cache-artifact-id-not-canonical');
  return value.toLowerCase();
}

function canonicalBinaryHash(value, { required = false } = {}) {
  if (value == null) {
    if (required) throw new TypeError('binary hash is required');
    return null;
  }
  if (typeof value !== 'string' || value.trim().length === 0) throw new TypeError('analysis-cache-binary-hash-invalid');
  return value.trim();
}

export class AnalysisCache {
  constructor(options = {}) {
    this.schemaVersion = options.schemaVersion ?? ANALYSIS_CACHE_SCHEMA;
    this.dbName = options.dbName || 'hex-analysis-cache';
    this.indexedDB = options.indexedDB === undefined ? globalThis.indexedDB : options.indexedDB;
    this.analysisIdentity = analysisIdentity(options);
    this.fallbackMode = options.fallbackMode ?? ANALYSIS_CACHE_FALLBACK.MEMORY;
    if (!Object.values(ANALYSIS_CACHE_FALLBACK).includes(this.fallbackMode)) throw new TypeError('analysis-cache-fallback-mode-invalid');
    if (options.memory != null && !(options.memory instanceof Map)) throw new TypeError('analysis-cache-memory-backend-invalid');
    this.memory = options.memory || (!this.indexedDB && this.fallbackMode === ANALYSIS_CACHE_FALLBACK.MEMORY ? new Map() : null);
    this._db = null;
    this._dbPromise = null;
    this._undurableKeys = new Set();
    this._idbFailed = false;
    this._fixedMemory = !!this.memory;
    this._idbRetryAt = 0;
    this._idbRetryDelay = INITIAL_IDB_RETRY_DELAY_MS;
    // Storage retry delays need the monotonic clock provided by our browsers and Node.
    this._now = options.now ?? (() => globalThis.performance.now());
    this._memoryMaxBytes = Number.isSafeInteger(options.memoryMaxBytes) && options.memoryMaxBytes > 0
      ? Math.min(options.memoryMaxBytes, MAX_MEMORY_CACHE_BYTES) : MAX_MEMORY_CACHE_BYTES;
    this._memoryRecordCharges = new WeakMap();
    if (this.memory) this.#trimMemory(this.memory);
  }

  legacyKey(hash) { return `${this.schemaVersion}:${this.analysisIdentity}:${canonicalBinaryHash(hash, { required:true })}`; }
  canonicalKey(artifactId) {
    const id = canonicalArtifactId({ artifactId });
    if (!id) throw new TypeError('canonical artifact id is required');
    return `artifact:${id}`;
  }
  key(hash, options = {}) {
    const artifactId = canonicalArtifactId(options);
    const binaryHash = canonicalBinaryHash(hash, { required:!artifactId });
    return artifactId ? this.canonicalKey(artifactId) : this.legacyKey(binaryHash);
  }

  capabilities() {
    const useMemory = this._fixedMemory || this._idbFailed;
    return Object.freeze({
      backend:useMemory ? 'memory' : 'indexeddb',
      persistent:!useMemory && !!this.indexedDB?.open,
      fallbackMode:this.fallbackMode,
      canonicalCompatibility:true,
    });
  }

  #canTryIdb() { return !this._fixedMemory && this._now() >= this._idbRetryAt; }

  #idbSucceeded() {
    this._idbFailed = false;
    this._idbRetryAt = 0;
    this._idbRetryDelay = INITIAL_IDB_RETRY_DELAY_MS;
    this.lastIndexedDBError = null;
  }

  #fallback(error) {
    this._idbFailed = true;
    // Fallback-only calls never extend the retry deadline.
    this._idbRetryAt = this._now() + this._idbRetryDelay;
    this._idbRetryDelay = Math.min(MAX_IDB_RETRY_DELAY_MS, this._idbRetryDelay * 2);
    try { this._db?.close?.(); } catch { /* best effort */ }
    this._db = null;
    this.lastIndexedDBError = error || null;
    if (this.fallbackMode === ANALYSIS_CACHE_FALLBACK.ERROR) throw (error || new Error('IndexedDB unavailable'));
    if (!this.memory) this.memory = new Map();
    return this.memory;
  }

  #memoryGet(memory, key) {
    if (!memory.has(key)) return null;
    const record = memory.get(key);
    memory.delete(key);
    memory.set(key, record);
    return record || null;
  }

  #recordCharge(record) {
    if (record == null || typeof record !== 'object') return this._memoryMaxBytes + 1;
    let charge = this._memoryRecordCharges.get(record);
    if (charge === undefined) {
      charge = memoryRecordBytes(record, this._memoryMaxBytes);
      this._memoryRecordCharges.set(record, charge);
    }
    return charge;
  }

  #trimMemory(memory) {
    let total = 0;
    for (const [key, record] of memory) {
      const charge = this.#recordCharge(record);
      if (charge > this._memoryMaxBytes) memory.delete(key);
      else total += charge;
    }
    while (memory.size > MAX_MEMORY_CACHE_ENTRIES || total > this._memoryMaxBytes) {
      const { value: oldestKey, done } = memory.keys().next();
      if (done) break;
      total -= this.#recordCharge(memory.get(oldestKey));
      memory.delete(oldestKey);
    }
  }

  #memoryPut(memory, key, record) {
    memory.delete(key);
    if (this.#recordCharge(record) <= this._memoryMaxBytes) memory.set(key, record);
    this.#trimMemory(memory);
  }

  #validRecord(record, hash, artifactId) {
    if (!record || record.schemaVersion !== this.schemaVersion) return false;
    if (artifactId) {
      return record.canonicalArtifactId === artifactId
        && record.analysisIdentity === this.analysisIdentity
        && (!hash || record.binaryHash === hash);
    }
    return record.binaryHash === hash && record.analysisIdentity === this.analysisIdentity && !record.canonicalArtifactId;
  }

  #isCorruptOrStale(record, artifactId) {
    if (!record || typeof record !== 'object') return true;
    if (!record.data || typeof record.data !== 'object' || Array.isArray(record.data)) return true;
    if (record.schemaVersion !== this.schemaVersion) return true;
    if (artifactId) {
      if (record.canonicalArtifactId !== artifactId) return true;
      if (!CANONICAL_ARTIFACT_ID.test(record.canonicalArtifactId)) return true;
      if (typeof record.binaryHash !== 'string' || record.binaryHash.length === 0) return true;
    } else {
      if (!record.binaryHash || typeof record.binaryHash !== 'string') return true;
    }
    return false;
  }

  async get(hash, options = {}) {
    const artifactId = canonicalArtifactId(options);
    const binaryHash = canonicalBinaryHash(hash, { required:false });
    if (!binaryHash && !artifactId) return null;
    const key = this.key(binaryHash, { artifactId });
    if (!this.#canTryIdb() && !this.memory) throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
    let record = null;
    let fromNativeIdb = false;
    if (this.#canTryIdb()) {
      try {
        record = await this.#idbGet(key);
        fromNativeIdb = typeof IDBFactory === 'function' && this.indexedDB instanceof IDBFactory;
        this.#idbSucceeded();
      } catch (error) {
        this.#fallback(error);
      }
    }
    // #10174: the new value may exceed the memory budget or be evicted.
    // A successful read cannot make its old IDB copy current again. See
    // cache-r0-regressions.test.mjs (oversize and LRU fallback writes).
    if (this._undurableKeys.has(key) || this._fixedMemory) record = null;
    const cached = this.memory && this.#memoryGet(this.memory, key);
    const fromMemory = !!cached && (!record || Number(cached.updatedAt) >= Number(record.updatedAt));
    if (fromMemory) {
      record = cached;
      fromNativeIdb = false;
    }
    if (!record) return null;
    if (this.#isCorruptOrStale(record, artifactId)) {
      await this.#deleteObservedCorruptRecord(key, record, fromMemory);
      return null;
    }
    if (!this.#validRecord(record, binaryHash, artifactId)) return null;
    if (fromNativeIdb) return record.data;
    return structuredCloneSafe(record.data);
  }

  async #deleteObservedCorruptRecord(key, observed, fromMemory) {
    if (fromMemory && this.memory) {
      if (this.memory.get(key) === observed) this.memory.delete(key);
      return;
    }
    const fingerprint = (record) => {
      const fields = [
        record?.schemaVersion ?? null,
        record?.analysisIdentity ?? null,
        record?.binaryHash ?? null,
        record?.canonicalArtifactId ?? null,
        record?.updatedAt ?? null,
      ];
      const seen = new WeakSet();
      try {
        return JSON.stringify(fields, (_k, v) => {
          if (typeof v === 'bigint') return `bigint:${v.toString()}`;
          if (typeof v === 'object' && v !== null) {
            if (seen.has(v)) return '[Circular]';
            seen.add(v);
          }
          return v;
        });
      } catch {
        return fields.map((v) => `${typeof v}:${String(v)}`).join('|');
      }
    };
    const expected = fingerprint(observed);
    try {
      const db = await this.#db();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('entries', 'readwrite');
        const store = tx.objectStore('entries');
        const reread = store.get(key);
        reread.onerror = () => reject(reread.error || new Error('IndexedDB request failed'));
        reread.onsuccess = () => {
          if (fingerprint(reread.result) === expected) store.delete(key);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      });
    } catch (error) { this.#fallback(error); }
  }

  async put(hash, data = {}, options = {}) {
    const binaryHash = canonicalBinaryHash(hash, { required:true });
    const artifactId = canonicalArtifactId(options);
    const source = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    const clean = {};
    for (const [key, value] of Object.entries(source)) if (ALLOWED_FIELDS.has(key)) clean[key] = value;
    const snapshot = structuredCloneSafe(clean);
    const record = {
      key:this.key(binaryHash, { artifactId }),
      schemaVersion:this.schemaVersion,
      analysisIdentity:this.analysisIdentity,
      binaryHash,
      canonicalArtifactId:artifactId,
      updatedAt:Date.now(),
      data:snapshot,
    };
    if (this.#canTryIdb()) {
      try {
        await this.#idbPut(record);
        this._undurableKeys.delete(record.key);
        this.memory?.delete(record.key);
        this.#idbSucceeded();
        return snapshot;
      } catch (error) { this.#fallback(error); }
    }
    if (!this.memory) throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
    if (!this._fixedMemory) {
      // Bound key bookkeeping as well as records. If the outage exhausts
      // that budget, keep the same memory-only policy as a failed delete.
      if (record.key.length > 4096 || this._undurableKeys.size >= MAX_MEMORY_CACHE_ENTRIES) {
        this._fixedMemory = true;
        this._undurableKeys.clear();
      } else this._undurableKeys.add(record.key);
    }
    this.#memoryPut(this.memory, record.key, record);
    return cloneWithoutSharedCheck(snapshot);
  }

  async delete(hash, options = {}) {
    const artifactId = canonicalArtifactId(options);
    const binaryHash = canonicalBinaryHash(hash, { required:!artifactId });
    const key = this.key(binaryHash, { artifactId });
    if (this.#canTryIdb()) {
      try {
        const db = await this.#db();
        const tx = db.transaction('entries', 'readwrite');
        await transactionMutationPromise(tx, tx.objectStore('entries').delete(key));
        this.memory?.delete(key);
        this._undurableKeys.delete(key);
        this.#idbSucceeded();
        return;
      } catch (error) { this.#fallback(error); }
    }
    if (!this.memory) throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
    // Without a durable deletion receipt, reviving IDB could revive a
    // deleted cache record. Keep the existing fail-closed memory lane.
    this._fixedMemory = true;
    this.memory.delete(key);
  }

  async invalidateStale() {
    const stale = (key, record) => {
      if (typeof key !== 'string' || !record || typeof record !== 'object') return true;
      if (record.canonicalArtifactId != null) {
        if (typeof record.canonicalArtifactId !== 'string' || !CANONICAL_ARTIFACT_ID.test(record.canonicalArtifactId)) return true;
        return record.schemaVersion !== this.schemaVersion
          || record.analysisIdentity !== this.analysisIdentity
          || key !== this.canonicalKey(record.canonicalArtifactId);
      }
      return record.schemaVersion !== this.schemaVersion || record.analysisIdentity !== this.analysisIdentity || !key.startsWith(`${this.schemaVersion}:${this.analysisIdentity}:`);
    };
    let removedInMemory = 0;
    for (const [key, record] of this.memory || []) {
      if (stale(key, record)) { this.memory.delete(key); removedInMemory++; }
    }
    if (!this.#canTryIdb()) {
      // #10194 ERR-R3-003 (tests/cache-platform.mjs): a fallback map
      // cannot certify durable invalidation during IDB failure/backoff.
      if (!this._fixedMemory || !this.memory) throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
      return removedInMemory;
    }
    try {
      const db = await this.#db();
      const removedFromIdb = await new Promise((resolve, reject) => {
        let removed = 0;
        const tx = db.transaction('entries', 'readwrite');
        const req = tx.objectStore('entries').openCursor();
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (stale(cursor.key, cursor.value)) { cursor.delete(); removed++; }
          cursor.continue();
        };
        tx.oncomplete = () => resolve(removed);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      });
      this.#idbSucceeded();
      return removedInMemory + Number(removedFromIdb);
    } catch (error) {
      this.#fallback(error);
      throw error || new Error('IndexedDB invalidation failed');
    }
  }

  async clear() {
    if (this.#canTryIdb()) {
      try {
        const db = await this.#db();
        const tx = db.transaction('entries', 'readwrite');
        await transactionMutationPromise(tx, tx.objectStore('entries').clear());
        this.memory?.clear();
        this._undurableKeys.clear();
        this.#idbSucceeded();
        return;
      } catch (error) { this.#fallback(error); }
    }
    if (!this.memory) throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
    this._fixedMemory = true;
    this.memory.clear();
  }

  async #db() {
    if (!this.indexedDB?.open) throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
    if (this._db) return this._db;
    if (this._dbPromise) return this._dbPromise;

    const opening = new Promise((resolve, reject) => {
      let req;
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      try { req = this.indexedDB.open(this.dbName, 1); } catch (error) { fail(error); return; }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          try { db?.close?.(); } catch { /* best effort */ }
          return;
        }
        db.onversionchange = () => {
          try { db?.close?.(); } catch { /* best effort */ }
          if (this._db === db) this._db = null;
        };
        settled = true;
        resolve(db);
      };
      req.onerror = () => fail(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => fail(new Error('IndexedDB open blocked'));
    });
    this._dbPromise = opening;
    try {
      const db = await opening;
      this._db = db;
      return db;
    } finally {
      if (this._dbPromise === opening) this._dbPromise = null;
    }
  }

  async #idbGet(key) { const db = await this.#db(); const tx = db.transaction('entries', 'readonly'); return requestPromise(tx.objectStore('entries').get(key), tx); }
  async #idbPut(record) {
    const db = await this.#db();
    const tx = db.transaction('entries', 'readwrite');
    await transactionMutationPromise(tx, tx.objectStore('entries').put(record));
  }
}

// Session stores expose request and transaction failures separately. A
// successful request can still be rolled back before the transaction commits.
export function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexeddb-request-failed'));
  });
}

/** @returns {Promise<void>} */
export function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('indexeddb-transaction-aborted'));
    tx.onerror = () => reject(tx.error || new Error('indexeddb-transaction-failed'));
  });
}

function requestPromise(request, transaction = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    request.onsuccess = () => done(resolve, request.result);
    request.onerror = () => done(reject, request.error || new Error('IndexedDB request failed'));
    if (transaction) {
      transaction.onabort = () => done(reject, transaction.error || new Error('IndexedDB transaction aborted'));
      transaction.onerror = () => done(reject, transaction.error || new Error('IndexedDB transaction failed'));
    }
  });
}

function transactionMutationPromise(transaction, request) {
  const completion = new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'));
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
  });
  return Promise.all([requestPromise(request), completion]).then(() => undefined);
}

function isSharedArrayBuffer(value) {
  return typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer;
}

function ownedArrayBufferCopy(buffer) {
  const copy = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(copy).set(new Uint8Array(buffer));
  return copy;
}

function fallbackClone(value, seen = new WeakMap(), sharedBuffers = new WeakMap()) {
  if (value == null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) { const out = new Date(value.getTime()); seen.set(value, out); return out; }
  if (isSharedArrayBuffer(value)) { const owned = ownedArrayBufferCopy(value); seen.set(value, owned); sharedBuffers.set(value, owned); return owned; }
  if (value instanceof ArrayBuffer) { const out = value.slice(0); seen.set(value, out); return out; }
  if (ArrayBuffer.isView(value)) {
    const sourceBuffer = value.buffer;
    const backing = isSharedArrayBuffer(sourceBuffer) ? (sharedBuffers.get(sourceBuffer) || ownedArrayBufferCopy(sourceBuffer)) : fallbackClone(sourceBuffer, seen, sharedBuffers);
    if (isSharedArrayBuffer(sourceBuffer)) sharedBuffers.set(sourceBuffer, backing);
    const out = value instanceof DataView ? new DataView(backing, value.byteOffset, value.byteLength) : new value.constructor(backing, value.byteOffset, value.length);
    seen.set(value, out);
    return out;
  }
  if (value instanceof Map) { const out = new Map(); seen.set(value, out); for (const [k, v] of value) out.set(fallbackClone(k, seen, sharedBuffers), fallbackClone(v, seen, sharedBuffers)); return out; }
  if (value instanceof Set) { const out = new Set(); seen.set(value, out); for (const v of value) out.add(fallbackClone(v, seen, sharedBuffers)); return out; }
  if (Array.isArray(value)) { const out = []; seen.set(value, out); for (const v of value) out.push(fallbackClone(v, seen, sharedBuffers)); return out; }
  const out = {}; seen.set(value, out); for (const [k, v] of Object.entries(value)) Object.defineProperty(out, k, { value:fallbackClone(v, seen, sharedBuffers), enumerable:true, configurable:true, writable:true }); return out;
}

function containsSharedBuffer(value, seen = null) {
  if (typeof SharedArrayBuffer === 'undefined' || value == null || typeof value !== 'object') return false;
  if (isSharedArrayBuffer(value)) return true;
  if (ArrayBuffer.isView(value)) return isSharedArrayBuffer(value.buffer);
  if (value instanceof ArrayBuffer || value instanceof Date) return false;
  const active = seen ?? new WeakSet();
  if (active.has(value)) return false;
  active.add(value);
  if (Array.isArray(value)) {
    for (let i = 0, n = value.length; i < n; i += 1) {
      const item = value[i];
      if (item != null && typeof item === 'object' && containsSharedBuffer(item, active)) return true;
    }
    return false;
  }
  if (value instanceof Map) {
    for (const [k, v] of value) {
      if ((k != null && typeof k === 'object' && containsSharedBuffer(k, active))
        || (v != null && typeof v === 'object' && containsSharedBuffer(v, active))) return true;
    }
    return false;
  }
  if (value instanceof Set) {
    for (const v of value) {
      if (v != null && typeof v === 'object' && containsSharedBuffer(v, active)) return true;
    }
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    for (const k in value) {
      if (!Object.hasOwn(value, k)) continue;
      const item = value[k];
      if (item != null && typeof item === 'object' && containsSharedBuffer(item, active)) return true;
    }
    return false;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const item = value[keys[i]];
    if (item != null && typeof item === 'object' && containsSharedBuffer(item, active)) return true;
  }
  return false;
}

function cloneWithoutSharedCheck(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return fallbackClone(value);
}

function structuredCloneSafe(value) {
  if (typeof structuredClone === 'function' && !containsSharedBuffer(value)) return structuredClone(value);
  return fallbackClone(value);
}
