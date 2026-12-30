import { parseMachOSource as parseMachOSourceRaw } from './source-loaders.js';
import { machOParseIncomplete, resolveMachOMetadataLimits, createMachOMetadataBudget, ensureMachOMetadataBudget } from './macho-budget.js';
import { reissueMachOImageAuthority } from './macho-core.js';
import { cloneChainedPointerMetadata } from './macho-dyld.js';
import { fnv1a64 } from './fingerprint.js';

/*
 * Selected FAT Mach-O slices are shared producer artifacts. Keep the cache at
 * the public source-loader boundary so analysis and pointer-resolution share the
 * same parse instead of each reparsing identical bytes. The producer image
 * is never returned directly: each waiter receives a detached mutable view so
 * consumer annotations cannot mutate the cache or another consumer's result.
 *
 * The producer owns its AbortController.  Consumer cancellation only detaches
 * that waiter; the producer is aborted when the last waiter leaves.  This avoids
 * one UI/query cancellation destroying work another consumer still needs.
 */
const CACHE = new WeakMap();
const DYLD_CACHE_IDS = new WeakMap();
let nextDyldCacheId = 1;

function dyldCacheKey(cache) {
  if (cache == null) return null;
  if (typeof cache !== 'object' && typeof cache !== 'function') return String(cache);
  let id = DYLD_CACHE_IDS.get(cache);
  if (!id) {
    id = nextDyldCacheId++;
    DYLD_CACHE_IDS.set(cache, id);
  }
  return id;
}

function sourceContentIdentity(source) {
  if (!source) return null;
  if (source.immutable === true) return 'immutable';
  if (source.contentIdentity != null) return String(source.contentIdentity);
  if (source.revision != null) return String(source.revision);
  if (source.contentDigest != null) return String(source.contentDigest);
  if (source.bytes instanceof Uint8Array) {
    return `bytes_${fnv1a64(source.bytes).toString(16)}`;
  }
  return null;
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('Mach-O slice parse cancelled');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function normalizeScalar(value) {
  if (value == null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value ?? null;
  // #5183: bigint/structured option values are not parser-accepted primitives
  // (parseMachOSource demands a number or non-empty string sliceIndex; the
  // range budgets demand safe integers). They must key distinctly — any
  // String() form ('0', '65536') would alias a cached parse of a differently
  // typed but colliding request and bypass the parser's typed validation.
  // Tagged keys guarantee a cache miss, so the raw parser rejects them.
  return { nonPrimitive: typeof value === 'bigint' ? value.toString() : String(value) };
}

// #9993: { nonPrimitive: '[Circular]' } is ordinary caller data, not a
// back-edge. Tag *all* containers so neither object nor array data can
// impersonate a reference or bigint. Track ancestors only, so shared
// siblings still match equal copies (issue-2516-macho-slice-parse-reuse.mjs).
function normalizeCacheValue(value, seen = new Map()) {
  if (value == null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return ['bigint', value.toString()];
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return ['ref', seen.get(value)];
  seen.set(value, seen.size);
  try {
    if (Array.isArray(value)) return ['array', value.map((item) => normalizeCacheValue(item, seen))];
    const out = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      const normalized = normalizeCacheValue(v, seen);
      if (normalized !== undefined) out[k] = normalized;
    }
    return ['object', out];
  } finally {
    seen.delete(value);
  }
}

function cacheableStringsOptions(value) {
  if (value === true) return true;
  if (!value || typeof value !== 'object') return false;
  const semantic = { ...value };
  delete semantic.signal;
  return normalizeCacheValue(semantic);
}

function producerStringsOptions(value, onProgress, signal) {
  if (!value || typeof value !== 'object') return value;
  // Per-request observers must not be captured by the shared producer
  // (#5742): the producer receives a dispatcher that fans out to every
  // active waiter's callback, and a throwing observer is an observer bug,
  // not a parse failure.
  const { onProgress: _consumerProgress, ...rest } = value;
  return { ...rest, onProgress, signal };
}

function producerRangeOptions(value) {
  if (!value || typeof value !== 'object') return value;
  // A first consumer's ranges.signal must not reach the shared producer
  // (#5740): withSignal() keeps an existing signal, so a waiter's private
  // abort would cancel the parse other consumers still need.
  const { signal: _consumerSignal, ...rest } = value;
  return rest;
}

function cloneCachedArtifact(value) {
  const shared = new Set();
  if (value?.source && typeof value.source === 'object') shared.add(value.source);
  const copy = cloneValue(value, new Map(), shared);
  if (copy && typeof copy === 'object') {
    const producerBudget = value.__machoMetadataBudget;
    if (producerBudget) {
      const budget = createMachOMetadataBudget(copy, {
        signal: copy.signal,
        limits: producerBudget.limits,
        stopped: producerBudget.stopped === true,
      });
      if (producerBudget.used) {
        Object.assign(budget.used, producerBudget.used);
        budget.used.warnings = Math.min(copy.warnings?.length || 0, budget.limits.warnings);
      }
      ensureMachOMetadataBudget(copy, budget);
    }
    reissueMachOImageAuthority(copy, value);
    cloneChainedPointerMetadata(copy, value);
  }
  return copy;
}

function cloneValue(value, seen, shared) {
  if (value == null || typeof value !== 'object' || shared.has(value)) return value;
  if (seen.has(value)) return seen.get(value);

  if (value instanceof ArrayBuffer) {
    const copy = value.slice(0);
    seen.set(value, copy);
    return copy;
  }
  if (ArrayBuffer.isView(value)) {
    const copy = value instanceof DataView
      ? new DataView(cloneValue(value.buffer, seen, shared), value.byteOffset, value.byteLength)
      : value.slice();
    seen.set(value, copy);
    return copy;
  }
  if (value instanceof Date) {
    const copy = new Date(value.getTime());
    seen.set(value, copy);
    return copy;
  }
  if (value instanceof RegExp) {
    const copy = new RegExp(value.source, value.flags);
    copy.lastIndex = value.lastIndex;
    seen.set(value, copy);
    return copy;
  }
  if (value instanceof Map) {
    const copy = new Map();
    seen.set(value, copy);
    for (const [key, item] of value) {
      copy.set(cloneValue(key, seen, shared), cloneValue(item, seen, shared));
    }
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set();
    seen.set(value, copy);
    for (const item of value) copy.add(cloneValue(item, seen, shared));
    return copy;
  }

  const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (key === '__machoMetadataBudget') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) continue;
    if ('value' in descriptor) descriptor.value = cloneValue(descriptor.value, seen, shared);
    try { Object.defineProperty(copy, key, descriptor); } catch { /* preserve best-effort data copies */ }
  }
  return copy;
}

function cacheKey(options = {}, source = null) {
  const ranges = options.ranges || {};
  const sourceOpts = options.source || {};
  const strings = cacheableStringsOptions(options.strings);
  return JSON.stringify({
    sliceIndex: normalizeScalar(options.sliceIndex),
    // The FAT page-alignment policy is part of the result's semantic authority:
    // a relaxed (`strictPageAlignment === false`) parse runs `validateFatSlice`
    // under a weaker contract than the strict default (#6316). Cache identity
    // must therefore discriminate it, or a relaxed-populated slice would be
    // served to a strict caller (or the strict default) without re-validation.
    strictPageAlignment: options.strictPageAlignment !== false,
    strings,
    dyldCache: dyldCacheKey(options.dyldCache),
    sourceContent: sourceContentIdentity(source),
    metadataLimits: resolveMachOMetadataLimits(options.metadataLimits || {}, options.pointersOnly),
    pointersOnly: options.pointersOnly === true,
    source: {
      maxReadLength: normalizeScalar(sourceOpts.maxReadLength),
    },
    ranges: {
      prefetch: options.prefetch !== false && ranges.prefetch !== false,
      maxParserPasses: normalizeScalar(ranges.maxParserPasses),
      pageSize: normalizeScalar(ranges.pageSize),
      maxPageSize: normalizeScalar(ranges.maxPageSize),
      maxCachedBytes: normalizeScalar(ranges.maxCachedBytes),
      maxReads: normalizeScalar(ranges.maxReads),
      // REG-T3-READ-RESERVE (tests/issue-2516-macho-slice-parse-reuse.mjs):
      // a slice parsed with zero extra reads cannot satisfy an allowance
      // of one or hide the validation failure for a negative limit.
      maxSpeculativeReads: normalizeScalar(ranges.maxSpeculativeReads ?? 0),
      maxTotalBytes: normalizeScalar(ranges.maxTotalBytes),
    },
  });
}

function sourceCache(source) {
  let cache = CACHE.get(source);
  if (!cache) {
    cache = new Map();
    CACHE.set(source, cache);
  }
  return cache;
}

export function waitForMachOProducer(entry, signal, onProgress = null, project = value => value) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  // Track each waiter separately. A shared callback function may be used by
  // multiple consumers; removing one waiter must not detach the other.
  const observer = typeof onProgress === 'function' ? { callback:onProgress } : null;
  if (observer) entry.progressObservers.add(observer);
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let done = false;
    const detach = () => {
      signal?.removeEventListener('abort', onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (observer) entry.progressObservers.delete(observer);
    };
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      detach();
      fn(value);
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      detach();
      if (!entry.settled && entry.waiters === 0) {
        entry.retire();
        entry.controller.abort('macho-slice-no-consumers');
      }
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once:true });
    /* Issue #5263: the initial aborted check happened before registration, so
       an abort landing in that window never dispatches (AbortSignals do not
       replay past events). Re-check after the listener is in place — the
       done flag keeps a real event delivery and this re-check mutually
       idempotent. */
    if (signal?.aborted) { onAbort(); return; }
    entry.promise.then((value) => {
      if (done) return;
      try { finish(resolve, project(value)); }
      catch (error) { finish(reject, error); }
    }, (error) => finish(reject, error));
  });
}

export function parseMachOSource(input, options = {}, prefix = null, rangeOptions = options.ranges || {}) {
  /* Cache only source-backed selected-slice requests.  Whole-container parsing
     is intentionally left to openBinarySource(), and non-object inputs cannot
     provide stable source identity. */
  const effectiveRangeOptions = rangeOptions ?? options.ranges ?? {};
  const source = input && (typeof input === 'object' || typeof input === 'function') ? input : null;
  // Only immutable ByteSources have stable identity worth caching: a mutable
  // Uint8Array/ArrayBuffer input (MemoryByteSource keeps the caller's buffer
  // by reference) can change between calls while the cached image still
  // reflects the old bytes — the cache would launder that mismatch into a
  // "confirmed" parse (#5536).
  const isDirectBuffer = input instanceof Uint8Array || input instanceof ArrayBuffer || ArrayBuffer.isView(input) || (typeof Blob !== 'undefined' && input instanceof Blob);
  const isCustomMutable = source && source.mutable === true && sourceContentIdentity(source) === null;
  const cacheable = !!source && !isDirectBuffer && !isCustomMutable;
  const selected = options.sliceIndex != null;
  if (!source || !cacheable || !selected || prefix != null) return parseMachOSourceRaw(input, options, prefix, effectiveRangeOptions);

  const signal = options.signal ?? null;
  // An already-aborted caller must not mint a cache entry: the producer would
  // run the whole parse with zero live waiters (#5735).
  if (signal?.aborted) return Promise.reject(abortError(signal));

  const cache = sourceCache(source);
  const key = cacheKey({ ...options, ranges:effectiveRangeOptions }, source);
  let entry = cache.get(key);
  if (entry && (entry.retired || entry.controller.signal.aborted)) {
    if (cache.get(key) === entry) cache.delete(key);
    entry = null;
  } else if (entry) {
    cache.delete(key);
    cache.set(key, entry);
  }
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, waiters:0, settled:false, retired:false, promise:null, retire:null, progressObservers:new Set() };
    entry.retire = () => {
      if (entry.retired) return;
      entry.retired = true;
      if (cache.get(key) === entry) cache.delete(key);
    };
    const dispatchProgress = (event) => {
      for (const observer of entry.progressObservers) {
        try { observer.callback(event); } catch { /* one broken observer must not fail the shared parse */ }
      }
    };
    const producerRanges = producerRangeOptions(effectiveRangeOptions);
    const producerOptions = {
      ...options,
      signal:controller.signal,
      ranges:producerRanges,
      strings:producerStringsOptions(options.strings, dispatchProgress, controller.signal),
    };
    entry.promise = parseMachOSourceRaw(input, producerOptions, null, producerRanges)
      .then((image) => {
        entry.settled = true;
        // REG-MACHO-RETRY (tests/issue-2516-macho-slice-parse-reuse.mjs):
        // share a records:0 producer with its live waiters only. A later
        // request must be able to retry incomplete work on the same source.
        if (controller.signal.aborted || machOParseIncomplete(image)) entry.retire();
        return image;
      })
      .catch((error) => {
        entry.retire();
        throw error;
      });
    entry.promise.catch(() => {});
    if (cache.size >= 32) {
      for (const [oldKey, oldEntry] of cache) {
        if (oldEntry.waiters === 0) {
          cache.delete(oldKey);
          if (cache.size < 32) break;
        }
      }
    }
    cache.set(key, entry);
  }
  return waitForMachOProducer(entry, signal, options.strings?.onProgress ?? null, cloneCachedArtifact);
}

export function clearMachOSourceCache(source) {
  if (source && (typeof source === 'object' || typeof source === 'function')) CACHE.delete(source);
}

export const __machoSourceCacheForTests = Object.freeze({ cacheKey });
