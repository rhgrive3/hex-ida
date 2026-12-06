export const ANALYSIS_CACHE_SCHEMA = 1;
export const ANALYSIS_CACHE_FALLBACK = Object.freeze({ MEMORY:'memory', ERROR:'error' });
const ALLOWED_FIELDS = new Set(['formatMetadata', 'functionSeeds', 'stringsIndex', 'imports', 'analysisSummaries']);
const CANONICAL_ARTIFACT_ID = /^artifact_[0-9a-f]{32}$/i;

const MAX_STABLE_VALUE_DEPTH = 32;
const MAX_MEMORY_CACHE_ENTRIES = 512;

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
    this._idbFailed = false;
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
    return Object.freeze({
      backend:this.memory ? 'memory' : 'indexeddb',
      persistent:!this.memory && !!this.indexedDB?.open,
      fallbackMode:this.fallbackMode,
      canonicalCompatibility:true,
    });
  }

  #fallback(error) {
    this._idbFailed = true;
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

  #memoryPut(memory, key, record) {
    if (memory.has(key)) memory.delete(key);
    memory.set(key, record);
    while (memory.size > MAX_MEMORY_CACHE_ENTRIES) {
      const oldestKey = memory.keys().next().value;
      if (oldestKey === undefined) break;
      memory.delete(oldestKey);
    }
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
    let record;
    let fromNativeIdb = false;
    if (this.memory) record = this.#memoryGet(this.memory, key);
    else {
      try {
        record = await this.#idbGet(key);
        fromNativeIdb = typeof IDBFactory === 'function' && this.indexedDB instanceof IDBFactory;
      } catch (error) {
        const memory = this.#fallback(error);
        record = this.#memoryGet(memory, key);
      }
    }
    if (!record) return null;
    if (this.#isCorruptOrStale(record, artifactId)) {
      await this.#deleteObservedCorruptRecord(key, record);
      return null;
    }
    if (!this.#validRecord(record, binaryHash, artifactId)) return null;
    if (fromNativeIdb) return record.data;
    return structuredCloneSafe(record.data);
  }

  async #deleteObservedCorruptRecord(key, observed) {
    if (this.memory) {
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
    } catch (error) { this.#fallback(error).delete(key); }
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
    if (this.memory) {
      this.#memoryPut(this.memory, record.key, record);
      return cloneWithoutSharedCheck(snapshot);
    }
    try {
      await this.#idbPut(record);
      return snapshot;
    } catch (error) {
      this.#memoryPut(this.#fallback(error), record.key, record);
      return cloneWithoutSharedCheck(snapshot);
    }
  }

  async delete(hash, options = {}) {
    const artifactId = canonicalArtifactId(options);
    const binaryHash = canonicalBinaryHash(hash, { required:!artifactId });
    const key = this.key(binaryHash, { artifactId });
    if (this.memory) { this.memory.delete(key); return; }
    try {
      const db = await this.#db();
      const tx = db.transaction('entries', 'readwrite');
      await transactionMutationPromise(tx, tx.objectStore('entries').delete(key));
    } catch (error) { this.#fallback(error).delete(key); }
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
    if (this.memory) {
      let removed = 0;
      for (const [key, record] of this.memory) {
        if (stale(key, record)) { this.memory.delete(key); removed++; }
      }
      return removed;
    }
    try {
      const db = await this.#db();
      return await new Promise((resolve, reject) => {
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
    } catch (error) { this.#fallback(error); return 0; }
  }

  async clear() {
    if (this.memory) { this.memory.clear(); return; }
    try {
      const db = await this.#db();
      const tx = db.transaction('entries', 'readwrite');
      await transactionMutationPromise(tx, tx.objectStore('entries').clear());
    } catch (error) { this.#fallback(error).clear(); }
  }

  async #db() {
    if (this._idbFailed || !this.indexedDB?.open) throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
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
      if (this._idbFailed) {
        try { db?.close?.(); } catch { /* best effort */ }
        throw this.lastIndexedDBError || new Error('IndexedDB unavailable');
      }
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
