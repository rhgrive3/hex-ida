import { ArtifactStorageError, ArtifactUnsupportedError, normalizeArtifactPayloadBytes } from './contracts.js';
import {
  compatiblePublishedArtifact,
  createStorageEnvelopeFields,
  sameObservedArtifact,
} from './storage/integrity.js';
import { recordFallback } from '../wasm-telemetry.js';

function exactArrayBuffer(bytes) {
  const view = normalizeArtifactPayloadBytes(bytes);
  if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength && view.buffer instanceof ArrayBuffer) return view.buffer.slice(0);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

function clone(value) {
  if (typeof structuredClone === 'function') return structuredClone(value);
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function abortError(signal) {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

function requireArtifactId(value) {
  if (typeof value !== 'string' || !value) throw new TypeError('artifact-id-required');
  return value;
}

function requireAbortSignal(signal, operation) {
  if (signal == null) return null;
  if (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function') {
    throw new ArtifactStorageError(
      'artifact-storage-signal-invalid',
      `${operation}: signal must be AbortSignal-compatible`,
      { operation, cause: 'AbortSignal' },
    );
  }
  return signal;
}

function storageError(error, operation) {
  const quota = error?.name === 'QuotaExceededError' || error?.code === 22;
  return new ArtifactStorageError(
    quota ? 'artifact-storage-quota-exceeded' : 'artifact-storage-failure',
    `${operation}: ${String(error?.message || error || 'storage failure')}`,
    { operation, cause:String(error?.name || error || 'unknown') },
  );
}

function requestPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function transactionPromise(transaction, onSettled = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      onSettled?.();
      fn(value);
    };
    transaction.oncomplete = () => finish(resolve);
    transaction.onerror = () => finish(reject, transaction.error || new Error('IndexedDB transaction failed'));
    transaction.onabort = () => finish(reject, transaction.error || new DOMException('IndexedDB transaction aborted', 'AbortError'));
  });
}

async function absorbTransactionFailure(done) {
  if (!done) return;
  try { await done; } catch { recordFallback('backends:catch_L75'); /* request error is mapped by the caller */ }
}

function storedRow(record, payload, { ownPayloadBuffer = false } = {}) {
  return {
    artifactId:requireArtifactId(record.artifactId),
    ...createStorageEnvelopeFields(record),
    record:clone(record),
    payload:ownPayloadBuffer && payload instanceof ArrayBuffer ? payload : exactArrayBuffer(payload),
  };
}

function cloneRaw(raw) {
  if (!raw) return null;
  const result = { record:clone(raw.record) };
  if (Object.hasOwn(raw, 'storageEnvelopeSchemaVersion')) result.storageEnvelopeSchemaVersion = raw.storageEnvelopeSchemaVersion;
  if (Object.hasOwn(raw, 'recordChecksum')) result.recordChecksum = raw.recordChecksum;
  if (Object.hasOwn(raw, 'payload')) {
    const p = raw.payload;
    result.payload = (p instanceof ArrayBuffer || ArrayBuffer.isView(p)) ? new Uint8Array(exactArrayBuffer(p)) : p;
  }
  return result;
}

function payloadByteLength(raw) {
  if (!raw || !Object.hasOwn(raw, 'payload')) return 0;
  try { return new Uint8Array(raw.payload).byteLength; }
  catch { return Number(raw.record?.payloadSize || 0); }
}

export class MemoryArtifactBackend {
  constructor({ entries = new Map(), reason = 'explicit-memory-backend' } = {}) {
    if (!(entries instanceof Map)) throw new TypeError('artifact-memory-backend-entries-invalid');
    this.entries = entries;
    this.reason = reason;
    this.metrics = {
      reads:0,
      readBytes:0,
      writes:0,
      writeBytes:0,
      bytesWritten:0,
      duplicatePuts:0,
      deletes:0,
      deleteMisses:0,
      hasChecks:0,
      bytes:0,
    };
    for (const value of entries.values()) this.metrics.bytes += payloadByteLength(value);
  }

  capabilities() {
    return Object.freeze({ backend:'memory', persistent:false, indexedDB:false, opfs:false, reason:this.reason });
  }

  async getRaw(artifactId) {
    this.metrics.reads++;
    const raw = this.entries.get(requireArtifactId(artifactId));
    if (!raw) return null;
    const result = cloneRaw(raw);
    this.metrics.readBytes += result.payload?.byteLength || 0;
    return result;
  }

  async putAtomic(record, payload, { signal } = {}) {
    if (signal?.aborted) throw abortError(signal);
    const id = requireArtifactId(record.artifactId);
    const view = normalizeArtifactPayloadBytes(payload);
    const previous = this.entries.get(id);
    if (previous) {
      if (!compatiblePublishedArtifact(previous.record, record, previous.payload, view)) {
        throw new ArtifactStorageError('artifact-immutable-conflict', `Artifact ${id} is already published with different content`);
      }
      this.metrics.duplicatePuts++;
      return { duplicate:true, ...cloneRaw(previous) };
    }
    const buffer = exactArrayBuffer(view);
    const row = storedRow(record, buffer, { ownPayloadBuffer:true });
    this.entries.set(id, row);
    this.metrics.writes++;
    this.metrics.writeBytes += buffer.byteLength;
    this.metrics.bytesWritten += buffer.byteLength;
    this.metrics.bytes += buffer.byteLength;
    return { duplicate:false, ...cloneRaw(row) };
  }

  async delete(artifactId) {
    const id = requireArtifactId(artifactId);
    const previous = this.entries.get(id);
    if (!previous) {
      this.metrics.deleteMisses++;
      return false;
    }
    this.entries.delete(id);
    this.metrics.deletes++;
    this.metrics.bytes -= payloadByteLength(previous);
    if (this.metrics.bytes < 0) this.metrics.bytes = 0;
    return true;
  }

  async deleteIfMatches(artifactId, record, payload) {
    const id = requireArtifactId(artifactId);
    const expectedPayload = exactArrayBuffer(payload);
    const previous = this.entries.get(id);
    if (!previous) return false;
    if (!sameObservedArtifact(previous.record, record, previous.payload, expectedPayload)) return false;
    return this.delete(id);
  }

  async has(artifactId) {
    this.metrics.hasChecks++;
    return this.entries.has(requireArtifactId(artifactId));
  }

  async close() {}
  stats() { return Object.freeze({ ...this.metrics, entries:this.entries.size }); }
}

export class IndexedDbArtifactBackend {
  constructor({ indexedDB = globalThis.indexedDB, dbName = 'hex-artifact-store-v1', navigator = globalThis.navigator } = {}) {
    if (!indexedDB?.open) throw new ArtifactUnsupportedError('artifact-indexeddb-unsupported', 'IndexedDB is unavailable');
    this.indexedDB = indexedDB;
    this.navigator = navigator;
    this.dbName = dbName;
    this.dbPromise = null;
    this.metrics = {
      reads:0,
      readBytes:0,
      writes:0,
      writeBytes:0,
      bytesWritten:0,
      duplicatePuts:0,
      deletes:0,
      deleteMisses:0,
      hasChecks:0,
      openFailures:0,
      transactionAborts:0,
    };
  }

  capabilities() {
    return Object.freeze({
      backend:'indexeddb',
      persistent:true,
      indexedDB:true,
      opfs:typeof this.navigator?.storage?.getDirectory === 'function',
      durability:'browser-managed',
    });
  }

  async #db() {
    if (this.dbPromise) return this.dbPromise;
    let promise;
    let cachedPromise;
    promise = new Promise((resolve, reject) => {
      let request;
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      try { request = this.indexedDB.open(this.dbName, 1); }
      catch (error) { fail(storageError(error, 'open')); return; }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('artifacts')) db.createObjectStore('artifacts', { keyPath:'artifactId' });
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          try { db.close(); } catch { recordFallback('backends:catch_L245'); }
          return;
        }
        settled = true;
        db.onversionchange = () => {
          try { db.close(); } catch { recordFallback('backends:catch_L250'); }
          if (this.dbPromise === cachedPromise) this.dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => fail(storageError(request.error, 'open'));
      request.onblocked = () => fail(new ArtifactStorageError('artifact-storage-blocked', 'IndexedDB open is blocked'));
    });
    cachedPromise = promise.catch((error) => {
      this.metrics.openFailures++;
      if (this.dbPromise === cachedPromise) this.dbPromise = null;
      throw error;
    });
    this.dbPromise = cachedPromise;
    return cachedPromise;
  }

  async getRaw(artifactId) {
    this.metrics.reads++;
    let done = null;
    try {
      const db = await this.#db();
      const tx = db.transaction('artifacts', 'readonly');
      done = transactionPromise(tx);
      const raw = await requestPromise(tx.objectStore('artifacts').get(requireArtifactId(artifactId)));
      await done;
      if (!raw) return null;
      const result = cloneRaw(raw);
      this.metrics.readBytes += result.payload?.byteLength || 0;
      return result;
    } catch (error) {
      await absorbTransactionFailure(done);
      if (error instanceof ArtifactStorageError) throw error;
      throw storageError(error, 'get');
    }
  }

  async putAtomic(record, payload, { signal } = {}) {
    const signalOrNull = requireAbortSignal(signal, 'put');
    if (signalOrNull?.aborted) throw abortError(signalOrNull);
    let tx = null;
    let done = null;
    let onAbort = null;
    let abortedBySignal = false;
    let transactionSettled = false;
    const id = requireArtifactId(record.artifactId);
    const buffer = exactArrayBuffer(payload);
    try {
      const db = await this.#db();
      if (signalOrNull?.aborted) {
        abortedBySignal = true;
        throw abortError(signalOrNull);
      }
      // Use the portable two-argument transaction form for older iPad/WebKit.
      // A single readwrite transaction owns conflict detection and publication.
      tx = db.transaction('artifacts', 'readwrite');
      done = transactionPromise(tx, () => { transactionSettled = true; });
      if (signalOrNull) {
        const abortListener = () => {
          if (transactionSettled || !tx) return;
          try {
            tx.abort();
            abortedBySignal = true;
            this.metrics.transactionAborts++;
          } catch { recordFallback('backends:catch_L314'); /* transaction already completed */ }
        };
        try {
          signalOrNull.addEventListener('abort', abortListener, { once:true });
        } catch (error) {
          try { tx.abort(); this.metrics.transactionAborts++; } catch { recordFallback('backends:catch_L319'); /* transaction already completed */ }
          await absorbTransactionFailure(done);
          throw error;
        }
        onAbort = abortListener;
        if (signalOrNull.aborted) {
          abortedBySignal = true;
          try { tx.abort(); this.metrics.transactionAborts++; } catch { recordFallback('backends:catch_L326'); }
          await absorbTransactionFailure(done);
          throw abortError(signalOrNull);
        }
      }
      const store = tx.objectStore('artifacts');
      const outcome = await new Promise((resolve, reject) => {
        const getReq = store.get(id);
        getReq.onerror = () => reject(getReq.error || new Error('IndexedDB artifact get failed'));
        getReq.onsuccess = () => {
          try {
            if (signalOrNull?.aborted) {
              abortedBySignal = true;
              try { tx.abort(); this.metrics.transactionAborts++; } catch { recordFallback('backends:catch_L339'); }
              reject(abortError(signalOrNull));
              return;
            }
            const previous = getReq.result;
            if (previous) {
              if (!compatiblePublishedArtifact(previous.record, record, previous.payload, buffer)) {
                try { tx.abort(); this.metrics.transactionAborts++; } catch { recordFallback('backends:catch_L346'); }
                reject(new ArtifactStorageError('artifact-immutable-conflict', `Artifact ${id} is already published with different content`));
                return;
              }
              resolve({ duplicate: true, row: previous });
              return;
            }
            const row = storedRow(record, buffer, { ownPayloadBuffer:true });
            const addReq = store.add(row);
            addReq.onerror = () => reject(addReq.error || new Error('IndexedDB artifact add failed'));
            addReq.onsuccess = () => resolve({ duplicate: false, row });
          } catch (err) {
            try { tx.abort(); this.metrics.transactionAborts++; } catch { recordFallback('backends:catch_L358'); }
            reject(err);
          }
        };
      });
      await done;
      if (outcome.duplicate) {
        this.metrics.duplicatePuts++;
        return { duplicate:true, ...cloneRaw(outcome.row) };
      }
      this.metrics.writes++;
      this.metrics.writeBytes += buffer.byteLength;
      this.metrics.bytesWritten += buffer.byteLength;
      return { duplicate:false, ...cloneRaw(outcome.row) };
    } catch (error) {
      const callerAbort = abortedBySignal;
      if (signalOrNull && onAbort) {
        try { signalOrNull.removeEventListener('abort', onAbort); }
        catch { recordFallback('backends:catch_L376'); /* cleanup must not replace the primary put outcome */ }
        onAbort = null;
      }
      await absorbTransactionFailure(done);
      if (error instanceof ArtifactStorageError) throw error;
      // IndexedDB reports every transaction abort as AbortError. Only the
      // signal handler for this operation can establish caller-cancellation
      // provenance; an unproven abort is a storage failure.
      if (callerAbort) throw abortError(signalOrNull);
      throw storageError(error, 'put');
    } finally {
      if (signalOrNull && onAbort) {
        try { signalOrNull.removeEventListener('abort', onAbort); }
        catch { recordFallback('backends:catch_L389'); /* cleanup must not replace the primary put outcome */ }
      }
    }
  }

  async delete(artifactId) {
    const id = requireArtifactId(artifactId);
    let done = null;
    try {
      const db = await this.#db();
      const tx = db.transaction('artifacts', 'readwrite');
      done = transactionPromise(tx);
      const store = tx.objectStore('artifacts');
      const deleted = await new Promise((resolve, reject) => {
        const keyReq = store.getKey(id);
        keyReq.onerror = () => reject(keyReq.error || new Error('IndexedDB artifact getKey failed'));
        keyReq.onsuccess = () => {
          try {
            if (keyReq.result == null) { resolve(false); return; }
            const delReq = store.delete(id);
            delReq.onerror = () => reject(delReq.error || new Error('IndexedDB artifact delete failed'));
            delReq.onsuccess = () => resolve(true);
          } catch (err) {
            try { tx.abort(); } catch { recordFallback('backends:catch_L412'); }
            reject(err);
          }
        };
      });
      await done;
      if (!deleted) {
        this.metrics.deleteMisses++;
        return false;
      }
      this.metrics.deletes++;
      return true;
    } catch (error) {
      await absorbTransactionFailure(done);
      if (error instanceof ArtifactStorageError) throw error;
      throw storageError(error, 'delete');
    }
  }

  async deleteIfMatches(artifactId, record, payload) {
    const id = requireArtifactId(artifactId);
    const expectedPayload = exactArrayBuffer(payload);
    let done = null;
    try {
      const db = await this.#db();
      const tx = db.transaction('artifacts', 'readwrite');
      done = transactionPromise(tx);
      const store = tx.objectStore('artifacts');
      const deleted = await new Promise((resolve, reject) => {
        const getReq = store.get(id);
        getReq.onerror = () => reject(getReq.error || new Error('IndexedDB artifact get failed'));
        getReq.onsuccess = () => {
          try {
            const previous = getReq.result;
            if (!previous || !sameObservedArtifact(previous.record, record, previous.payload, expectedPayload)) {
              resolve(false);
              return;
            }
            const delReq = store.delete(id);
            delReq.onerror = () => reject(delReq.error || new Error('IndexedDB artifact delete failed'));
            delReq.onsuccess = () => resolve(true);
          } catch (err) {
            try { tx.abort(); } catch { recordFallback('backends:catch_L454'); }
            reject(err);
          }
        };
      });
      await done;
      if (!deleted) return false;
      this.metrics.deletes++;
      return true;
    } catch (error) {
      await absorbTransactionFailure(done);
      if (error instanceof ArtifactStorageError) throw error;
      throw storageError(error, 'delete-if-match');
    }
  }

  async has(artifactId) {
    this.metrics.hasChecks++;
    let done = null;
    try {
      const db = await this.#db();
      const tx = db.transaction('artifacts', 'readonly');
      done = transactionPromise(tx);
      const value = await requestPromise(tx.objectStore('artifacts').getKey(requireArtifactId(artifactId)));
      await done;
      return value != null;
    } catch (error) {
      await absorbTransactionFailure(done);
      if (error instanceof ArtifactStorageError) throw error;
      throw storageError(error, 'has');
    }
  }

  async close() {
    if (!this.dbPromise) return;
    const promise = this.dbPromise;
    try { (await promise).close(); }
    finally { if (this.dbPromise === promise) this.dbPromise = null; }
  }

  stats() { return Object.freeze({ ...this.metrics }); }
}

export function detectArtifactPersistenceCapabilities({ indexedDB = globalThis.indexedDB, navigator = globalThis.navigator } = {}) {
  return Object.freeze({
    indexedDB:!!indexedDB?.open,
    opfs:typeof navigator?.storage?.getDirectory === 'function',
  });
}

export function createArtifactBackend(options = {}) {
  const capabilities = detectArtifactPersistenceCapabilities(options);
  if (capabilities.indexedDB) return new IndexedDbArtifactBackend(options);
  if (options.allowMemoryFallback === false) {
    throw new ArtifactUnsupportedError('artifact-persistence-unsupported', 'No persistent artifact backend is available');
  }
  return new MemoryArtifactBackend({ entries:options.memoryEntries, reason:'persistent-storage-unavailable' });
}
