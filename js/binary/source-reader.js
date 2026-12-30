import { BinaryReadError } from './reader.js';
import { ByteSourceLimitError, nonNegativeBigInt, safeNumber } from './source.js';

export class SourceRangeMissingError extends BinaryReadError {
  constructor(offset, length, prefetch = false) {
    super(`source range is not cached (${length} bytes)`, offset);
    this.name = 'SourceRangeMissingError';
    this.code = 'BINARY_SOURCE_RANGE_MISSING';
    this.offset = BigInt(offset);
    this.length = BigInt(length);
    this.prefetch = prefetch;
  }
}

function throwIfSourceAborted(signal) {
  if (!signal?.aborted) return;
  const cancelled = new Error('binary metadata read aborted');
  cancelled.name = 'AbortError';
  cancelled.code = 'BYTE_SOURCE_CANCELLED';
  cancelled.reason = signal.reason;
  throw cancelled;
}

const EMPTY_DATA_VIEW = new DataView(new ArrayBuffer(0));

// PR #10239 (tests/chained-imports-unwind-budget.test.mjs): a second
// subarray(16) must still charge the first pass's 8,356 operations. Only
// buffers allocated by this open are private, even with a frozen source.
const sparseRoots = new WeakMap();

export class SparseByteBuffer {
  // A retained slice must not keep the rest of the sparse cache alive.
  #root = new WeakRef(this);

  #allocate(size) {
    const out = new Uint8Array(size);
    sparseRoots.set(out.buffer, this.#root);
    return out;
  }

  /** @type {((start: bigint, length: bigint, reserveReads?: number, batchReads?: number, optional?: {start: bigint, end: bigint} | null) => boolean) | undefined} */
  prefetchRange;

  constructor(size, options = {}) {
    this.size = nonNegativeBigInt(size, 'binary source size');
    this.length = this.size > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(this.size);
    this.__binaryByteBacking = true;
    this.chunks = [];
    this._accessSeq = 0;
    this._lastChunk = null;
    this.maxCachedBytes = options?.maxCachedBytes ?? null;
  }

  get currentAccessSeq() {
    return this._accessSeq;
  }

  cachedByteCount() {
    let total = 0;
    for (const chunk of this.chunks) total += chunk.bytes.byteLength;
    return total;
  }

  evictLRU(bytesNeeded, options = {}) {
    const target = Number(bytesNeeded);
    if (!Number.isFinite(target) || target <= 0 || this.chunks.length === 0) return 0;
    const protectedStart = options.protectedStart != null ? nonNegativeBigInt(options.protectedStart, 'protected start') : null;
    const protectedEnd = options.protectedEnd != null ? nonNegativeBigInt(options.protectedEnd, 'protected end') : null;
    const maxLastAccess = options.maxLastAccess ?? Infinity;

    const candidates = [];
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if ((chunk.lastAccess ?? 0) > maxLastAccess) continue;
      if (protectedStart != null && protectedEnd != null && chunk.start < protectedEnd && chunk.end > protectedStart) {
        continue;
      }
      candidates.push({ index: i, lastAccess: chunk.lastAccess ?? 0, size: chunk.bytes.byteLength });
    }
    if (!candidates.length) return 0;
    candidates.sort((a, b) => a.lastAccess - b.lastAccess || a.index - b.index);

    const toRemove = new Set();
    let evicted = 0;
    for (const cand of candidates) {
      if (evicted >= target) break;
      toRemove.add(cand.index);
      evicted += cand.size;
    }
    if (toRemove.size > 0) {
      this.chunks = this.chunks.filter((_, i) => !toRemove.has(i));
      this._lastChunk = null;
    }
    return evicted;
  }

  #firstChunkWithEndAfter(position) {
    let lo = 0;
    let hi = this.chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.chunks[mid].end <= position) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  additionalBytes(offset, length) {
    const start = nonNegativeBigInt(offset, 'cached range offset');
    const count = nonNegativeBigInt(length, 'cached range length');
    const end = start + count;
    if (end > this.size) throw new BinaryReadError('cached range exceeds source', start);
    let overlap = 0n;
    for (let i = this.#firstChunkWithEndAfter(start); i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (chunk.start >= end) break;
      const lo = chunk.start > start ? chunk.start : start;
      const hi = chunk.end < end ? chunk.end : end;
      if (hi > lo) overlap += hi - lo;
    }
    return safeNumber(count - overlap, 'new cached byte count');
  }

  add(offset, input) {
    const start = nonNegativeBigInt(offset, 'cached range offset');
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const end = start + BigInt(bytes.length);
    if (end > this.size) throw new BinaryReadError('cached range exceeds source', start);
    if (!bytes.length) return 0;
    const added = this.additionalBytes(start, bytes.length);
    let mergeStart = start, mergeEnd = end;
    const first = this.#firstChunkWithEndAfter(start);
    const keep = this.chunks.slice(0, first);
    const merge = [];
    let cursor = first;
    for (; cursor < this.chunks.length; cursor++) {
      const chunk = this.chunks[cursor];
      if (chunk.start >= end) break;
      merge.push(chunk);
      if (chunk.start < mergeStart) mergeStart = chunk.start;
      if (chunk.end > mergeEnd) mergeEnd = chunk.end;
    }
    const mergedLength = safeNumber(mergeEnd - mergeStart, 'merged cached range');
    const merged = this.#allocate(mergedLength);
    for (const chunk of merge) merged.set(chunk.bytes, safeNumber(chunk.start - mergeStart, 'cached chunk offset'));
    merged.set(bytes, safeNumber(start - mergeStart, 'cached input offset'));
    const access = ++this._accessSeq;
    const mergedView = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
    keep.push({ start: mergeStart, end: mergeEnd, bytes: merged, view: mergedView, lastAccess: access }, ...this.chunks.slice(cursor));
    this.chunks = keep;
    this._lastChunk = null;
    if (Number.isSafeInteger(this.maxCachedBytes) && this.maxCachedBytes > 0) {
      const total = this.cachedByteCount();
      if (total > this.maxCachedBytes) {
        this.evictLRU(total - this.maxCachedBytes, { protectedStart: mergeStart, protectedEnd: mergeEnd });
      }
    }
    return added;
  }

  cachedSpan(start, end = this.size) {
    const begin = nonNegativeBigInt(start, 'cached span start');
    const finish = nonNegativeBigInt(end, 'cached span end');
    if (finish < begin || finish > this.size) throw new BinaryReadError('read outside file', begin);
    if (finish === begin) return new Uint8Array();
    let chunk = this._lastChunk;
    if (!chunk || begin < chunk.start || begin >= chunk.end) {
      const candidate = this.chunks[this.#firstChunkWithEndAfter(begin)];
      chunk = (candidate && candidate.start <= begin) ? candidate : null;
    }
    if (!chunk) return null;
    chunk.lastAccess = ++this._accessSeq;
    this._lastChunk = chunk;
    const takeEnd = finish < chunk.end ? finish : chunk.end;
    const from = safeNumber(begin - chunk.start, 'cached span offset');
    const to = safeNumber(takeEnd - chunk.start, 'cached span end');
    return chunk.bytes.subarray(from, to);
  }

  viewAt(start, size) {
    const begin = nonNegativeBigInt(start, 'cached view start');
    const count = nonNegativeBigInt(size, 'cached view length');
    const finish = begin + count;
    if (finish > this.size) throw new BinaryReadError('read outside file', begin);
    if (count === 0n) return { view: EMPTY_DATA_VIEW, offset: 0 };
    let chunk = this._lastChunk;
    if (!chunk || begin < chunk.start || finish > chunk.end) {
      const candidate = this.chunks[this.#firstChunkWithEndAfter(begin)];
      chunk = (candidate && candidate.start <= begin && finish <= candidate.end) ? candidate : null;
    }
    if (chunk) {
      chunk.lastAccess = ++this._accessSeq;
      this._lastChunk = chunk;
      return { view: chunk.view, offset: safeNumber(begin - chunk.start, 'cached view offset') };
    }
    const bytes = this.subarray(begin, finish);
    return { view: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), offset: 0 };
  }

  subarray(start, end = this.size) {
    const begin = nonNegativeBigInt(start, 'cached read start');
    const finish = nonNegativeBigInt(end, 'cached read end');
    if (finish < begin || finish > this.size) throw new BinaryReadError('read outside file', begin);
    const size = safeNumber(finish - begin, 'cached read length');
    if (!size) return this.#allocate(0);
    let fastChunk = this._lastChunk;
    if (!fastChunk || begin < fastChunk.start || finish > fastChunk.end) {
      const candidate = this.chunks[this.#firstChunkWithEndAfter(begin)];
      fastChunk = (candidate && candidate.start <= begin && finish <= candidate.end) ? candidate : null;
    }
    if (fastChunk) {
      fastChunk.lastAccess = ++this._accessSeq;
      this._lastChunk = fastChunk;
      const from = safeNumber(begin - fastChunk.start, 'cached chunk read offset');
      const to = safeNumber(finish - fastChunk.start, 'cached chunk read end');
      return fastChunk.bytes.subarray(from, to);
    }
    let cursor = begin;
    for (let i = this.#firstChunkWithEndAfter(begin); i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      if (chunk.start > cursor) throw new SourceRangeMissingError(cursor, finish - cursor);
      cursor = finish < chunk.end ? finish : chunk.end;
      if (cursor === finish) break;
    }
    if (cursor !== finish) throw new SourceRangeMissingError(cursor, finish - cursor);
    const out = this.#allocate(size);
    cursor = begin;
    const readSeq = ++this._accessSeq;
    for (let i = this.#firstChunkWithEndAfter(begin); i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      chunk.lastAccess = readSeq;
      const takeEnd = finish < chunk.end ? finish : chunk.end;
      const from = safeNumber(cursor - chunk.start, 'cached chunk read offset');
      const to = safeNumber(takeEnd - chunk.start, 'cached chunk read end');
      out.set(chunk.bytes.subarray(from, to), safeNumber(cursor - begin, 'cached output offset'));
      cursor = takeEnd;
      if (cursor === finish) break;
    }
    return out;
  }

  // Find the uncached interval containing a miss without enumerating all
  // earlier gaps in a sparsely prefetched file.
  missingSpanAt(offset) {
    const position = nonNegativeBigInt(offset, 'missing span offset');
    if (position >= this.size) return null;
    const index = this.#firstChunkWithEndAfter(position);
    const next = this.chunks[index];
    if (next && next.start <= position) return null;
    return { start: this.chunks[index - 1]?.end ?? 0n, end: next?.start ?? this.size };
  }

  /**
   * The subranges of [start, end) that are not cached yet, in order. The
   * missing-error length reported by subarray() spans to the end of the whole
   * requested range even when its tail is already cached; readers must use
   * this view so cached bytes are never re-fetched against the budget (#5554).
   */
  missingSpans(start, end) {
    const begin = nonNegativeBigInt(start, 'missing span start');
    const finish = nonNegativeBigInt(end, 'missing span end');
    if (finish < begin || finish > this.size) throw new BinaryReadError('read outside file', begin);
    const spans = [];
    let cursor = begin;
    for (let i = this.#firstChunkWithEndAfter(begin); i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      // A chunk beyond the requested range still proves [cursor, finish) is
      // a single gap: stop here and let the post-loop push it exactly once.
      if (chunk.start >= finish) break;
      if (chunk.start > cursor) spans.push({ start: cursor, end: chunk.start });
      cursor = finish < chunk.end ? finish : chunk.end;
      if (cursor === finish) break;
    }
    if (cursor < finish) spans.push({ start: cursor, end: finish });
    return spans;
  }
}

// REG-MACHO-REPLAY-WORK (tests/chained-imports-unwind-budget.test.mjs).
// A sparse backing belongs to one open. Keep only the numeric usage counters
// across misses, never an abandoned parser's image, heap or metadata budget.
const sourceWork = new WeakMap();

function workFor(candidate) {
  return sourceWork.get(candidate)
    ?? (ArrayBuffer.isView(candidate) ? sourceWork.get(sparseRoots.get(candidate.buffer)?.deref()) : undefined);
}

export function trackSourceOperations(bytes, used, sourceRoot = bytes) {
  // FAT passes its container here. Both the container and a thin image
  // can themselves be slices rematerialized on each trailer read retry.
  const work = workFor(sourceRoot) ?? workFor(bytes);
  if (!work) return;
  work.replayedOperations = work.used?.operations ?? 0;
  used.operations = work.replayedOperations;
  work.used = used;
}

export async function parseSourceRanges(source, parser, parserOptions = {}, options = {}) {
  const pageSize = options.pageSize ?? 256 * 1024;
  // `pageSize` historically is also a hard per-read ceiling. Keep that API
  // contract unless the caller explicitly opts into adaptive batching.
  const maxPageSize = options.maxPageSize ?? pageSize;
  const maxCachedBytes = options.maxCachedBytes ?? 64 * 1024 * 1024;
  const maxReads = options.maxReads ?? 4096;
  // REG-T3-PREFETCH (tests/chained-imports-unwind-budget.test.mjs):
  // the unused page at 0x5000 requires an explicit extra read. This
  // allowance is shared by all hints and remains inside maxReads.
  let extraReads = options.maxSpeculativeReads ?? 0;
  if (!Number.isSafeInteger(extraReads) || extraReads < 0) throw new ByteSourceLimitError('maxSpeculativeReads must be a non-negative safe integer');
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) throw new ByteSourceLimitError('pageSize must be a positive safe integer');
  if (!Number.isSafeInteger(maxPageSize) || maxPageSize < pageSize) throw new ByteSourceLimitError('maxPageSize must be a safe integer at least as large as pageSize');
  if (!Number.isSafeInteger(maxCachedBytes) || maxCachedBytes <= 0) throw new ByteSourceLimitError('maxCachedBytes must be a positive safe integer');
  if (!Number.isSafeInteger(maxReads) || maxReads <= 0) throw new ByteSourceLimitError('maxReads must be a positive safe integer');
  const sparse = new SparseByteBuffer(source.size);
  const work = {};
  sparse.readAheadSize = Math.min(maxPageSize, Math.max(pageSize, 128 * 1024));
  let reads = 0;
  let parserPasses = 0;
  const maxParserPasses = Number.isSafeInteger(options.maxParserPasses) && options.maxParserPasses > 0
    ? options.maxParserPasses
    : 4096;
  let cachedBytes = 0;
  let evictedBytes = 0;
  let evictionCount = 0;
  const MAX_EVICTION_EVENTS = 8;
  let totalRequestedBytes = 0;
  let largestRead = 0;
  let cacheBudgetExhausted = false;
  // REG-T3-DEMAND-FIRST (tests/chained-imports-unwind-budget.test.mjs):
  // n_type at 0x8004 needs the third pass. The unused 64 KiB string
  // table at 0x10000 must never trigger a reload.
  const queued = [];
  if (options.prefetch !== false && parserOptions?.prefetch !== false) {
    sparse.prefetchRange = (start, length, reserveReads = 0, batchReads = 0, optional = null) => {
      if (cacheBudgetExhausted || evictionCount || length <= 0n || start < 0n
          || start + length > sparse.size || length > BigInt(maxCachedBytes)) return false;
      if (!sparse.missingSpans(start, start + length).length) return true;
      // REG-T3-LAST-PASS: with only two passes, finish the cached N_STAB
      // instead of requesting its unused strings on the last pass.
      if (parserPasses < maxParserPasses) queued.push({ start, end:start + length, reserveReads, batchReads, optional });
      return false;
    };
  }
  const maxReadSize = Number.isSafeInteger(source.maxReadLength) && source.maxReadLength > 0
    ? Math.min(maxPageSize, source.maxReadLength) : maxPageSize;
  function demandReadSize(wanted) {
    const growthShift = Math.min(5, Math.floor(reads / 4));
    const adaptive = Math.min(maxPageSize, pageSize * (2 ** growthShift));
    return Math.min(maxReadSize, Math.max(adaptive, wanted));
  }
  async function fetchCovering({ start, end, reserveReads, batchReads, optional }, offset, missingEnd) {
    // REG-T3-ALIGNED-HINT (tests/issue-5554-source-reader-missing-spans.mjs):
    // a rejected (20,8) consumes the read needed at 56. An aligned hint
    // with no allowance uses the ordinary (20,4) demand path directly.
    if (!batchReads && !extraReads && start === offset) return;
    const demandSize = demandReadSize(Number(missingEnd - offset));
    const readSize = batchReads || extraReads ? maxReadSize : demandSize;
    // REG-T3-HINT-ALLOWANCE (tests/issue-5554-source-reader-missing-spans.mjs):
    // [20,26) needs two 4-byte reads. Stop the [18,34) hint at 26 so a
    // subsequent miss at 48 still fits four reads. Dense tables declare
    // their own batch size, subject to the same cache and request limits.
    const demandReads = Math.ceil(Number(missingEnd - offset) / readSize);
    // REG-T3-HINT-PREFIX (tests/issue-5554-source-reader-missing-spans.mjs):
    // with only two reads for [20,26), fetch at 20 and 24 directly. A
    // failed speculative read at 22 would leave no retry for the suffix.
    // REG-T3-READ-RESERVE (tests/issue-5554-source-reader-missing-spans.mjs):
    // a retry at 22 would steal the third read needed at 48. Keep a
    // retry slot separate from the next required read for shifted hints.
    const retryReserve = start < offset || readSize > demandSize ? 1 : 0;
    if (reads + demandReads + retryReserve >= maxReads) return;
    const allowance = Math.min(maxReads, batchReads || demandReads + extraReads);
    const limit = start + BigInt(allowance) * BigInt(readSize);
    if (limit < missingEnd) return;
    if (limit < end) end = limit;
    // Only coalesce ranges that fit the remaining read and cache budgets.
    const spans = sparse.missingSpans(start, end);
    let bytes = 0, requests = 0;
    for (const span of spans) {
      const size = Number(span.end - span.start);
      bytes += size;
      requests += Math.ceil(size / readSize);
    }
    // REG-T3-OPTIONAL-INIT (tests/chained-imports-unwind-budget.test.mjs):
    // four reads cover header, LINKEDIT and two chain pages. A declared
    // batch already reserves following reads. Counting the shift twice
    // would split LINKEDIT at 0x10604 and 0x10600 and lose both binds.
    const reserve = batchReads ? Math.max(reserveReads, retryReserve) : reserveReads + retryReserve;
    if (bytes > maxCachedBytes - cachedBytes || requests > allowance
        || requests + reserve > maxReads - reads) return;
    if (!batchReads) extraReads -= Math.max(0, requests - demandReads);
    // REG-T3-OPTIONAL-INIT (tests/chained-imports-unwind-budget.test.mjs):
    // a 4-byte slot at 0x4100 may avoid replaying 64 chain pages. Only
    // append it with spare space and a spare read. A non-abort rejection
    // then leaves the completed chain batch intact for the next pass.
    if (optional && requests + reserve < maxReads - reads
        && optional.start >= 0n && optional.end <= source.size
        && (optional.end <= start || optional.start >= end)) {
      const length = Number(optional.end - optional.start);
      if (length > 0 && length <= readSize && bytes + length <= maxCachedBytes - cachedBytes
          && sparse.additionalBytes(optional.start, length) === length) spans.push(optional);
    }
    for (const span of spans) {
      let at = span.start;
      while (at < span.end) {
        throwIfSourceAborted(options.signal);
        const length = Math.min(Number(span.end - at), readSize);
        let chunk;
        try {
          reads++;
          chunk = await source.readExactly(at, length, { signal:options.signal });
        } catch (failure) {
          // REG-T3-PREFETCH (tests/chained-imports-unwind-budget.test.mjs):
          // _only in page one remains readable if the unused tail fails.
          throwIfSourceAborted(options.signal);
          if (failure?.name === 'AbortError' || failure?.code === 'ABORT_ERR'
            || failure?.code === 'BYTE_SOURCE_CANCELLED') throw failure;
          queued.length = 0;
          sparse.prefetchRange = undefined;
          return;
        }
        throwIfSourceAborted(options.signal);
        sparse.add(at, chunk);
        cachedBytes = sparse.cachedByteCount();
        totalRequestedBytes += chunk.byteLength;
        largestRead = Math.max(largestRead, chunk.byteLength);
        at += BigInt(chunk.byteLength);
      }
    }
  }
  const initial = options.initial || [];
  for (const item of initial) {
    throwIfSourceAborted(options.signal);
    const added = sparse.additionalBytes(item.offset, item.bytes.byteLength);
    if (cachedBytes + added > maxCachedBytes) throw new ByteSourceLimitError(`initial metadata exceeds the ${maxCachedBytes}-byte cache limit`);
    sparse.add(item.offset, item.bytes);
    cachedBytes += added;
  }

  for (;;) {
    queued.length = 0;
    throwIfSourceAborted(options.signal);
    const passStartSeq = sparse.currentAccessSeq;
    try {
      // Parsers remain synchronous. On a cache miss we fetch a bounded range
      // and restart deterministically. Callers may opt into a larger
      // maxPageSize so large metadata avoids O(n^2) restart storms without
      // removing the overall metadata memory budget.
      parserPasses++;
      if (parserPasses > maxParserPasses) {
        throw new ByteSourceLimitError(`binary parser exceeded ${maxParserPasses} reload passes`);
      }
      const passOptions = cacheBudgetExhausted
        ? { ...parserOptions, cacheBudgetExhausted: true }
        : parserOptions;
      // A retained view must not pin the sparse cache or charge a future
      // resident parse. Resolve its owner only during synchronous parsing.
      let image;
      sourceWork.set(sparse, work);
      try {
        image = parser(sparse, passOptions);
      } finally {
        sourceWork.delete(sparse);
      }
      throwIfSourceAborted(options.signal);
      image.attachSource(source, { discardBytes: true });
      image.metadata.sourceBacked = true;
      image.metadata.sourceReads = {
        requests: reads,
        parserPasses,
        ...(work.used && { replayedOperations: work.replayedOperations }),
        cachedBytes,
        evictedBytes,
        cacheBudgetExhausted,
        pageSize,
        maxPageSize,
        totalRequestedBytes,
        largestRead,
      };
      return image;
    } catch (error) {
      if (error?.code !== 'BINARY_SOURCE_RANGE_MISSING') throw error;
      throwIfSourceAborted(options.signal);
      if (cacheBudgetExhausted) {
        throw new ByteSourceLimitError(`binary metadata exceeds the ${maxCachedBytes}-byte cache limit`);
      }
      // The missing error spans to the end of the parser's requested range,
      // but that range's tail may already be cached. Only genuinely missing
      // spans may consume reads/budget; if none remain the cache already
      // satisfies the parser and it must simply re-run (#5554).
      const missingEnd = error.offset + error.length > source.size ? source.size : error.offset + error.length;
      if (missingEnd - error.offset > BigInt(maxCachedBytes)) {
        cacheBudgetExhausted = true;
        continue;
      }
      // REG-T3-DEMAND-FIRST (tests/chained-imports-unwind-budget.test.mjs):
      // a miss at LINKEDIT+0x604 and its 16 KiB page must cost one read
      // to keep eight chain pages within twelve reads. Coalesce only when
      // the first fetch contains the miss. Otherwise do the demand read first.
      // REG-T3-DISJOINT-HINT (tests/chained-imports-unwind-budget.test.mjs):
      // 1,024 N_STAB records require four nlist reads. Defer the 16-page
      // string table at 0x10000 so all five reads fit a 20-read budget.
      const covering = queued.find(hint => hint.start <= error.offset && missingEnd <= hint.end
        && error.offset - hint.start < BigInt(maxReadSize)
        && sparse.missingSpans(hint.start, hint.end)[0]?.end > error.offset);
      if (covering) {
        // REG-T3-HINT-PREFIX (tests/issue-5554-source-reader-missing-spans.mjs):
        // a failure at 22 leaves [18,22) cached. Fill the rest of [20,26)
        // in this pass so the second parser pass can finish.
        await fetchCovering(covering, error.offset, missingEnd);
        if (!sparse.missingSpans(error.offset, missingEnd).length) continue;
      }
      const spans = sparse.missingSpans(error.offset, missingEnd);
      if (!spans.length) {
        throw new ByteSourceLimitError('binary source range missing with no remaining uncached spans');
      }
      let exhaustedInFetch = false;
      for (const span of spans) {
        let cursor = span.start;
        while (cursor < span.end) {
          const nextMissing = sparse.missingSpans(cursor, span.end)[0];
          if (!nextMissing) break;
          cursor = nextMissing.start;
          throwIfSourceAborted(options.signal);
          const missing = span.end > cursor ? span.end - cursor : 0n;
          const wantedByParser = missing > BigInt(maxPageSize) ? maxPageSize : safeNumber(missing, 'missing source range length');
          const desiredRead = demandReadSize(wantedByParser);
          let budgetRemaining = maxCachedBytes - cachedBytes;
          if (budgetRemaining < Math.min(desiredRead, Math.max(1, wantedByParser)) && evictionCount < MAX_EVICTION_EVENTS) {
            const needToFree = Math.min(desiredRead, maxCachedBytes) - budgetRemaining;
            const freed = sparse.evictLRU(needToFree, {
              protectedStart: error.offset,
              protectedEnd: missingEnd,
              maxLastAccess: passStartSeq,
            });
            if (freed > 0) {
              evictionCount++;
              evictedBytes += freed;
              cachedBytes = sparse.cachedByteCount();
              budgetRemaining = maxCachedBytes - cachedBytes;
            }
          }
          if (budgetRemaining <= 0) {
            cacheBudgetExhausted = true;
            exhaustedInFetch = true;
            break;
          }
          if (++reads > maxReads) throw new ByteSourceLimitError(`binary metadata required more than ${maxReads} range reads`);
          let requestLimit = Math.min(desiredRead, budgetRemaining);
          const pending = options.partialPrefetch;
          if (pending) {
            // REG-ELF-READ-AHEAD (tests/performance/large-file-stability.test.mjs):
            // Count bytes already prefetched toward the first window when
            // a full read would leave no cache for the next table.
            if (reads === 1 && pending.readAhead && cursor === pending.offset && requestLimit === budgetRemaining) {
              const needed = Math.max(wantedByParser, pending.length, desiredRead - pending.readAhead);
              requestLimit = Math.min(requestLimit, needed);
            }
            // #10239 (large-file-stability): a pending 42-byte .shstrtab
            // with zero prior read-ahead must not consume the next table's
            // entire window. Keep the last permitted read unrestricted.
            if (reads === 1 && reads < maxReads && !pending.readAhead && cursor === pending.offset) {
              requestLimit = Math.min(requestLimit, Math.max(wantedByParser, pending.length, budgetRemaining - desiredRead));
            }
            // REG-ELF-WHOLE-GAP (tests/performance/large-file-stability.test.mjs):
            // With e_phoff=0x600, shifting a 1024-byte window left from
            // 0x280 strands the imports. Start at the miss unless the
            // entire gap fits, then re-evaluate the gap on each later miss.
            const gap = sparse.missingSpanAt(cursor);
            if (gap) {
              const limit = BigInt(requestLimit);
              if (gap.end - gap.start <= limit) cursor = gap.start;
              if (gap.end - cursor < limit) requestLimit = Number(gap.end - cursor);
            }
          }
          // A one-byte parser miss still gets a bounded read-ahead window.
          // The cache tracks the requested gap separately, so extending the
          // source read cannot change parser semantics and avoids one-read-per-byte storms.
          const availableRemaining = source.size - cursor;
          const length = Number(availableRemaining < BigInt(requestLimit) ? availableRemaining : BigInt(requestLimit));
          if (length <= 0) {
            cacheBudgetExhausted = true;
            exhaustedInFetch = true;
            break;
          }
          const bytes = await source.readExactly(cursor, length, { signal:options.signal });
          throwIfSourceAborted(options.signal);
          const added = sparse.additionalBytes(cursor, bytes.byteLength);
          if (added > budgetRemaining) {
            cacheBudgetExhausted = true;
            exhaustedInFetch = true;
            break;
          }
          sparse.add(cursor, bytes);
          cachedBytes = sparse.cachedByteCount();
          totalRequestedBytes += bytes.byteLength;
          largestRead = Math.max(largestRead, bytes.byteLength);
          cursor += BigInt(bytes.byteLength);
        }
        if (exhaustedInFetch) break;
      }
    }
  }
}
