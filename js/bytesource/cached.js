import { ByteSource, asByteSource, DEFAULT_MAX_READ_LENGTH, nonNegativeBigInt } from '../binary/source.js';

export class ByteSourceCancelledError extends Error {
  constructor(message = 'ByteSource read was cancelled') {
    super(message);
    this.name = 'ByteSourceCancelledError';
    this.code = 'BYTE_SOURCE_CANCELLED';
  }
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw new ByteSourceCancelledError();
}

export class CachedByteSource extends ByteSource {
  #pageCharge;
  #otherCharges;

  constructor(input, options = {}) {
    const source = asByteSource(input, options.source || {});
    super(source.size, { maxReadLength: options.maxReadLength ?? source.maxReadLength });
    this.source = source;
    this.pageSize = options.pageSize ?? 256 * 1024;
    this.maxCachedBytes = options.maxCachedBytes ?? 8 * 1024 * 1024;
    if (!Number.isSafeInteger(this.pageSize) || this.pageSize <= 0) throw new TypeError('pageSize must be a positive safe integer');
    if (this.pageSize > source.maxReadLength) throw new RangeError('pageSize must not exceed source maxReadLength');
    if (!Number.isSafeInteger(this.maxCachedBytes) || this.maxCachedBytes < this.pageSize) throw new TypeError('maxCachedBytes must be at least one page');
    this.cache = new Map();
    this.inflight = new Map();
    this.cachedBytes = 0;
    this.generation = 0;
    this.stats = { requests: 0, hits: 0, misses: 0, backendBytesRead: 0, largestRead: 0 };
  }

  async read(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    throwIfCancelled(options.signal);
    this.stats.requests++;
    this.stats.largestRead = Math.max(this.stats.largestRead, range.length);
    if (range.length === 0) return new Uint8Array(0);

    // A caller opting into abnormally large results keeps allocation failure
    // before backend I/O, as before. The normal bounded range can wait.
    let out = range.length > DEFAULT_MAX_READ_LENGTH ? new Uint8Array(range.length) : null;
    let done = 0;
    // Common file offsets fit exact Number arithmetic; keep arbitrary-size
    // offsets on the BigInt path without narrowing them.
    const small = range.offset <= 0xffff_ffffn && range.length <= 0xffff_ffff;
    const start = small ? Number(range.offset) : range.offset;
    while (done < range.length) {
      throwIfCancelled(options.signal);
      // REG-CACHE-GEOMETRY: clear()+reconfiguration during an await changes
      // page indices, not the absolute position of the next requested byte.
      let pageIndex, pageOffset;
      if (typeof start === 'number') {
        const absolute = start + done;
        const span = this.pageSize;
        pageIndex = Math.floor(absolute / span);
        pageOffset = absolute % span;
      } else {
        const absolute = start + BigInt(done);
        const span = BigInt(this.pageSize);
        pageIndex = absolute / span;
        pageOffset = Number(absolute % span);
      }
      // REG-CACHE-PAGE-EXTENT: a live view may grow during this await.
      // Its appended bytes are not the next logical page (cached-cancellation-lifecycle).
      const want = Math.min(this.pageSize - pageOffset, range.length - done);
      const page = await this.#page(pageIndex, pageOffset + want, options.signal);
      throwIfCancelled(options.signal);
      const take = Math.min(page.length - pageOffset, want);
      // REG-CACHE-WAIT-ALLOCATION: waiters on one slow page should not
      // each pin a full private result before any bytes are available.
      if (take <= 0) break;
      if (!out && (take === range.length || take < want)) {
        return new Uint8Array(page.subarray(pageOffset, pageOffset + take));
      }
      out ??= new Uint8Array(range.length);
      out.set(page.subarray(pageOffset, pageOffset + take), done);
      done += take;
      if (take < want) break;
    }
    if (done === range.length) return out;
    // REG-CACHE-SHORT-RESULT: a detached page can leave 0 or a few KiB of a
    // multi-MiB read. Don't pin an empty buffer's unused capacity. For
    // partial output, only copy when at least as many bytes are released.
    if (done === 0) return new Uint8Array(0);
    return done <= range.length - done ? out.slice(0, done) : out.subarray(0, done);
  }

  async readExactly(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    const bytes = await this.read(range.offset, range.length, options);
    if (bytes.byteLength !== range.length) throw new Error(`truncated cached read: expected ${range.length}, received ${bytes.byteLength}`);
    return bytes;
  }

  #page(pageIndex, neededEnd, signal) {
    throwIfCancelled(signal);
    const key = pageIndex.toString();
    const cached = this.cache.get(key);
    if (cached && cached.byteLength >= neededEnd) {
      this.stats.hits++;
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }

    if (cached) this.#drop(key);
    return this.#loadPage(pageIndex, key, signal);
  }

  #loadPage(pageIndex, key, signal) {
    this.stats.misses++;
    let entry = this.inflight.get(key);
    if (!entry) {
      const offset = BigInt(pageIndex) * BigInt(this.pageSize);
      const remaining = this.size - offset;
      const length = Number(remaining < BigInt(this.pageSize) ? remaining : BigInt(this.pageSize));
      const generation = this.generation;
      entry = {
        controller: new AbortController(),
        waiters: 0,
        settled: false,
        discard: false,
        promise: null,
      };
      entry.promise = (async () => {
        const bytes = await this.source.readExactly(offset, length, { signal: entry.controller.signal });
        const received = Math.min(length, bytes.byteLength);
        this.stats.backendBytesRead += received;
        if (!entry.discard && generation === this.generation && received === length) this.#remember(key, bytes, length);
        return bytes;
      })().finally(() => {
        entry.settled = true;
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
      });
      entry.promise.catch(() => {});
      this.inflight.set(key, entry);
    }

    return this.#waitForPage(key, entry, signal);
  }

  #waitForPage(key, entry, signal) {
    throwIfCancelled(signal);
    entry.waiters++;
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters !== 0 || entry.settled || entry.discard) return;
      entry.discard = true;
      if (this.inflight.get(key) === entry) this.inflight.delete(key);
      entry.controller.abort();
    };

    if (!signal) {
      return entry.promise.finally(detach);
    }

    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = (fn, value) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener?.('abort', onAbort);
        detach();
        fn(value);
      };
      const onAbort = () => finish(reject, new ByteSourceCancelledError());
      try {
        signal.addEventListener?.('abort', onAbort, { once: true });
      } catch (error) {
        finish(reject, error);
        return;
      }
      if (signal.aborted) {
        onAbort();
        return;
      }
      entry.promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
    });
  }

  #remember(key, bytes, length) {
    if (this.cache.has(key)) this.#drop(key);
    if (!this.cache.size) this.#pageCharge = this.pageSize;
    this.cache.set(key, bytes);
    // Fixed geometry needs no per-page metadata except the final partial
    // page. Remember any atypical charge at admission, not after a resize.
    if (length !== this.#pageCharge) (this.#otherCharges ??= new Map()).set(key, length);
    this.cachedBytes += length;
    while (this.cachedBytes > this.maxCachedBytes && this.cache.size) {
      this.#drop(this.cache.keys().next().value);
    }
  }

  #drop(key) {
    // REG-CACHE-PAGE-EXTENT: transfer/resize can change a borrowed view's
    // live length, not the logical charge recorded on admission.
    if (!this.cache.delete(key)) return;
    const charge = this.#otherCharges?.get(key);
    this.cachedBytes -= charge ?? this.#pageCharge;
    if (charge !== undefined) {
      this.#otherCharges.delete(key);
      if (!this.#otherCharges.size) this.#otherCharges = null;
    }
  }

  clear() {
    this.generation++;
    for (const entry of this.inflight.values()) {
      entry.discard = true;
      entry.controller.abort();
    }
    this.cache.clear();
    this.#otherCharges = null;
    this.inflight.clear();
    this.cachedBytes = 0;
  }

  memoryStats() {
    return {
      bytesCached: this.cachedBytes,
      chunksCached: this.cache.size,
      pendingReads: this.inflight.size,
      ...this.stats,
    };
  }
}

export class InstrumentedByteSource extends ByteSource {
  constructor(input) {
    const source = asByteSource(input);
    super(source.size, { maxReadLength: source.maxReadLength });
    this.source = source;
    this.reads = [];
  }

  async read(offset, length, options = {}) {
    const range = this.validateRange(offset, length);
    this.reads.push({ offset: nonNegativeBigInt(range.offset), length: range.length });
    return this.source.readExactly(range.offset, range.length, options);
  }

  metrics() {
    let totalRequested = 0;
    let largestSingleRead = 0;
    let peakRequestedRange = 0n;
    for (const read of this.reads) {
      totalRequested += read.length;
      largestSingleRead = Math.max(largestSingleRead, read.length);
      const end = read.offset + BigInt(read.length);
      if (end > peakRequestedRange) peakRequestedRange = end;
    }
    return { reads: this.reads.length, totalRequested, largestSingleRead, peakRequestedRange: peakRequestedRange.toString() };
  }
}
