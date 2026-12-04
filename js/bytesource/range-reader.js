// @ts-check
/**
 * WO-5 Unified RangeReader (L2 / L7).
 *
 * Single bounded-memory range-reading abstraction across:
 *   - Browser File / Blob (`Blob.slice(start, end).arrayBuffer()`, bounded concurrency for Safari)
 *   - Node `fs/promises` FileHandle (`fh.read(...)`)
 *   - In-memory `Uint8Array` (zero-copy for tests and already-bounded buffers)
 *   - Existing `ByteSource` instances (bridge without duplicating cache layers)
 *
 * Design invariants:
 *   - `size` is a safe JS Number (<= Number.MAX_SAFE_INTEGER = 2^53 - 1).
 *   - All range/bounds violations raise `RangeReaderError` (extends `RangeError`) with a
 *     machine-readable `.reason` string (`out-of-range`, `invalid-range`, `size-exceeds-safe-integer`,
 *     `budget-exhausted`, `aborted`, `truncated-read`).
 *   - `view(offset, length)` is strictly synchronous and returns `null` when any byte is not
 *     resident in cache — callers must never silently substitute empty data.
 *   - LRU page cache is strictly bounded by `maxCachedBytes` (default 64 MiB; iPad preset 32 MiB).
 *   - Never makes stopping decisions from wall-clock time; respects `AbortSignal` and `WorkBudget`.
 */

import { ByteSource, ByteSourceError, ByteSourceRangeError } from '../binary/source.js';
import { recordFallback } from '../core/wasm-telemetry.js';

export const DEFAULT_PAGE_SIZE = 64 * 1024;             // 64 KiB
export const MAX_CONTIGUOUS_PAGE_SIZE = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_MAX_CACHED_BYTES = 64 * 1024 * 1024; // 64 MiB
export const IPAD_MAX_CACHED_BYTES = 32 * 1024 * 1024;    // 32 MiB
export const DEFAULT_MAX_CONCURRENCY = 4;                 // Safari Blob.slice safety limit
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export class RangeReaderError extends RangeError {
  constructor(message, reason, details = {}) {
    super(message);
    this.name = 'RangeReaderError';
    this.reason = String(reason || 'range-error');
    this.code = `RANGE_READER_${this.reason.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
    if (details.offset !== undefined) this.offset = details.offset;
    if (details.length !== undefined) this.length = details.length;
    if (details.size !== undefined) this.size = details.size;
  }
}

export function normalizeSafeOffset(value, label = 'offset') {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeReaderError(`${label} must be non-negative`, 'invalid-range', { offset: value });
    }
    if (value > MAX_SAFE_BIGINT) {
      recordFallback('range_reader:size-limit');
      throw new RangeReaderError(`${label} exceeds 2^53 - 1 safe integer limit`, 'size-exceeds-safe-integer', { offset: value });
    }
    return Number(value);
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > Number.MAX_SAFE_INTEGER) {
    recordFallback('range_reader:size-limit');
    throw new RangeReaderError(`${label} exceeds 2^53 - 1 safe integer limit`, 'size-exceeds-safe-integer', { offset: value });
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeReaderError(`${label} must be a non-negative safe integer`, 'invalid-range', { offset: value });
  }
  return value;
}

function normalizeSafeSize(value) {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeReaderError('size must be non-negative', 'invalid-range', { size: value });
    }
    if (value > MAX_SAFE_BIGINT) {
      recordFallback('range_reader:size-limit');
      throw new RangeReaderError('file size exceeds 2^53 - 1 safe integer limit', 'size-exceeds-safe-integer', { size: value });
    }
    return Number(value);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(value)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > Number.MAX_SAFE_INTEGER) {
      recordFallback('range_reader:size-limit');
      throw new RangeReaderError('file size exceeds 2^53 - 1 safe integer limit', 'size-exceeds-safe-integer', { size: value });
    }
    throw new RangeReaderError('size must be a non-negative safe integer', 'invalid-range', { size: value });
  }
  return value;
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const err = new RangeReaderError('RangeReader operation was aborted', 'aborted');
  err.cause = signal.reason;
  throw err;
}

// WorkBudget cancellation is authoritative even if the read is served by
// cache or joins an existing producer and therefore spends no new units.
function bindReadSignal(signal, budget) {
  const budgetSignal = budget?.signal;
  if (!budgetSignal || budgetSignal === signal) return { signal, dispose() {} };
  if (!signal) return { signal: budgetSignal, dispose() {} };
  const controller = new AbortController();
  const onSignal = () => controller.abort(signal.reason);
  const onBudget = () => controller.abort(budgetSignal.reason);
  const dispose = () => {
    signal.removeEventListener('abort', onSignal);
    budgetSignal.removeEventListener('abort', onBudget);
  };
  if (signal.aborted) onSignal();
  else if (budgetSignal.aborted) onBudget();
  else {
    signal.addEventListener('abort', onSignal, { once: true });
    budgetSignal.addEventListener('abort', onBudget, { once: true });
    if (signal.aborted) onSignal();
    else if (budgetSignal.aborted) onBudget();
  }
  return { signal: controller.signal, dispose };
}

function spendBudget(budget, units = 1) {
  if (!budget || typeof budget.spend !== 'function') return;
  const ok = budget.spend(units);
  if (ok === false || (ok !== true && budget.exhausted)) {
    recordFallback('range_reader:budget-exhausted');
    throw new RangeReaderError('RangeReader work budget exhausted', 'budget-exhausted');
  }
}

class ConcurrencyLimiter {
  constructor(limit) {
    this.limit = Math.max(1, limit | 0);
    this.active = 0;
    this.queue = [];
  }

  async run(fn, signal) {
    throwIfAborted(signal);
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise((resolve, reject) => {
        const entry = { resolve, reject, signal, onAbort: null };
        if (signal) {
          entry.onAbort = () => {
            const idx = this.queue.indexOf(entry);
            if (idx >= 0) this.queue.splice(idx, 1);
            const err = new RangeReaderError('RangeReader operation was aborted', 'aborted');
            err.cause = signal.reason;
            reject(err);
          };
          signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        this.queue.push(entry);
      });
    }
    try {
      throwIfAborted(signal);
      return await fn();
    } finally {
      if (this.queue.length > 0) {
        const next = this.queue.shift();
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
        next.resolve();
      } else {
        this.active--;
      }
    }
  }
}

export class RangeReader {
  /**
   * @param {{ size: number|bigint, readRaw: (offset: number, length: number, signal?: AbortSignal) => Promise<Uint8Array>, directBytes?: Uint8Array, close?: () => Promise<void>|void }} backend
   * @param {{ pageSize?: number, maxPageSize?: number, maxCachedBytes?: number, maxConcurrency?: number }} [opts]
   */
  constructor(backend, opts = {}) {
    if (!backend || typeof backend.readRaw !== 'function') {
      throw new TypeError('RangeReader requires a backend with readRaw(offset, length, signal)');
    }
    this._size = normalizeSafeSize(backend.size);
    this._readRaw = backend.readRaw;
    this._directBytes = backend.directBytes instanceof Uint8Array ? backend.directBytes : null;
    this._closeBackend = typeof backend.close === 'function' ? backend.close : null;

    const pageSize = opts.pageSize ?? DEFAULT_PAGE_SIZE;
    const maxPageSize = opts.maxPageSize ?? MAX_CONTIGUOUS_PAGE_SIZE;
    const maxCachedBytes = opts.maxCachedBytes ?? DEFAULT_MAX_CACHED_BYTES;
    const maxConcurrency = opts.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;

    if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
      throw new RangeReaderError('pageSize must be a positive safe integer', 'invalid-range');
    }
    if (!Number.isSafeInteger(maxPageSize) || maxPageSize < pageSize) {
      throw new RangeReaderError('maxPageSize must be >= pageSize', 'invalid-range');
    }
    if (!Number.isSafeInteger(maxCachedBytes) || maxCachedBytes < pageSize) {
      throw new RangeReaderError('maxCachedBytes must be >= pageSize', 'invalid-range');
    }

    this.pageSize = pageSize;
    this.maxPageSize = maxPageSize;
    this.maxCachedBytes = maxCachedBytes;
    this.maxConcurrency = Math.max(1, Number(maxConcurrency) | 0);
    this._limiter = new ConcurrencyLimiter(this.maxConcurrency);

    // Map<pageIndex: number, Uint8Array> in LRU order (oldest first, newest last)
    this._cache = new Map();
    this._inflight = new Map();
    this._cachedBytes = 0;
    this._generation = 0;
    this._stats = {
      reads: 0,
      bytesRead: 0,
      cacheHits: 0,
      cacheMisses: 0,
      evictions: 0,
    };
  }

  static fromBlob(blob, opts = {}) {
    if (!blob || typeof blob.slice !== 'function') {
      throw new TypeError('RangeReader.fromBlob requires a Blob or File with slice()');
    }
    const size = normalizeSafeSize(blob.size);
    return new RangeReader({
      size,
      readRaw: async (offset, length, signal) => {
        throwIfAborted(signal);
        const part = blob.slice(offset, offset + length);
        const buf = await part.arrayBuffer();
        throwIfAborted(signal);
        const bytes = new Uint8Array(buf);
        if (bytes.byteLength !== length) {
          throw new RangeReaderError(
            `truncated blob read at ${offset}: expected ${length}, got ${bytes.byteLength}`,
            'truncated-read',
            { offset, length, size }
          );
        }
        return bytes;
      },
    }, opts);
  }

  static fromFileHandle(fh, size, opts = {}) {
    if (!fh || typeof fh.read !== 'function') {
      throw new TypeError('RangeReader.fromFileHandle requires a Node FileHandle with read()');
    }
    const safeSize = normalizeSafeSize(size);
    return new RangeReader({
      size: safeSize,
      readRaw: async (offset, length, signal) => {
        throwIfAborted(signal);
        const out = new Uint8Array(length);
        let done = 0;
        while (done < length) {
          throwIfAborted(signal);
          const { bytesRead } = await fh.read(out, done, length - done, offset + done);
          throwIfAborted(signal);
          if (!bytesRead) break;
          done += bytesRead;
        }
        if (done !== length) {
          throw new RangeReaderError(
            `truncated file read at ${offset}: expected ${length}, got ${done}`,
            'truncated-read',
            { offset, length, size: safeSize }
          );
        }
        return out;
      },
      close: opts.ownsHandle ? () => fh.close() : null,
    }, opts);
  }

  static fromBytes(u8, opts = {}) {
    let bytes;
    if (u8 instanceof Uint8Array) {
      bytes = u8;
    } else if (u8 instanceof ArrayBuffer) {
      bytes = new Uint8Array(u8);
    } else if (ArrayBuffer.isView(u8)) {
      bytes = new Uint8Array(u8.buffer, u8.byteOffset, u8.byteLength);
    } else {
      throw new TypeError('RangeReader.fromBytes requires a Uint8Array, ArrayBuffer, or ArrayBufferView');
    }
    return new RangeReader({
      size: bytes.byteLength,
      directBytes: bytes,
      readRaw: async (offset, length) => bytes.subarray(offset, offset + length),
    }, opts);
  }

  static fromByteSource(byteSource, opts = {}) {
    if (!byteSource || typeof byteSource.read !== 'function') {
      throw new TypeError('RangeReader.fromByteSource requires a ByteSource with read()');
    }
    const safeSize = normalizeSafeSize(byteSource.size);
    return new RangeReader({
      size: safeSize,
      readRaw: async (offset, length, signal) => {
        throwIfAborted(signal);
        const res = typeof byteSource.readExactly === 'function'
          ? await byteSource.readExactly(BigInt(offset), length, { signal })
          : await byteSource.read(BigInt(offset), length, { signal });
        throwIfAborted(signal);
        if (res.byteLength !== length) {
          throw new RangeReaderError(
            `truncated ByteSource read at ${offset}: expected ${length}, got ${res.byteLength}`,
            'truncated-read',
            { offset, length, size: safeSize }
          );
        }
        return res;
      },
      close: opts.ownsSource && typeof byteSource.close === 'function' ? () => byteSource.close() : null,
    }, opts);
  }

  static fromAny(input, opts = {}) {
    if (input instanceof RangeReader) return input;
    if (input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input)) {
      return RangeReader.fromBytes(input, opts);
    }
    if (input && typeof input.slice === 'function' && typeof input.size === 'number') {
      return RangeReader.fromBlob(input, opts);
    }
    if (input && typeof input.read === 'function' && (typeof input.size === 'bigint' || typeof input.size === 'number')) {
      return RangeReader.fromByteSource(input, opts);
    }
    throw new TypeError('Unsupported input for RangeReader.fromAny');
  }

  get size() {
    return this._size;
  }

  _validateRange(offset, length) {
    const off = normalizeSafeOffset(offset, 'offset');
    const len = normalizeSafeOffset(length, 'length');
    if (off > this._size || len > this._size - off) {
      throw new RangeReaderError(
        `read [${off}, ${off + len}) outside source size ${this._size}`,
        'out-of-range',
        { offset: off, length: len, size: this._size }
      );
    }
    return { offset: off, length: len };
  }

  _touchPage(pageIndex, bytes) {
    if (this._cache.has(pageIndex)) {
      this._cache.delete(pageIndex);
      this._cache.set(pageIndex, bytes);
    }
  }

  _storePage(pageIndex, bytes) {
    const existing = this._cache.get(pageIndex);
    if (existing) {
      this._cachedBytes -= existing.byteLength;
      this._cache.delete(pageIndex);
    }
    const needed = bytes.byteLength;
    while (this._cachedBytes + needed > this.maxCachedBytes && this._cache.size > 0) {
      const oldestKey = this._cache.keys().next().value;
      const oldestVal = this._cache.get(oldestKey);
      this._cache.delete(oldestKey);
      this._cachedBytes -= oldestVal.byteLength;
      this._stats.evictions++;
    }
    if (needed <= this.maxCachedBytes) {
      this._cache.set(pageIndex, bytes);
      this._cachedBytes += needed;
    }
  }

  /** @param {any} pageIndex @param {any} [opts] */
  async _getPage(pageIndex, { signal, budget } = /** @type {any} */ ({})) {
    throwIfAborted(signal);
    const cached = this._cache.get(pageIndex);
    if (cached) {
      this._stats.cacheHits++;
      this._touchPage(pageIndex, cached);
      return cached;
    }

    this._stats.cacheMisses++;
    let entry = this._inflight.get(pageIndex);
    // A cancelled producer cannot serve a new waiter while its I/O unwinds.
    if (entry?.controller.signal.aborted) {
      this._inflight.delete(pageIndex);
      entry = null;
    }
    if (!entry) {
      spendBudget(budget, 1);
      const offset = pageIndex * this.pageSize;
      const length = Math.min(this.pageSize, this._size - offset);
      const gen = this._generation;
      const controller = new AbortController();
      const created = { promise: null, controller, waiters: 0 };
      created.promise = this._limiter.run(async () => {
        const bytes = await this._readRaw(offset, length, controller.signal);
        throwIfAborted(controller.signal);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
          throw new RangeReaderError(`truncated page read at ${offset}: expected ${length}, got ${bytes?.byteLength}`, 'truncated-read', { offset, length, size: this._size });
        }
        this._stats.bytesRead += bytes.byteLength;
        if (gen !== this._generation) throw new RangeReaderError('RangeReader was cleared during read', 'aborted');
        // A subarray can retain a much larger backing allocation than its
        // visible byteLength. Cache only page-sized allocations.
        const page = bytes.buffer.byteLength === bytes.byteLength ? bytes : new Uint8Array(bytes);
        this._storePage(pageIndex, page);
        return page;
      }, controller.signal).finally(() => {
        if (this._inflight.get(pageIndex) === created) {
          this._inflight.delete(pageIndex);
        }
      });
      // Prevent unhandled rejection if all callers abort before settling
      created.promise.catch(() => { /* handled by awaiting callers */ });
      this._inflight.set(pageIndex, created);
      entry = created;
    }

    entry.waiters++;
    let released = false;
    const releaseWaiter = (shouldAbortDownstream, reason) => {
      if (released) return;
      released = true;
      entry.waiters--;
      if (shouldAbortDownstream && entry.waiters === 0) {
        entry.controller.abort(reason);
      }
    };

    if (!signal) {
      try {
        return await entry.promise;
      } finally {
        releaseWaiter(false);
      }
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        releaseWaiter(true, signal.reason);
        const err = new RangeReaderError('RangeReader operation was aborted', 'aborted');
        err.cause = signal.reason;
        reject(err);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
      entry.promise.then(
        (page) => {
          if (settled) return;
          settled = true;
          cleanup();
          releaseWaiter(false);
          if (signal.aborted) {
            const err = new RangeReaderError('RangeReader operation was aborted', 'aborted');
            err.cause = signal.reason;
            reject(err);
            return;
          }
          resolve(page);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          releaseWaiter(false);
          reject(err);
        }
      );
    });
  }

  /**
   * Read `[offset, offset + length)` asynchronously.
   * For `fromBytes`, returns a zero-copy subarray view.
   * For paged sources, returns a subarray view when contained within a single page,
   * or a stitched `Uint8Array` across shared pages, with bounded parallel I/O.
   */
  async read(offset, length, { signal, budget } = /** @type {any} */ ({})) {
    const binding = bindReadSignal(signal, budget);
    try {
      return await this._read(offset, length, { signal: binding.signal, budget });
    } finally {
      binding.dispose();
    }
  }

  async _read(offset, length, { signal, budget }) {
    const { offset: off, length: len } = this._validateRange(offset, length);
    throwIfAborted(signal);
    this._stats.reads++;
    if (len === 0) return new Uint8Array(0);

    if (this._directBytes) {
      spendBudget(budget, 1);
      this._stats.cacheHits++;
      return this._directBytes.subarray(off, off + len);
    }

    const firstPage = Math.floor(off / this.pageSize);
    const lastPage = Math.floor((off + len - 1) / this.pageSize);

    if (firstPage === lastPage) {
      const generation = this._generation;
      const page = await this._getPage(firstPage, { signal, budget });
      throwIfAborted(signal);
      if (generation !== this._generation) throw new RangeReaderError('RangeReader was cleared during read', 'aborted');
      const pageOff = off - firstPage * this.pageSize;
      return page.subarray(pageOff, pageOff + len);
    }

    // Every page goes through the same inflight table, including large reads.
    // Bound each batch so a long range cannot enqueue millions of pending reads.
    const out = new Uint8Array(len);
    let done = 0;
    const generation = this._generation;
    for (let p = firstPage; p <= lastPage;) {
      throwIfAborted(signal);
      if (generation !== this._generation) throw new RangeReaderError('RangeReader was cleared during read', 'aborted');
      const count = Math.min(this.maxConcurrency, lastPage - p + 1);
      const pages = await Promise.all(Array.from({ length: count }, (_, i) => this._getPage(p + i, { signal, budget })));
      throwIfAborted(signal);
      if (generation !== this._generation) throw new RangeReaderError('RangeReader was cleared during read', 'aborted');
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        const pageOff = p + i === firstPage ? off - firstPage * this.pageSize : 0;
        const take = Math.min(page.byteLength - pageOff, len - done);
        out.set(page.subarray(pageOff, pageOff + take), done);
        done += take;
      }
      p += count;
    }
    return out;
  }

  /**
   * Non-throwing variant returning `{ ok: true, bytes } | { ok: false, reason, error }`.
   */
  async tryRead(offset, length, opts = {}) {
    try {
      const bytes = await this.read(offset, length, opts);
      return { ok: true, bytes };
    } catch (error) {
      const reason = error instanceof RangeReaderError ? error.reason : 'read-error';
      return { ok: false, reason, error };
    }
  }

  /**
   * Synchronous cache lookup. Returns a `Uint8Array` if all requested bytes are already
   * resident in cache (or direct backing), or `null` if any page is missing or out-of-range.
   */
  view(offset, length) {
    let off, len;
    try {
      ({ offset: off, length: len } = this._validateRange(offset, length));
    } catch {
      return null;
    }
    if (len === 0) return new Uint8Array(0);
    if (this._directBytes) {
      this._stats.cacheHits++;
      return this._directBytes.subarray(off, off + len);
    }

    const firstPage = Math.floor(off / this.pageSize);
    const lastPage = Math.floor((off + len - 1) / this.pageSize);

    if (firstPage === lastPage) {
      const page = this._cache.get(firstPage);
      if (!page) return null;
      this._stats.cacheHits++;
      this._touchPage(firstPage, page);
      const pageOff = off - firstPage * this.pageSize;
      return page.subarray(pageOff, pageOff + len);
    }

    for (let p = firstPage; p <= lastPage; p++) {
      if (!this._cache.has(p)) return null;
    }
    const out = new Uint8Array(len);
    let done = 0;
    for (let p = firstPage; p <= lastPage; p++) {
      const page = this._cache.get(p);
      this._touchPage(p, page);
      const pageOff = p === firstPage ? off - firstPage * this.pageSize : 0;
      const take = Math.min(page.byteLength - pageOff, len - done);
      out.set(page.subarray(pageOff, pageOff + take), done);
      done += take;
    }
    this._stats.cacheHits++;
    return out;
  }

  async readU32LE(offset, opts = {}) {
    const b = await this.read(offset, 4, opts);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }

  async readU64LE(offset, opts = {}) {
    const b = await this.read(offset, 8, opts);
    const lo = BigInt((b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0);
    const hi = BigInt((b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0);
    return lo | (hi << 32n);
  }

  async readCString(offset, maxLen = 4096, opts = {}) {
    const off = normalizeSafeOffset(offset, 'offset');
    const cap = normalizeSafeOffset(maxLen, 'maxLen');
    if (off >= this._size) {
      throw new RangeReaderError(`c-string offset ${off} outside source size ${this._size}`, 'out-of-range', {
        offset: off,
        length: 1,
        size: this._size,
      });
    }
    const limit = Math.min(cap, this._size - off);
    if (limit === 0) return '';
    const step = Math.min(256, limit);
    const chunks = [];
    let readTotal = 0;
    while (readTotal < limit) {
      const take = Math.min(readTotal === 0 ? step : Math.min(4096, limit - readTotal), limit - readTotal);
      const slice = await this.read(off + readTotal, take, opts);
      const nul = slice.indexOf(0);
      if (nul >= 0) {
        if (nul > 0) chunks.push(slice.subarray(0, nul));
        break;
      }
      chunks.push(slice);
      readTotal += slice.byteLength;
    }
    if (chunks.length === 0) return '';
    let combined;
    if (chunks.length === 1) {
      combined = chunks[0];
    } else {
      let total = 0;
      for (const c of chunks) total += c.byteLength;
      combined = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) { combined.set(c, pos); pos += c.byteLength; }
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(combined);
  }

  /**
   * Prefetch an array of `{ offset, length }` ranges into the LRU cache
   * in bounded batches (respecting `maxConcurrency`, `signal`, and `budget`).
   */
  async prefetch(ranges, opts = {}) {
    const binding = bindReadSignal(opts.signal, opts.budget);
    try {
      return await this._prefetch(ranges, { ...opts, signal: binding.signal });
    } finally {
      binding.dispose();
    }
  }

  async _prefetch(ranges, opts) {
    throwIfAborted(opts.signal);
    if (!Array.isArray(ranges) || ranges.length === 0) return;
    const normalized = [];
    for (const r of ranges) {
      if (!r) continue;
      const off = normalizeSafeOffset(r.offset ?? 0, 'offset');
      const len = normalizeSafeOffset(r.length ?? 0, 'length');
      if (len === 0 || off >= this._size) continue;
      const clamped = Math.min(len, this._size - off);
      if (clamped > 0) normalized.push({ offset: off, length: clamped });
    }
    normalized.sort((a, b) => a.offset - b.offset);
    // Coalesce adjacent/overlapping ranges up to maxPageSize
    const merged = [];
    for (const r of normalized) {
      const prev = merged[merged.length - 1];
      if (prev && r.offset <= prev.offset + prev.length + this.pageSize &&
          (Math.max(prev.offset + prev.length, r.offset + r.length) - prev.offset) <= this.maxPageSize) {
        prev.length = Math.max(prev.offset + prev.length, r.offset + r.length) - prev.offset;
      } else {
        merged.push({ ...r });
      }
    }
    if (this._directBytes) {
      for (const r of merged) {
        throwIfAborted(opts.signal);
        spendBudget(opts.budget, 1);
        this._stats.reads++;
        this._stats.cacheHits++;
      }
      return;
    }
    const generation = this._generation;
    // Prefetch populates pages only; never allocate an output buffer proportional
    // to the requested range or enqueue an unbounded number of page promises.
    for (const r of merged) {
      const last = Math.floor((r.offset + r.length - 1) / this.pageSize);
      for (let p = Math.floor(r.offset / this.pageSize); p <= last;) {
        throwIfAborted(opts.signal);
        if (generation !== this._generation) throw new RangeReaderError('RangeReader was cleared during prefetch', 'aborted');
        const count = Math.min(this.maxConcurrency, last - p + 1);
        await Promise.all(Array.from({ length: count }, (_, i) => this._getPage(p + i, opts)));
        throwIfAborted(opts.signal);
        if (generation !== this._generation) throw new RangeReaderError('RangeReader was cleared during prefetch', 'aborted');
        p += count;
      }
    }
  }

  stats() {
    return {
      reads: this._stats.reads,
      bytesRead: this._stats.bytesRead,
      cacheHits: this._stats.cacheHits,
      cacheMisses: this._stats.cacheMisses,
      cachedBytes: this._cachedBytes,
      evictions: this._stats.evictions,
      pageSize: this.pageSize,
      maxCachedBytes: this.maxCachedBytes,
    };
  }

  clear() {
    this._generation++;
    this._cache.clear();
    const entries = [...this._inflight.values()];
    this._inflight.clear();
    for (const entry of entries) entry.controller.abort('range-reader-cleared');
    this._cachedBytes = 0;
  }

  async close() {
    this.clear();
    if (this._closeBackend) {
      await this._closeBackend();
    }
  }

  /**
   * Adapt this RangeReader into a `ByteSource` sharing the same LRU cache.
   */
  toByteSource({ maxReadLength = 16 * 1024 * 1024 } = {}) {
    const reader = this;
    return new class RangeReaderByteSource extends ByteSource {
      constructor() {
        super(BigInt(reader.size), { maxReadLength });
        this.rangeReader = reader;
      }
      async read(offset, length, options = {}) {
        const range = this.validateRange(offset, length);
        try {
          return await reader.read(Number(range.offset), range.length, options);
        } catch (err) {
          if (err instanceof RangeReaderError && err.reason === 'aborted') {
            if (options?.signal?.reason !== undefined) throw options.signal.reason;
            if (err.cause !== undefined) throw err.cause;
            const abortErr = typeof DOMException === 'function'
              ? new DOMException('ByteSource read was aborted', 'AbortError')
              : Object.assign(new Error('ByteSource read was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
            throw abortErr;
          }
          if (err instanceof RangeReaderError && err.reason === 'out-of-range') {
            throw new ByteSourceRangeError(err.message, { offset: range.offset, length: BigInt(range.length), size: this.size });
          }
          if (err instanceof RangeReaderError) {
            throw new ByteSourceError(err.message, err.code);
          }
          throw err;
        }
      }
      memoryStats() {
        const s = reader.stats();
        return { bytesCached: s.cachedBytes, ...s };
      }
      clear() { reader.clear(); }
      async close() { await reader.close(); }
    }();
  }
}
