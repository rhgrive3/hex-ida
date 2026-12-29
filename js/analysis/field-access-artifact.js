import { engineRequired } from '../core/hex-engine-bridge.js';

const CACHE = new WeakMap();

function abortError(signal, fallback = 'Field-access search aborted') {
  if (signal?.reason instanceof Error) return signal.reason;
  const reason = signal?.reason !== undefined ? signal.reason : fallback;
  const error = new Error(String(reason));
  error.name = 'AbortError';
  return error;
}

function resultState(result) {
  const unsupported = result?.unsupported === true;
  const truncated = result?.truncated === true;
  const capped = result?.capped === true;
  const cancelled = result?.cancelled === true;
  const complete = result?.complete === true && !truncated && !capped && !cancelled && !unsupported;
  return {
    complete,
    ...(truncated ? { truncated:true } : {}),
    ...(capped ? { capped:true } : {}),
    ...(cancelled ? { cancelled:true } : {}),
    ...(unsupported ? { unsupported:true } : {}),
    reason:complete ? null : (result?.reason || result?.incompleteReason || result?.truncationReason || (cancelled ? 'field-access-cancelled' : capped ? 'field-access-result-budget' : unsupported ? 'field-access-unsupported' : 'field-access-incomplete')),
  };
}

function backendGeneration(backend) {
  try {
    const generation = backend?.analysisEpoch;
    return Number.isSafeInteger(generation) && generation >= 0 ? generation : null;
  } catch {
    return null;
  }
}

function cacheFor(backend) {
  const generation = backendGeneration(backend);
  if (generation == null) {
    CACHE.delete(backend);
    return new Map();
  }
  let state = CACHE.get(backend);
  if (!state || state.generation !== generation) {
    state = { generation, entries:new Map() };
    CACHE.set(backend, state);
  }
  return state.entries;
}

function canonicalRegionId(region) {
  const regionId = region?.id;
  if (typeof regionId !== 'string' || regionId.length === 0) throw new TypeError('field-access-region-id-invalid');
  return regionId;
}

function canonicalOffset(offset) {
  if (typeof offset === 'bigint') return offset;
  if (typeof offset === 'number' && Number.isSafeInteger(offset)) return BigInt(offset);
  throw new TypeError('field-access-offset-invalid');
}

function canonicalSize(size) {
  if (size == null) return 0;
  if (typeof size === 'bigint') {
    if (size < 0n) throw new TypeError('field-access-size-invalid');
    return size <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(size) : size;
  }
  if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0) return size === 0 ? 0 : size;
  throw new TypeError('field-access-size-invalid');
}

function canonicalRequest(region, offset, size) {
  return Object.freeze({
    regionId:canonicalRegionId(region),
    offset:canonicalOffset(offset),
    size:canonicalSize(size),
  });
}

function artifactKey(request) {
  return `${request.regionId}:${request.offset}:${request.size}`;
}

function validBackendResult(result) {
  if (result == null || typeof result !== 'object' || Array.isArray(result)) return false;
  if (!Array.isArray(result.results)) return false;
  for (const field of ['complete', 'truncated', 'unsupported', 'capped', 'cancelled']) {
    if (result[field] != null && typeof result[field] !== 'boolean') return false;
  }
  return true;
}

function entryFor(backend, requestParams, autoWasm) {
  const map = cacheFor(backend);
  const key = artifactKey(requestParams) + (autoWasm ? ':engine' : '');
  let entry = map.get(key);
  if (entry?.retired === true) {
    if (map.get(key) === entry) map.delete(key);
    entry = null;
  }
  if (entry) return entry;

  const request = backend.fieldAccess(autoWasm ? { ...requestParams, autoWasm } : requestParams);
  entry = { request, waiters:0, result:null, promise:null, retired:false, retire:null };
  entry.retire = () => {
    if (entry.retired) return;
    entry.retired = true;
    if (map.get(key) === entry) map.delete(key);
  };
  entry.promise = Promise.resolve(request)
    .then((result) => {
      if (!validBackendResult(result)) throw new TypeError('field-access-invalid-result');
      const state = resultState(result);
      const artifact = Object.freeze({
        regionId:requestParams.regionId,
        results:Object.freeze(result.results.map((row) => Object.freeze({ ...row, regionId:requestParams.regionId }))),
        ...state,
      });
      if (result.cancelled === true) {
        entry.retire();
        return artifact;
      }
      entry.result = artifact;
      return artifact;
    })
    .catch((error) => {
      if (!entry.result) entry.retire();
      throw error;
    });
  entry.promise.catch(() => {});
  if (map.size >= 256) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, entry);
  return entry;
}

/**
 * @param {any} backend @param {any} region @param {any} offset @param {any} size
 * @param {{ signal?: AbortSignal | null, autoWasm?: boolean }} [options]
 */
export function fieldAccessRegion(backend, region, offset, size, { signal, autoWasm = false } = {}) {
  if (!backend || region?.id == null || region.id === '') return Promise.resolve({ regionId:region?.id || null, results:[], complete:false, reason:'field-access-unavailable' });
  if (signal?.aborted) return Promise.reject(abortError(signal));
  const requestParams = canonicalRequest(region, offset, size);
  const entry = entryFor(backend, requestParams, autoWasm);
  if (entry.result) return Promise.resolve(entry.result);
  entry.waiters++;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      entry.waiters = Math.max(0, entry.waiters - 1);
      fn(value);
    };
    const onAbort = () => {
      finish(reject, abortError(signal));
      if (entry.waiters === 0 && !entry.result && !entry.retired && typeof entry.request?.cancel === 'function') {
        entry.retire();
        try { entry.request.cancel(); } catch { /* best-effort cancel */ }
      }
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once:true });
    if (signal?.aborted) { onAbort(); return; }
    entry.promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

function executableRegions(app) {
  return (app?.store?.get?.('regions') || []).filter((region) => {
    if (!region?.exec || !region?.id) return false;
    try { return BigInt(region.size ?? region.declaredSize ?? 0) > 0n; } catch { return false; }
  });
}

function aggregate(parts, regions, completedIds) {
  const results = [];
  const reasons = [];
  const scannedRegionIds = [];
  const seenRegionIds = new Set();
  let sourcesComplete = true;
  for (const region of regions) {
    if (seenRegionIds.has(region.id) || !completedIds.has(region.id)) continue;
    seenRegionIds.add(region.id);
    const part = parts.get(region.id);
    if (!part) continue;
    scannedRegionIds.push(region.id);
    results.push(...part.results);
    if (!part.complete) { sourcesComplete = false; if (part.reason) reasons.push(part.reason); }
  }
  const unscannedRegionIds = regions.map((region) => region.id).filter((id) => !completedIds.has(id));
  const complete = unscannedRegionIds.length === 0 && sourcesComplete;
  return Object.freeze({
    results:Object.freeze(results),
    complete,
    scannedRegionIds:Object.freeze(scannedRegionIds),
    unscannedRegionIds:Object.freeze(unscannedRegionIds),
    reason:complete ? null : (reasons[0] || (unscannedRegionIds.length ? 'regions-pending' : 'field-access-incomplete')),
  });
}

export async function fieldAccessAcrossExecutableRegions(app, offset, size, {
  signal = null,
  concurrency = 2,
  onPartial = null,
} = {}) {
  const regions = executableRegions(app);
  if (!regions.length) return aggregate(new Map(), [], new Set());
  const currentId = app?.codeRegion?.()?.id;
  regions.sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId));

  const autoWasm = engineRequired(app);
  const parts = new Map();
  const completedIds = new Set();
  const publish = () => {
    if (typeof onPartial === 'function') onPartial(aggregate(parts, regions, completedIds));
  };
  const runOne = async (region) => {
    if (signal?.aborted) throw abortError(signal);
    const part = await fieldAccessRegion(app.backend, region, offset, size, { signal, autoWasm });
    parts.set(region.id, part);
    completedIds.add(region.id);
    publish();
  };

  // The active region is the fast path. Publish it before starting the bounded
  // background expansion so first useful evidence does not wait for the whole binary.
  await runOne(regions[0]);
  const rest = regions.slice(1);
  let cursor = 0;
  // Only primitive finite numbers may become the worker authority; structured
  // or boolean values fall back to the published default of 2 (#5433).
  const requestedConcurrency = typeof concurrency === 'number' && Number.isFinite(concurrency) ? concurrency : 2;
  const workerCount = Math.max(1, Math.min(Math.floor(requestedConcurrency), 3, rest.length || 1));
  const workers = Array.from({ length:workerCount }, async () => {
    while (cursor < rest.length) {
      const index = cursor++;
      await runOne(rest[index]);
    }
  });
  await Promise.all(workers);
  return aggregate(parts, regions, completedIds);
}

export function clearFieldAccessArtifacts(backend) {
  if (backend) CACHE.delete(backend);
}
