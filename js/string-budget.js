export const STRING_SCAN_BUDGET = Object.freeze({
  inputBytes: 64 * 1024 * 1024,
  resultLimit: 250_000,
  estimatedHeapBytes: 48 * 1024 * 1024,
});

const COMPACT_ENTRY_OVERHEAD_BYTES = 26;
const OBJECT_ENTRY_OVERHEAD_BYTES = 96;
const MIN_BATCH_INPUT_BYTES = 4 * 1024 * 1024;
const MIN_BATCH_RESULTS = 2_000;
const MIN_BATCH_HEAP_BYTES = 1024 * 1024;

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function utf8ByteLength(text) {
  const s = String(text || '');
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; continue; }
      bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Proportional per-batch and compact-retention budget formula for string scanning.
 *
 * Given `totalInputBytes` (sum of positive-size target regions):
 *   - batchInputBytes = clamp(floor(totalInputBytes * 0.25), MIN_BATCH_INPUT_BYTES [4 MiB], base.inputBytes [64 MiB])
 *   - batchResultLimit = clamp(floor(totalInputBytes / 512), MIN_BATCH_RESULTS [2,000], base.resultLimit [60,000])
 *   - batchHeapBytes = clamp(floor(totalInputBytes * 0.75), MIN_BATCH_HEAP_BYTES [1 MiB], base.estimatedHeapBytes [32 MiB])
 *
 * With CompactStringTable, each accepted string occupies:
 *   - 26 bytes of fixed typed-array metadata (8B addr + 4B regionIdx + 4B textOffset + 4B textLength + 4B byteLength + ~2B growth slack)
 *   - + UTF-8 payload bytes in a contiguous Uint8Array pool (no per-row JS objects or duplicated normalizedText)
 * Strings are decoded lazily via TextDecoder only when materialized for a page or non-ASCII search.
 */
export function computeStringBatchBudget(totalInputBytes, baseConfig = STRING_SCAN_BUDGET) {
  const total = Number.isFinite(Number(totalInputBytes)) ? Math.max(0, Number(totalInputBytes)) : 0;
  const maxInput = Number.isFinite(Number(baseConfig?.inputBytes)) ? Math.max(1, Number(baseConfig.inputBytes)) : STRING_SCAN_BUDGET.inputBytes;
  const maxResults = Number.isFinite(Number(baseConfig?.resultLimit)) ? Math.max(1, Math.floor(Number(baseConfig.resultLimit))) : STRING_SCAN_BUDGET.resultLimit;
  const maxHeap = Number.isFinite(Number(baseConfig?.estimatedHeapBytes)) ? Math.max(1, Number(baseConfig.estimatedHeapBytes)) : STRING_SCAN_BUDGET.estimatedHeapBytes;

  const minInput = Math.min(maxInput, MIN_BATCH_INPUT_BYTES);
  const minResults = Math.min(maxResults, MIN_BATCH_RESULTS);
  const minHeap = Math.min(maxHeap, MIN_BATCH_HEAP_BYTES);

  return Object.freeze({
    inputBytes: clampNumber(Math.floor(total * 0.25), minInput, maxInput),
    resultLimit: clampNumber(Math.floor(total / 512), minResults, maxResults),
    estimatedHeapBytes: clampNumber(Math.floor(total * 0.75), minHeap, maxHeap),
    compact: true,
  });
}

export class StringCollectionBudget {
  /** @param {any} [config] */
  constructor(config = STRING_SCAN_BUDGET) {
    const inputBytes = typeof config.inputBytes === 'number' ? config.inputBytes : NaN;
    const resultLimit = typeof config.resultLimit === 'number' ? config.resultLimit : NaN;
    const estimatedHeapBytes = typeof config.estimatedHeapBytes === 'number' ? config.estimatedHeapBytes : NaN;
    this.compact = config.compact === true;
    this.entryOverheadBytes = Number.isFinite(config.entryOverheadBytes)
      ? Math.max(1, config.entryOverheadBytes)
      : (this.compact ? COMPACT_ENTRY_OVERHEAD_BYTES : OBJECT_ENTRY_OVERHEAD_BYTES);
    this.inputRemaining = Number.isFinite(inputBytes) ? Math.max(0, inputBytes) : 0;
    this.resultLimit = Number.isFinite(resultLimit) ? Math.max(0, Math.floor(resultLimit)) : 1;
    this.heapLimit = Number.isFinite(estimatedHeapBytes) ? Math.max(1, estimatedHeapBytes) : 1;
    this.results = 0;
    this.estimatedHeap = 0;
    this.truncationReason = null;
  }

  requestBytes(size) {
    if (this.inputRemaining <= 0) return 0;
    const requested = typeof size === 'number' ? size : NaN;
    const n = Number.isFinite(requested)
      ? Math.min(this.inputRemaining, Math.max(0, requested))
      : 0;
    this.inputRemaining -= n;
    return n;
  }

  requestLimit() {
    return Math.max(0, this.resultLimit - this.results);
  }

  acceptBytes(payloadBytes) {
    if (this.results >= this.resultLimit) {
      this.truncationReason ||= 'result-budget';
      return false;
    }
    const extra = Number.isFinite(payloadBytes) ? Math.max(0, payloadBytes) : 0;
    const bytes = this.entryOverheadBytes + extra;
    if (this.estimatedHeap + bytes > this.heapLimit) {
      this.truncationReason ||= 'heap-budget';
      return false;
    }
    this.results++;
    this.estimatedHeap += bytes;
    return true;
  }

  accept(text) {
    if (this.compact) {
      return this.acceptBytes(utf8ByteLength(text));
    }
    return this.acceptBytes(String(text || '').length * 2);
  }

  get exhausted() {
    return this.requestLimit() <= 0 || this.estimatedHeap + this.entryOverheadBytes > this.heapLimit;
  }
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8');

function asciiLower(byte) {
  return (byte >= 65 && byte <= 90) ? (byte | 32) : byte;
}

function isAsciiBytes(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] >= 0x80) return false;
  }
  return true;
}

function asciiPoolIncludes(pool, offset, length, needleBytes) {
  const nLen = needleBytes.length;
  if (nLen === 0) return true;
  if (nLen > length) return false;
  const lastStart = offset + length - nLen;
  const first = needleBytes[0];
  outer: for (let i = offset; i <= lastStart; i++) {
    if (asciiLower(pool[i]) !== first) continue;
    for (let j = 1; j < nLen; j++) {
      if (asciiLower(pool[i + j]) !== needleBytes[j]) continue outer;
    }
    return true;
  }
  return false;
}

export class CompactStringTable {
  #addrs;
  #regionIndices;
  #textOffsets;
  #textLengths;
  #byteLengths;
  #pool;
  #regions;
  #regionMap;
  #length;
  #poolUsed;

  constructor({ initialCapacity = 1024, initialPoolBytes = 16384 } = {}) {
    const cap = Math.max(16, Math.floor(initialCapacity));
    const poolCap = Math.max(256, Math.floor(initialPoolBytes));
    this.#addrs = new BigUint64Array(cap);
    this.#regionIndices = new Uint32Array(cap);
    this.#textOffsets = new Uint32Array(cap);
    this.#textLengths = new Uint32Array(cap);
    this.#byteLengths = new Uint32Array(cap);
    this.#pool = new Uint8Array(poolCap);
    this.#regions = [];
    this.#regionMap = new Map();
    this.#length = 0;
    this.#poolUsed = 0;
  }

  // REG-INDEX-ROLLBACK (issue-bainary-L2-strings-continuation): only the
  // single in-flight producer appends. Share the immutable prefix, but keep
  // the visible extent, new allocations and region numbering private until
  // the cursor and coverage are ready to publish with the appended rows.
  forkForAppend() {
    const next = new CompactStringTable({ initialCapacity:16, initialPoolBytes:256 });
    next.#addrs = this.#addrs;
    next.#regionIndices = this.#regionIndices;
    next.#textOffsets = this.#textOffsets;
    next.#textLengths = this.#textLengths;
    next.#byteLengths = this.#byteLengths;
    next.#pool = this.#pool;
    next.#regions = this.#regions.slice();
    next.#regionMap = new Map(this.#regionMap);
    next.#length = this.#length;
    next.#poolUsed = this.#poolUsed;
    return next;
  }

  get length() {
    return this.#length;
  }

  get estimatedHeapBytes() {
    return (
      this.#addrs.byteLength +
      this.#regionIndices.byteLength +
      this.#textOffsets.byteLength +
      this.#textLengths.byteLength +
      this.#byteLengths.byteLength +
      this.#pool.byteLength
    );
  }

  #ensureCapacity(nextLength) {
    if (nextLength <= this.#addrs.length) return;
    let cap = this.#addrs.length;
    while (cap < nextLength) cap *= 2;
    const nextAddrs = new BigUint64Array(cap);
    nextAddrs.set(this.#addrs);
    this.#addrs = nextAddrs;

    const nextRegions = new Uint32Array(cap);
    nextRegions.set(this.#regionIndices);
    this.#regionIndices = nextRegions;

    const nextOffsets = new Uint32Array(cap);
    nextOffsets.set(this.#textOffsets);
    this.#textOffsets = nextOffsets;

    const nextLengths = new Uint32Array(cap);
    nextLengths.set(this.#textLengths);
    this.#textLengths = nextLengths;

    const nextBytes = new Uint32Array(cap);
    nextBytes.set(this.#byteLengths);
    this.#byteLengths = nextBytes;
  }

  #ensurePool(neededBytes) {
    const required = this.#poolUsed + neededBytes;
    if (required <= this.#pool.length) return;
    let cap = this.#pool.length;
    while (cap < required) cap *= 2;
    const nextPool = new Uint8Array(cap);
    nextPool.set(this.#pool.subarray(0, this.#poolUsed));
    this.#pool = nextPool;
  }

  #registerRegion(region) {
    const key = region ?? null;
    if (this.#regionMap.has(key)) return this.#regionMap.get(key);
    const idx = this.#regions.length;
    this.#regions.push(key);
    this.#regionMap.set(key, idx);
    return idx;
  }

  append({ addr, text, byteLength, region = null }, heapLimit = Infinity) {
    const str = String(text ?? '');
    const maxUtf8 = str.length * 3;
    // REG-REQUESTED-INDEX: the explorer keeps the compact table across
    // batches. Account for capacity doubling before allocating either buffer.
    if (Number.isFinite(heapLimit) &&
      (this.#length === this.#addrs.length || this.#poolUsed + maxUtf8 > this.#pool.length)) {
      let poolBytes = this.#pool.length;
      while (poolBytes < this.#poolUsed + maxUtf8) poolBytes *= 2;
      const metadata = this.estimatedHeapBytes - this.#pool.length;
      if (poolBytes + metadata * (this.#length === this.#addrs.length ? 2 : 1) > heapLimit) return null;
    }
    this.#ensureCapacity(this.#length + 1);
    this.#ensurePool(maxUtf8);

    const { written } = TEXT_ENCODER.encodeInto(str, this.#pool.subarray(this.#poolUsed));
    const idx = this.#length++;
    let addrBig = 0n;
    try { addrBig = typeof addr === 'bigint' ? addr : BigInt(addr ?? 0); } catch { addrBig = 0n; }
    this.#addrs[idx] = addrBig;
    this.#regionIndices[idx] = this.#registerRegion(region);
    this.#textOffsets[idx] = this.#poolUsed;
    this.#textLengths[idx] = written;
    this.#byteLengths[idx] = Number.isFinite(Number(byteLength)) ? Math.max(0, Number(byteLength)) : written;
    this.#poolUsed += written;
    return { utf8Bytes: written, entryBytes: COMPACT_ENTRY_OVERHEAD_BYTES + written };
  }

  getText(index) {
    if (index < 0 || index >= this.#length) return '';
    const off = this.#textOffsets[index];
    const len = this.#textLengths[index];
    return TEXT_DECODER.decode(this.#pool.subarray(off, off + len));
  }

  getRow(index) {
    if (index < 0 || index >= this.#length) return null;
    return {
      addr: this.#addrs[index],
      text: this.getText(index),
      byteLength: this.#byteLengths[index],
      region: this.#regions[this.#regionIndices[index]] ?? null,
    };
  }

  sliceRows(start = 0, end = this.#length) {
    const s = Math.max(0, start);
    const e = Math.min(this.#length, end);
    const out = [];
    for (let i = s; i < e; i++) out.push(this.getRow(i));
    return out;
  }

  toArray() {
    return this.sliceRows(0, this.#length);
  }

  search(needle, offset = 0, limit = 200, fromRow = 0) {
    if (!Number.isSafeInteger(fromRow) || fromRow < 0) throw new RangeError('invalid-string-row');
    const q = String(needle ?? '').trim().toLowerCase();
    const start = Math.max(0, Math.floor(offset));
    const lim = Math.max(0, Math.floor(limit));
    if (!q) {
      const rows = this.sliceRows(fromRow + start, fromRow + start + lim);
      return { rows, totalMatches: Math.max(0, this.#length - fromRow) };
    }
    const rawNeedleBytes = TEXT_ENCODER.encode(q);
    const asciiFast = isAsciiBytes(rawNeedleBytes);
    const rows = [];
    let totalMatches = 0;
    for (let i = fromRow; i < this.#length; i++) {
      let matched = false;
      if (asciiFast) {
        matched = asciiPoolIncludes(this.#pool, this.#textOffsets[i], this.#textLengths[i], rawNeedleBytes);
      } else {
        matched = this.getText(i).toLowerCase().includes(q);
      }
      if (!matched) continue;
      if (totalMatches >= start && rows.length < lim) {
        rows.push(this.getRow(i));
      }
      totalMatches++;
    }
    return { rows, totalMatches };
  }

  *[Symbol.iterator]() {
    for (let i = 0; i < this.#length; i++) {
      yield this.getRow(i);
    }
  }
}

export function createStringCursor({
  regionIndex = 0,
  byteOffset = 0,
  acceptedInRegion = 0,
  epoch = 0,
  sliceIndex = -1,
} = {}) {
  return {
    regionIndex: Math.max(0, Math.floor(Number(regionIndex) || 0)),
    byteOffset: Math.max(0, Math.floor(Number(byteOffset) || 0)),
    acceptedInRegion: Math.max(0, Math.floor(Number(acceptedInRegion) || 0)),
    epoch: Number(epoch ?? 0),
    sliceIndex: Number.isFinite(Number(sliceIndex)) ? Number(sliceIndex) : -1,
  };
}

export function isStringCursorStale(cursor, epoch, sliceIndex = -1) {
  if (!cursor) return true;
  if (cursor.epoch !== Number(epoch ?? 0)) return true;
  const curSlice = Number.isFinite(Number(sliceIndex)) ? Number(sliceIndex) : -1;
  if (cursor.sliceIndex !== -1 && curSlice !== -1 && cursor.sliceIndex !== curSlice) return true;
  return false;
}

const BACKEND_HARD_STRING_LIMIT = 500_000;

// REG-INDEX-RACE (tests/issue-bainary-L2-strings-continuation.test.mjs):
// a second request can publish a 36 MiB prefix while the first yields with
// 28 MiB left. Check the live cursor again at producer admission. The paged
// worker needs the whole prefix and room for one more block.
export function canReplayStringCursor(cursor, remaining) {
  return remaining >= cursor.byteOffset + 1024 * 1024;
}

// REG-REQUESTED-INDEX (tests/wasm-worker-strings.test.mjs): HP stopped at
// 1/15 regions on bainary-test. Allow one request to consume more than one
// page, charging at least one minimum input window even for a dense page.
// A work stop leaves the published cursor available for explicit continuation.
export async function resumeRequestedStrings(state, next, signal, cached) {
  const charge = batch => Math.max(MIN_BATCH_INPUT_BYTES, batch.requestedBytes);
  let remaining = STRING_SCAN_BUDGET.inputBytes - (cached ? 0 : charge(state));
  while (state?.canContinue === true && !state.complete) {
    const { regionIndex, byteOffset, acceptedInRegion } = state.cursor;
    if (!canReplayStringCursor(state.cursor, remaining)) break;
    if (signal?.aborted) throw stringAbortError(signal);
    await new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: yield to cancellation and rendering
    if (signal?.aborted) throw stringAbortError(signal);
    state = await next(remaining);
    remaining -= charge(state);
    const cursor = state.cursor;
    if (!(cursor.regionIndex > regionIndex || (cursor.regionIndex === regionIndex
      && (cursor.byteOffset > byteOffset || cursor.acceptedInRegion > acceptedInRegion)))) break;
  }
  return state;
}

function stringAbortError(signal, fallback = 'Aborted') {
  const error = signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || fallback));
  if (!error.name || error.name === 'Error') error.name = 'AbortError';
  if (!error.code) error.code = 'ABORT_ERR';
  return error;
}

function cancelRequestBestEffort(request) {
  if (typeof request?.cancel !== 'function') return null;
  try {
    request.cancel();
    return null;
  } catch (cancelError) {
    return cancelError;
  }
}

function awaitRequestWithSignal(request, signal) {
  if (signal?.aborted) {
    if (request && typeof request.then === 'function') Promise.resolve(request).catch(() => {});
    cancelRequestBestEffort(request);
    return Promise.reject(stringAbortError(signal));
  }
  if (!request || typeof request.then !== 'function') return Promise.resolve(request);
  const settledRequest = Promise.resolve(request);
  settledRequest.catch(() => {});
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      cancelRequestBestEffort(request);
      finish(reject, stringAbortError(signal));
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    settledRequest.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

/** @param {any} [opts] */
export async function scanStringBatch({
  backend,
  targets,
  table,
  cursor,
  priorGaps = null,
  filteredPage = null,
  batchConfig,
  signal = null,
  epoch = 0,
  onProgress = null,
  validateRow = null,
  retainedBudget = null,
  tableHeapLimit = Infinity,
  maxWorkBytes = Infinity,
  yieldTask = null,
  analysisPriority = null,
  autoWasm = false,
  awaitRequest = null,
  isStale = null,
} = {}) {
  const budget = new StringCollectionBudget({ ...(batchConfig || STRING_SCAN_BUDGET), compact: true });
  let scannedBytes = 0;
  let requestedBytes = 0;
  let addedCount = 0;
  let processed = 0;
  let searchedRows = table.length;
  let matchesNeeded = filteredPage?.remaining;
  let retentionLimited = false;
  let stalled = false;
  // REG-INDEX-GAP (issue-bainary-L2-strings-continuation): a short A
  // remains incomplete across pages of B. Stage gaps alongside the cursor
  // so cancellation leaves the previously published coverage intact.
  const gaps = new Map(priorGaps);
  const recordGap = (malformed, partial) => {
    const old = gaps.get(cursor.regionIndex);
    gaps.set(cursor.regionIndex, {
      malformed: malformed || !!old?.malformed,
      partial: partial || !!old?.partial,
    });
  };

  const checkStale = () => {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (typeof isStale === 'function' && isStale()) {
      const err = /** @type {any} */ (new Error('stale string scan'));
      err.stale = true;
      throw err;
    }
  };

  while (cursor.regionIndex < targets.length && !budget.exhausted) {
    checkStale();
    const region = targets[cursor.regionIndex];
    const regionSize = Number(region?.size || 0);
    if (!region || regionSize <= 0 || cursor.byteOffset >= regionSize) {
      cursor.regionIndex += 1;
      cursor.byteOffset = 0;
      cursor.acceptedInRegion = 0;
      continue;
    }

    const remainingInput = budget.inputRemaining;
    if (remainingInput <= 0) {
      budget.truncationReason ||= 'input-budget';
      break;
    }
    // Charge the full requested prefix, including replays of a capped
    // region within this batch. scannedBytes still counts unique coverage.
    const maxBytes = Math.min(regionSize, cursor.byteOffset + remainingInput, maxWorkBytes - requestedBytes);
    if (maxBytes <= cursor.byteOffset) {
      budget.truncationReason ||= 'input-budget';
      break;
    }
    requestedBytes += maxBytes;
    const bytesToCharge = Math.max(0, maxBytes - cursor.byteOffset);
    budget.requestBytes(bytesToCharge);

    const remainingLimit = budget.requestLimit();
    if (remainingLimit <= 0) {
      budget.truncationReason ||= 'result-budget';
      break;
    }

    const requestLimit = Math.min(BACKEND_HARD_STRING_LIMIT, cursor.acceptedInRegion + remainingLimit);
    const params = {
      regionId: region.id,
      min: 4,
      maxBytes,
      limit: requestLimit,
      // REG-10194-PAGES: UTF-8 and UTF-16 may share an address. Keep
      // startOffset for older providers, use row identity on paged workers.
      pageStart: cursor.acceptedInRegion,
      pageSize: remainingLimit,
    };
    if (cursor.byteOffset > 0) params.startOffset = cursor.byteOffset;
    if (autoWasm) params.autoWasm = true;
    if (analysisPriority) params.analysisPriority = analysisPriority;

    const progressCb = typeof onProgress === 'function'
      ? (p) => onProgress({ phase: 'strings', done: p?.done ?? 0, all: p?.all ?? 0, region: region.id, regionIndex: cursor.regionIndex, totalRegions: targets.length })
      : null;

    const req = backend.strings(params, progressCb);
    const res = typeof awaitRequest === 'function' ? await awaitRequest(req, signal) : await awaitRequestWithSignal(req, signal);
    checkStale();

    const prevByteOffset = cursor.byteOffset;
    const prevAddedInRegion = cursor.acceptedInRegion;
    const reportedBytes = res?.scannedBytes;
    const resScanned = Number(reportedBytes || 0);
    const paged = res?.pageStart === prevAddedInRegion;
    const chargeThrough = offset => {
      scannedBytes += Math.max(0, Math.min(regionSize, offset) - prevByteOffset);
    };

    let rawRows = null;
    try {
      const candidate = res?.results;
      if (Array.isArray(candidate)) rawRows = [...candidate];
    } catch { rawRows = null; }
    if (!rawRows) {
      recordGap(true, prevByteOffset > 0);
      cursor.regionIndex += 1;
      cursor.byteOffset = 0;
      cursor.acceptedInRegion = 0;
      continue;
    }

    let stoppedMidRegion = false;
    for (const item of rawRows) {
      if (yieldTask && ++processed % 2048 === 0) {
        await yieldTask(signal);
        checkStale();
      }
      const row = typeof validateRow === 'function' ? validateRow(item) : item;
      if (!row) {
        recordGap(true, cursor.byteOffset > 0 || resScanned > 0);
        continue;
      }
      let itemOffset = 0;
      if (typeof item?.offset === 'number' && Number.isFinite(item.offset)) {
        itemOffset = item.offset;
      } else if (typeof row.addr === 'bigint' && typeof region.vmAddr === 'bigint') {
        itemOffset = Number(row.addr - region.vmAddr);
      }
      if (!paged && itemOffset < prevByteOffset) continue;

      const textStr = String(row.text ?? '');
      // The compact batch is temporary. Published JS rows survive the next
      // page, so account for object overhead and UTF-16 across the whole index.
      if (!budget.accept(textStr) || (retainedBudget && !retainedBudget.accept(textStr))) {
        retentionLimited = !!retainedBudget?.truncationReason;
        stoppedMidRegion = true;
        cursor.byteOffset = Math.max(cursor.byteOffset, itemOffset);
        break;
      }
      const byteLength = Number.isFinite(Number(item?.byteLength)) ? Number(item.byteLength) : utf8ByteLength(textStr);
      if (table.append({ addr: row.addr, text: textStr, byteLength, region }, tableHeapLimit) === null) {
        retentionLimited = true;
        stoppedMidRegion = true;
        break;
      }
      cursor.acceptedInRegion += 1;
      addedCount += 1;
      cursor.byteOffset = Math.max(cursor.byteOffset, itemOffset + Math.max(1, byteLength));
    }

    if (stoppedMidRegion) {
      chargeThrough(cursor.byteOffset);
      break;
    }

    if (res?.capped) {
      budget.truncationReason ||= res.truncationReason || 'result-budget';
      chargeThrough(cursor.byteOffset);
      // REG-10194-PAGES: skipping a stalled capped region incorrectly
      // certified a missing suffix (including newCount) as complete.
      if (cursor.acceptedInRegion === prevAddedInRegion) {
        // REG-STRINGS-DRAIN: retain the unread suffix as a gap, but do
        // not strand subsequent regions behind a non-advancing backend.
        if (cursor.regionIndex + 1 < targets.length) {
          recordGap(false, cursor.byteOffset > 0);
          cursor.regionIndex++;
          cursor.byteOffset = cursor.acceptedInRegion = 0;
          continue;
        }
        stalled = true;
        break;
      }
      if (budget.exhausted) break;
      continue;
    }

    chargeThrough(resScanned);
    // REG-INDEX-SHORT-PREFIX (tests/issue-bainary-L2-strings-continuation.test.mjs):
    // An uncapped 0.5 MiB read of a 4 MiB prefix in an 8 MiB region can
    // still say input-budget. Keep that gap and advance to the next region.
    // Paged WASM rounds partial prefixes down to whole blocks to preserve
    // row order on replay (tests/wasm-worker-strings.test.mjs).
    const scanLimit = paged ? Number(res.scanLimitBytes ?? maxBytes) : maxBytes;
    const shortRead = reportedBytes != null && resScanned < scanLimit;
    if (res?.complete === false && (maxBytes >= regionSize || shortRead)) {
      recordGap(false, cursor.byteOffset > 0 || resScanned > 0);
      cursor.regionIndex += 1;
      cursor.byteOffset = 0;
      cursor.acceptedInRegion = 0;
      continue;
    }

    if (maxBytes < regionSize) {
      const advancedOffset = Math.max(cursor.byteOffset, resScanned);
      cursor.byteOffset = advancedOffset;
      if (cursor.byteOffset >= regionSize && res?.complete === true) {
        cursor.regionIndex += 1;
        cursor.byteOffset = 0;
        cursor.acceptedInRegion = 0;
      } else {
        if (budget.inputRemaining <= 0 || requestedBytes >= maxWorkBytes) {
          budget.truncationReason ||= 'input-budget';
          break;
        }
        // Prevent spin if backend did not advance
        if (cursor.byteOffset <= prevByteOffset) {
          stalled = true;
          break;
        }
      }
      continue;
    }

    // Region finished completely
    cursor.regionIndex += 1;
    cursor.byteOffset = 0;
    cursor.acceptedInRegion = 0;
    // REG-STRING-FIRST-PAGE (tests/product-surface-canonical.test.mjs):
    // after alpha and alphabet fill the page, leave the next region unread.
    // Count only new rows using the same matcher as the published page.
    if (filteredPage && cursor.regionIndex < targets.length && !budget.exhausted && table.length > searchedRows) {
      matchesNeeded -= table.search(filteredPage.needle, 0, 0, searchedRows).totalMatches;
      searchedRows = table.length;
      if (matchesNeeded <= 0) {
        budget.truncationReason = 'page-full';
        break;
      }
    }
  }

  const skippedRegions = [];
  let backendMalformed = false;
  for (const [index, gap] of gaps) {
    if (index < cursor.regionIndex) skippedRegions.push(targets[index]);
    if (gap.malformed) backendMalformed = true;
  }
  for (let i = cursor.regionIndex; i < targets.length; i++) skippedRegions.push(targets[i]);

  const backendIncomplete = stalled || gaps.size > 0;
  const allRegionsDone = cursor.regionIndex >= targets.length;
  const complete = allRegionsDone && !backendIncomplete;
  const truncated = !complete;
  const truncationReason = complete
    ? null
    : retentionLimited ? 'heap-budget'
    : allRegionsDone || stalled ? (backendMalformed ? 'backend-malformed' : 'backend-partial')
    : budget.truncationReason || (backendMalformed ? 'backend-malformed' : 'input-budget');

  return {
    complete,
    truncated,
    truncationReason,
    scannedBytes,
    requestedBytes,
    scannedRegions: targets.length - skippedRegions.length,
    totalRegions: targets.length,
    addedCount,
    cursor: { ...cursor, epoch },
    gaps,
    stalled,
    backendIncomplete,
    backendMalformed,
    retentionLimited,
    skippedRegions,
    estimatedHeapBytes: table.estimatedHeapBytes,
  };
}
