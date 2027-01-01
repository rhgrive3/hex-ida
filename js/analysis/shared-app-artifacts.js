import { recordFallback } from '../core/wasm-telemetry.js';
import { nextTurn } from '../core/steps.js';
import { createProgramScanBudget } from '../core/budgets/region-scan.js';
import { engineRequired, requestUsesEngine } from '../core/hex-engine-bridge.js';
import { isStringCandidate } from '../binary/region-lookup.js';
import { globalReferenceBatches, scanOrderOps, referenceWindow } from './auto-structure-wasm.js';
import { STRING_SCAN_BUDGET, StringCollectionBudget, canReplayStringCursor, resumeRequestedStrings, CompactStringTable, computeStringBatchBudget, createStringCursor, scanStringBatch } from '../string-budget.js';
import { artifactSourceGeneration, sourceObjectId, ProgramIndex, mergeProgramScans, PROGRAM_MERGE_LIMITS } from '../program.js';
import { investigationServiceFor } from './investigation-service.js';
import { buildNoreturnContinuationProposal } from './discovery/noreturn-refinement.js';
import { commitFunctionTopologyRefinement } from './discovery/topology-refinement-transaction.js';
import { registerProgramMode, trackProgramPublication, waitForInteractive } from './interactive-priority.js';

const INSTALL_VERSION = 'shared-app-artifacts/v3';
const STRING_ENTRIES = new WeakMap();
const PROGRAM_ENTRIES = new WeakMap();
const PROGRAM_ATTEMPTS = new WeakMap();
const DISCOVERY_ONLY_GRAPHS = new WeakMap();
const REF_YIELD_EVERY = 16_384;

function abortError(signal, fallback = 'Analysis consumer aborted') {
  const error = signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || fallback));
  if (!error.name || error.name === 'Error') error.name = 'AbortError';
  if (!error.code) error.code = 'ABORT_ERR';
  return error;
}
function throwIfAborted(signal) { if (signal?.aborted) throw abortError(signal); }
function normalizeOptions(app, value) {
  if (typeof value === 'function') return { autoWasm:engineRequired(app), onProgress:value, signal:null, priority:'user-visible', budget:null };
  const options = value && typeof value === 'object' ? value : {};
  return {
    autoWasm:requestUsesEngine(app, options),
    signal:options.signal ?? null,
    onProgramBound:typeof options.onProgramBound === 'function' ? options.onProgramBound : null,
    onProgress:typeof options.onProgress === 'function' ? options.onProgress : null,
    priority:options.priority ?? 'user-visible',
    budget:options.budget ?? null,
  };
}
function producerOptions(options = {}) {
  return Object.freeze({
    priority:options.priority ?? 'user-visible',
    // Budget remains consumer metadata. It is forwarded to dependency producers
    // that understand the contract, but never used here to shrink canonical
    // string/function/reference denominators.
    budget:options.budget ?? null,
  });
}
function mapFor(root, app) {
  let map = root.get(app);
  if (!map) { map = new Map(); root.set(app, map); }
  return map;
}
function evictSettledEntry(root, app, key, entry) {
  if (!entry.evictWhenSettled) return;
  const map = mapFor(root, app);
  if (map.get(key) === entry) map.delete(key);
}
function pruneStaleEntries(root, app, epoch, artifact, sourceGeneration = null) {
  const map = mapFor(root, app);
  for (const [key, entry] of map) {
    if (entry.epoch === epoch && entry.artifact === artifact
      && (sourceGeneration === null || entry.sourceGeneration === sourceGeneration)) continue;
    entry.evictWhenSettled = true;
    if (entry.settled) {
      map.delete(key);
      continue;
    }
    if (entry.waiters === 0) {
      if (!entry.controller.signal.aborted) entry.controller.abort('stale-epoch');
      map.delete(key);
      entry.promise?.catch?.(() => { /* no waiters left: swallow stale abort */ });
    }
  }
  return map;
}
// A map entry is reusable only while it can still serve the next consumer:
// an aborted-but-unsettled entry is doomed and would infect newcomers with
// the old rejection (#5349), while a settled retryable-incomplete entry must
// not pin precision loss when a retry could upgrade it (#5312, #5337).
function liveEntry(map, key, entry) {
  if (!entry) return null;
  if ((!entry.settled && entry.controller.signal.aborted)
    || (entry.settled && entry.retryableIncomplete === true)) {
    if (map.get(key) === entry) map.delete(key);
    return null;
  }
  return entry;
}
function publishProgress(entry, value) {
  // Observers may synchronously switch the session while other observers
  // remain subscribed. Recheck before each delivery.
  const canPublish = () => !entry.settled && !entry.controller.signal.aborted
    && entry.progressIsCurrent();
  if (!canPublish()) return;
  for (const subscriber of entry.subscribers) {
    if (!canPublish()) break;
    if (subscriber.signal?.aborted) continue;
    try { subscriber.onProgress?.(value); } catch { /* observer only */ }
  }
}
// REG-QUESTION-OWNERS (tests/investigation-metadata-readiness.test.mjs):
// a question can join after discovery. Notify it once while the binding
// still holds, and isolate observer errors from the other graph consumers.
async function notifyProgramBound(entry, subscriber) {
  if (!subscriber.onProgramBound || subscriber.signal?.aborted || entry.settled
      || entry.controller.signal.aborted || !entry.progressIsCurrent()) return;
  const notify = subscriber.onProgramBound;
  subscriber.onProgramBound = null;
  try { await notify(); }
  catch (error) { recordFallback('shared-program:binding-observer', error); }
}
function attach(entry, options) {
  if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
  const subscriber = { onProgress:options.onProgress, onProgramBound:options.onProgramBound, priority:options.priority, budget:options.budget, signal:options.signal };
  entry.subscribers.add(subscriber);
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value, cancelled = false) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener?.('abort', onAbort);
      entry.subscribers.delete(subscriber);
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (cancelled && entry.waiters === 0 && !entry.settled && !entry.controller.signal.aborted) {
        entry.promise?.catch?.(() => {});
        entry.controller.abort(options.signal?.reason ?? 'no-active-consumers');
      }
      fn(value);
    };
    const onAbort = () => finish(reject, abortError(options.signal), true);
    if (options.signal?.aborted) { onAbort(); return; }
    options.signal?.addEventListener?.('abort', onAbort, { once:true });
    if (options.signal?.aborted) { onAbort(); return; }
    entry.promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
    if (entry.programBound) void notifyProgramBound(entry, subscriber);
  });
}
function finishOnce(signal, onAbort) {
  let settled = false;
  return (fn, value) => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener?.('abort', onAbort);
    fn(value);
  };
}

function requestWithSignal(request, signal) {
  if (signal?.aborted) {
    if (request && typeof request.then === 'function') Promise.resolve(request).catch(() => {});
    try { request?.cancel?.(); } catch { /* best effort */ }
    return Promise.reject(abortError(signal));
  }
  if (!request || typeof request.then !== 'function') return Promise.resolve(request);
  const settledRequest = Promise.resolve(request);
  settledRequest.catch(() => {});
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      try { request.cancel?.(); } catch { /* best effort */ }
      finish(reject, abortError(signal));
    };
    const finish = finishOnce(signal, onAbort);
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once:true });
    if (signal?.aborted) { onAbort(); return; }
    Promise.resolve(request).then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}
function yieldMainRealm(signal) {
  throwIfAborted(signal);
  // REG-INDEX-TURNS (tests/wasm-worker-strings.test.mjs): a cold index of
  // 142,505 strings yields 138 times before publishing. Clamped timers
  // add a delay to each batch. Use the same task queue as ranking and
  // keep immediate cancellation, including during listener registration.
  if (typeof MessageChannel === 'function') {
    return requestWithSignal(nextTurn(), signal);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => finish(reject, abortError(signal));
    const finish = finishOnce(signal, onAbort);
    signal?.addEventListener?.('abort', onAbort, { once:true });
    if (signal?.aborted) { onAbort(); return; }
    setTimeout(() => finish(resolve), 0);
  });
}
function epochOf(app) { return Number(app?.backend?.gen ?? app?.analysisEpoch ?? -1); }
function artifactIdentityOf(app) {
  const binaryId = typeof app?.backend?.binaryId === 'string' ? app.backend.binaryId : '';
  const rawSlice = storeValue(app, 'sliceIndex');
  const sliceIndex = rawSlice == null || rawSlice === -1
    ? -1
    : (typeof rawSlice === 'number' && Number.isSafeInteger(rawSlice) && rawSlice >= 0 ? rawSlice : -1);
  return `${binaryId}|slice:${sliceIndex}`;
}
function sameArtifactOrSettled(initial, current) {
  if (initial === current) return true;
  return typeof initial === 'string' && initial.startsWith('|slice:') && typeof current === 'string' && current.endsWith(initial);
}
function symbolsGenerationOf(app) { return app?.symbols?.gen ?? 0; }
export { artifactSourceGeneration };
function programArchitecture(app) {
  return storeValue(app, 'architecture') || app.currentSlice?.()?.capability?.architecture || 'unknown';
}
// REG-SCAN-ARCH (ux-review-51-staged-auto-analysis.test.mjs): the decoder
// can change without changing the epoch, slice, or function-discovery key.
// Bind the producer, its published graph and discovery retries together.
function programArtifactIdentity(app, architecture = programArchitecture(app)) {
  return `${artifactIdentityOf(app)}|arch:${architecture}`;
}
// REG-AUTO-CACHE: never attach an automatic consumer to an in-flight
// manual scan. A manual producer can restart in JS after a rejected block.
function programCacheKey(epoch, artifact, symbolsGeneration, key, sourceGeneration, strict) {
  return `${epoch}:${artifact}:${symbolsGeneration}:${key}:${sourceGeneration}:${+!!strict}`;
}
export async function ensureCurrentProgram(app, options = {}, isCurrent = () => true) {
  // A shared ProgramIndex is intentionally generation-bound: if another
  // producer refines symbols while the scan is running, the old producer must
  // reject rather than publish against stale symbols. That race is expected
  // during user-visible investigation (for example metadata/background symbol
  // refinement), so absorb the internal stale verdict here and rebind to the
  // newest generation instead of surfacing it as "Analysis failed".
  //
  // Keep retries bounded: a continuously mutating symbol table is a real
  // instability and must not turn one UI action into an unbounded rescan loop.
  const MAX_STALE_SYMBOL_RETRIES = 3;
  const run = (attempt) => {
    throwIfAborted(options?.signal ?? null);
    const retry = error => {
      const retryable = error?.stale === true && error.message === 'stale shared program symbols';
      if (!retryable || attempt >= MAX_STALE_SYMBOL_RETRIES || !isCurrent()) throw error;
      return run(attempt + 1);
    };
    let request;
    try { request = app.ensureProgram(options); }
    catch (error) { return retry(error); }
    const publication = Promise.resolve(request).catch(retry);
    // REG-CALLS-OVERLAP (scan-parallel-equivalence.test.mjs): a manual
    // scan may own programBusy when a waiter joins the automatic scan.
    // Direct producers return the attempt itself, shared ones wrap it.
    // REG-CALLS-JOIN (#10211): a manual Most Called request has no
    // priority but can also retry while Calls is showing its preview.
    if (request?.then) {
      trackProgramPublication(PROGRAM_ATTEMPTS.get(request) ?? request, publication);
    }
    return publication;
  };
  return run(0);
}
function storeValue(app, key) { try { return app?.store?.get?.(key) ?? null; } catch { return null; } }
function stringPriority(region) {
  const section = region?.section || '';
  if (region?.cstrings || /^__(cstring|objc_methname|objc_classname|swift5_reflstr|oslogstring)$/.test(section)) return 0;
  if (/string|objc_method|objc_class|ustring/i.test(section)) return 1;
  return 2;
}
function stringTargets(app) {
  return (storeValue(app, 'regions') || []).filter((region) => {
    try {
      return BigInt(region?.size ?? 0) > 0n &&
        isStringCandidate(region);
    } catch { return false; }
  }).sort((a, b) => stringPriority(a) - stringPriority(b));
}
function executableRegions(app) {
  const source = typeof app?.programRegions === 'function'
    ? app.programRegions()
    : (storeValue(app, 'regions') || []).filter((region) => region?.exec === true);
  return Array.from(source || []).filter((region) => {
    try { return region?.exec === true && BigInt(region.size ?? 0) > 0n; } catch { return false; }
  });
}
function standardDataSection(section) {
  if (typeof section !== 'string') return false;
  // Mach-O names retained from the original classifier, plus the common
  // pointer/TLS data families. ELF/PE use dot-prefixed section names; anchor
  // those families so e.g. `.metadata` cannot match merely because it contains
  // the word `data` (#4311).
  // REG-GLOBAL-SLOTS: read-only Objective-C reference tables also contribute counts.
  if (section === '__objc_classrefs' || section === '__objc_superrefs') return true;
  if (/^(?:__data(?:$|_)|__bss(?:$|_)|__common(?:$|_)|__const(?:$|_)|__cfstring(?:$|_)|__objc_(?:ivar|const|data)(?:$|_)|__got(?:$|_)|__la_symbol_ptr(?:$|_)|__nl_symbol_ptr(?:$|_)|__mod_(?:init|term)_func(?:$|_)|__thread_(?:data|bss|vars)(?:$|_))/.test(section)) return true;
  return /^\.(?:data(?:[.$]|$)|bss(?:\.|$)|rodata(?:\.|$)|rdata(?:[.$]|$)|sdata(?:\.|$)|sbss(?:\.|$)|tdata(?:\.|$)|tbss(?:\.|$)|got(?:\.|$)|init_array(?:\.|$)|fini_array(?:\.|$)|ctors(?:\.|$)|dtors(?:\.|$))/.test(section);
}
function classifyDataRegion(region) {
  if (region?.exec === true) return { include:false, complete:true };
  if (region?.exec !== false) return { include:false, complete:false };
  let size;
  try { size = BigInt(region?.declaredSize ?? region?.size ?? 0); }
  catch { return { include:false, complete:false }; }
  if (size < 0n) return { include:false, complete:false };
  if (size === 0n) return { include:false, complete:true };

  // Prefer format-independent region metadata emitted by regionsForImage().
  // Writable and zero-fill storage is data regardless of object-file naming.
  if (region?.write === true || region?.zerofill === true) return { include:true, complete:true };
  if (standardDataSection(region?.section)) return { include:true, complete:true };

  // Read/write permissions alone cannot prove that an unfamiliar read-only
  // section is not global data (custom constant sections are common). If the
  // canonical metadata or the name classifier cannot establish membership,
  // keep the observed counts but fail closed on aggregate completeness.
  return { include:false, complete:false };
}
function dataRanges(app) {
  const source = storeValue(app, 'regions');
  if (!Array.isArray(source)) return { ranges:[], complete:false };
  const ranges = [];
  let complete = true;
  for (const region of source) {
    const classification = classifyDataRegion(region);
    if (!classification.complete) complete = false;
    if (!classification.include) continue;
    try {
      const lo = BigInt(region.vmAddr);
      const hi = lo + BigInt(region.declaredSize ?? region.size ?? 0);
      if (lo >= 0n && hi > lo) ranges.push({ region, lo, hi });
      else complete = false;
    } catch { complete = false; }
  }
  ranges.sort((a, b) => a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0);
  return { ranges, complete };
}
function dataRangeFor(ranges, address) {
  let lo = 0, hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid];
    if (address < range.lo) hi = mid - 1;
    else if (address >= range.hi) lo = mid + 1;
    else return range;
  }
  return null;
}
function boundedRefCount(scan) {
  const requested = Number.isSafeInteger(scan?.refCount) ? scan.refCount : (scan?.refTo?.length || 0);
  return Math.max(0, Math.min(requested, scan?.refFrom?.length || 0, scan?.refTo?.length || 0, scan?.refKind?.length || 0));
}
async function accumulateGlobalRefs(counts, scan, ranges, { signal = null, yieldEvery = null, autoWasm = false, backgroundApp = null } = {}) {
  const count = boundedRefCount(scan);
  if (!ranges?.length) {
    if (count > 0) throwIfAborted(signal);
    return count;
  }
  if (autoWasm && count) {
    const classify = globalReferenceBatches(ranges, true);
    // REG-AUTO-REF-YIELD (tests/wasm-worker-strings.test.mjs): even with a
    // frozen clock, a 32,769th reference must wait for pending cancellation.
    const batchSize = 32_768;
    for (let base = 0; base < count; base += batchSize) {
      throwIfAborted(signal);
      const end = Math.min(base + batchSize, count);
      const refs = referenceWindow(scan.refTo, base, end);
      const { hits, width } = classify(refs);
      for (let j=0; j<hits.length; j+=width) {
        const addr = refs[hits[j]], region = ranges[hits[j+1]].region;
        const key = addr.toString(), previous = counts.get(key);
        const refsAtAddress = width===3 ? hits[j+2] : 1;
        if (previous) previous.refs += refsAtAddress;
        else counts.set(key, { addr, refs:refsAtAddress, region:region.name || region.section || region.id || '' });
      }
      if (end < count) {
        await yieldMainRealm(signal);
        if (backgroundApp) await waitForInteractive(backgroundApp, signal);
      }
    }
    return count;
  }
  const explicitCadence = yieldEvery != null ? Math.max(1, Number(yieldEvery) || REF_YIELD_EVERY) : null;
  const now = explicitCadence == null
    ? (typeof performance !== 'undefined' && typeof performance.now === 'function' ? () => performance.now() : Date.now)
    : null;
  let lastYield = now ? now() : 0;
  let cachedRange = null;
  const refTo = scan.refTo;
  for (let index = 0; index < count; index++) {
    if (signal?.aborted) throw abortError(signal);
    const raw = refTo[index];
    const address = typeof raw === 'bigint' ? raw : BigInt(raw);
    let region = null;
    if (cachedRange && address >= cachedRange.lo && address < cachedRange.hi) {
      region = cachedRange.region;
    } else {
      const matched = dataRangeFor(ranges, address);
      if (matched) {
        cachedRange = matched;
        region = matched.region;
      }
    }
    if (region) {
      const key = address.toString();
      const previous = counts.get(key);
      if (previous) previous.refs++;
      else counts.set(key, { addr:address, refs:1, region:region.name || region.section || region.id || '' });
    }
    if (explicitCadence != null) {
      if (index > 0 && index % explicitCadence === 0) await yieldMainRealm(signal);
    } else if (index > 0 && (index & 0xfff) === 0 && (now() - lastYield) >= 16) {
      await yieldMainRealm(signal);
      lastYield = now();
    }
  }
  return count;
}
function statsFor(program, counts, scannedRefs, metadata = {}, rangeClassificationComplete = true) {
  const graph = program?.graphCompleteness;
  const programComplete = !!program && program.unsupported !== true && program.refsCapped !== true && program.completeness?.complete !== false && graph?.refsComplete !== false;
  const complete = programComplete && rangeClassificationComplete;
  return Object.freeze({
    counts,
    scannedRefs,
    complete,
    reason:complete ? null : (!programComplete
      ? (program?.queryIncompleteReason || graph?.reasons?.[0] || (program?.refsCapped ? 'refs-source-capped' : 'program-analysis-incomplete'))
      : 'global-data-range-classification-incomplete'),
    producer:'program-region-ref-aggregate/v1',
    producerPriority:metadata.priority ?? 'user-visible',
    producerBudgetSupplied:metadata.budget != null,
  });
}
function canonicalStringResultRows(result) {
  try {
    const rows = result?.results;
    return Array.isArray(rows) ? [...rows] : null;
  } catch { return null; }
}
function canonicalStringResultRow(item) {
  try {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
    const addr = item.addr;
    const text = item.text;
    if (typeof addr !== 'bigint' || addr < 0n || typeof text !== 'string') return null;
    return { addr, text };
  } catch { return null; }
}

// REG-STRING-FETCH-STATUS (tests/wasm-worker-strings.test.mjs): a 32-byte
// prefix with status:"partial" is a gap even without a complete boolean.
function partialFetch(value) {
  return value?.partial === true || value?.truncated === true || value?.status === 'partial'
    || value?.completeness === 'partial' || value?.completeness?.complete === false;
}

function createStringEntry(app, key, initialOptions = {}, previous = null) {
  const controller = new AbortController();
  const epoch = epochOf(app);
  const artifact = artifactIdentityOf(app);
  const sourceGeneration = artifactSourceGeneration(app);
  const isCurrent = () => sourceGeneration === artifactSourceGeneration(app)
    && epoch === epochOf(app) && sameArtifactOrSettled(artifact, artifactIdentityOf(app));
  const entry = {
    controller, waiters:0, settled:false, subscribers:new Set(), result:null, promise:null,
    producerOptions:producerOptions(initialOptions), retryableIncomplete:false,
    epoch, artifact, sourceGeneration, progressIsCurrent:isCurrent, evictWhenSettled:false,
  };
  entry.promise = (async () => {
    // REG-10194-RESUME (wasm-worker-strings): the overview used to replay
    // 23,145 rows. Resume the same ordered regions, staging the new batch
    // separately so an aborted scan cannot mutate a published snapshot.
    const targets = previous?.resume.targets ?? stringTargets(app);
    const current = storeValue(app, 'currentRegion');
    if (!targets.length && current && !current.stringMetadata && current.size > 0n) targets.push(current);
    const totalInputBytes = targets.reduce((sum, r) => sum + Number(r?.size || 0), 0);
    const batchConfig = computeStringBatchBudget(totalInputBytes, STRING_SCAN_BUDGET);
    const sliceIndex = Number(storeValue(app, 'sliceIndex') ?? -1);
    const table = new CompactStringTable();
    const retainedBudget = new StringCollectionBudget();
    retainedBudget.estimatedHeap = previous?.result.estimatedHeapBytes ?? 0;
    const cursor = createStringCursor(previous?.resume.cursor ?? { epoch, sliceIndex });
    const backendReasons = new Set(previous?.resume.backendReasons);
    let res;
    try {
      res = await scanStringBatch({
        backend: app.backend,
        targets,
        table,
        cursor,
        batchConfig,
        signal: controller.signal,
        epoch,
        priorGaps:previous?.resume.gaps,
        autoWasm:initialOptions.autoWasm,
        validateRow: canonicalStringResultRow,
        retainedBudget,
        maxWorkBytes:initialOptions.maxWorkBytes,
        yieldTask:yieldMainRealm,
        analysisPriority: String(entry.producerOptions.priority || 'user-visible'),
        awaitRequest: async (request, signal) => {
          const value = await requestWithSignal(request, signal);
          const partial = partialFetch(value);
          if (!partial && value?.complete !== false) return value;
          const reasons = value.completeness?.reasons ?? value.reasons;
          if (Array.isArray(reasons)) {
            for (const reason of reasons.slice(0, 64)) {
              if (typeof reason === 'string' && backendReasons.size < 64) backendReasons.add(reason);
            }
          }
          return value.complete === false ? value : { ...value, complete:false };
        },
        isStale: () => !isCurrent(),
        onProgress: (progress) => publishProgress(entry, {
          phase:'strings', region:progress.region,
          done:progress.regionIndex + (progress?.all ? Math.min(1, progress.done / progress.all) : 0), all:targets.length,
        }),
      });
    } catch (error) {
      if (error?.stale === true) throw Object.assign(new Error('stale shared strings'), { stale:true });
      throw error;
    }
    throwIfAborted(controller.signal);
    if (!isCurrent()) throw Object.assign(new Error('stale shared strings'), { stale:true });
    const prefix = previous?.result;
    const rows = prefix ? prefix.slice() : [];
    for (let i = 0; i < table.length; i += 2048) {
      if (i) await yieldMainRealm(controller.signal);
      rows.push(...table.sliceRows(i, i + 2048));
    }
    throwIfAborted(controller.signal);
    if (!isCurrent()) throw Object.assign(new Error('stale shared strings'), { stale:true });
    const advanced = !previous || cursor.regionIndex > previous.resume.cursor.regionIndex
      || cursor.byteOffset > previous.resume.cursor.byteOffset
      || cursor.acceptedInRegion > previous.resume.cursor.acceptedInRegion;
    const canContinue = advanced && !res.retentionLimited && !res.stalled && cursor.regionIndex < targets.length;
    if (canContinue) entry.resume = { targets, cursor, gaps:res.gaps, backendReasons };
    const partialIds = new Set();
    for (const [index, gap] of res.gaps) {
      if (gap.partial) partialIds.add(targets[index].id);
    }
    if (cursor.byteOffset > 0 && cursor.regionIndex < targets.length) partialIds.add(targets[cursor.regionIndex].id);
    const skippedIds = [...new Set(res.skippedRegions.map((region) => region.id))];
    Object.assign(rows, {
      // REG-STAGE-PARTIAL-RETRY (tests/ux-review-51-staged-auto-analysis.test.mjs):
      // a 32-byte short read can finish the cursor while leaving a gap.
      // Carry the producer's retry decision through the stage cache.
      complete:res.complete, canContinue, backendIncomplete:res.backendIncomplete,
      truncated:res.truncated,
      truncationReason:res.truncationReason,
      scannedBytes:(prefix?.scannedBytes ?? 0) + res.scannedBytes,
      scannedRegions:res.scannedRegions,
      totalRegions:res.totalRegions,
      cursor:res.cursor,
      estimatedHeapBytes:retainedBudget.estimatedHeap,
      requestedBytes:res.requestedBytes,
      skippedRegions:skippedIds,
      partiallyScannedRegions:[...partialIds],
      unscannedRegions:skippedIds.filter(id => !partialIds.has(id)),
      reasons:res.complete ? [] : [...new Set([...backendReasons, res.truncationReason].filter(Boolean))],
      producer:'shared-string-artifact/v1',
      producerPriority:entry.producerOptions.priority,
      producerBudgetSupplied:entry.producerOptions.budget != null,
    });
    // Cache local budget stops until explicit continuation. Retry transient
    // backend partials even when the local budget also ran out (#5337).
    Object.defineProperties(rows, {
      __hexAutoWasm: { value: initialOptions.autoWasm === true, enumerable:false, configurable:true },
      __hexEpoch: { value: epoch, enumerable: false, configurable: true },
      __hexArtifact: { value: artifact, enumerable: false, configurable: true },
      __hexSourceGeneration: { value: sourceGeneration, enumerable: false, configurable: true },
    });
    entry.retryableIncomplete = res.backendIncomplete === true;
    app.stringIndex = rows;
    previous = null; // Do not retain every earlier batch through this entry.
    entry.result = rows;
    return rows;
  })().then((value) => {
    entry.settled = true;
    evictSettledEntry(STRING_ENTRIES, app, key, entry);
    return value;
  }).catch((error) => {
    entry.settled = true;
    const live = mapFor(STRING_ENTRIES, app);
    if (live.get(key) === entry) {
      if (previous && !entry.evictWhenSettled) live.set(key, previous);
      else live.delete(key);
    }
    throw error;
  }).finally(() => {
    if (app.stringsBusyEpoch === epoch && app.stringsBusy === entry.promise) {
      app.stringsBusy = null;
      app.stringsBusyEpoch = -1;
    }
  });
  app.stringsBusyEpoch = epoch;
  app.stringsBusy = entry.promise;
  mapFor(STRING_ENTRIES, app).set(key, entry);
  return entry;
}

// REG-GRAPH-RETRY-LIMITS (tests/ux-review-51-staged-auto-analysis.test.mjs):
// eight sections over 64 MiB exhaust the kind budget on every pass. Only
// these worker diagnostics are permanent. A short read alongside a limit
// still needs another attempt, even if both occur in the same section.
const PERMANENT_SCAN_REASONS = new Set([
  'kind-stat-budget', 'call-edge-memory-budget', 'reference-memory-budget',
  'program-index-memory-budget', 'unsupported-program-analysis',
]);

function createProgramEntry(app, key, regions, architecture, initialOptions = {}) {
  const controller = new AbortController();
  const epoch = epochOf(app);
  const artifact = programArtifactIdentity(app, architecture);
  const sourceGeneration = artifactSourceGeneration(app);
  const isCurrent = () => sourceGeneration === artifactSourceGeneration(app)
    && epoch === epochOf(app) && sameArtifactOrSettled(artifact, programArtifactIdentity(app));
  let boundSymbolsGeneration = null;
  const entry = {
    controller, waiters:0, settled:false, subscribers:new Set(), result:null, promise:null,
    producerOptions:producerOptions(initialOptions), retryableIncomplete:false,
    epoch, artifact, sourceGeneration, evictWhenSettled:false,
    progressIsCurrent: () => isCurrent() && (boundSymbolsGeneration === null || boundSymbolsGeneration === symbolsGenerationOf(app)),
  };
  const requestedSymbolsGeneration = symbolsGenerationOf(app);
  const initialCacheKey = programCacheKey(epoch, artifact, requestedSymbolsGeneration, key, sourceGeneration, initialOptions.autoWasm);
  let cacheKey = initialCacheKey;
  entry.promise = (async () => {
    const primary = regions.find((region) => region.section === '__text') || regions[0];
    const backgroundApp = initialOptions.priority === 'background' ? app : null;
    let discoveryProgressOpen = true;
    const discoveryRequest = app.ensureFunctions?.(primary, {
      autoWasm:initialOptions.autoWasm,
      signal:controller.signal,
      onProgress:(progress) => { if (discoveryProgressOpen) publishProgress(entry, progress); },
      priority:entry.producerOptions.priority,
      budget:entry.producerOptions.budget,
    });
    // Function discovery is itself an asynchronous symbol producer. Adopt the
    // generation it has published when it finishes, then bind the program scan
    // to that generation. Treating only synchronous discovery mutations as
    // owned by this producer makes normal async guessFunctions() additions look
    // like an external refinement and deterministically rejects the first
    // user-visible analysis with `stale shared program symbols`.
    //
    // Changes after this boundary are still rejected below, so a refinement
    // racing the actual program scan cannot publish a projection against stale
    // symbols (#4487).
    let partialDiscovery = false;
    try {
      await discoveryRequest;
    } catch (error) {
      // REG-DISCOVERY-OWNER (ux-review-51-staged-auto-analysis): even
      // same-epoch replacements can belong to a new file or patch set.
      throwIfAborted(controller.signal);
      if (error?.symbolsReplaced && isCurrent()) {
        throw Object.assign(new Error('stale shared program symbols', { cause:error }), { stale:true });
      }
      // REG-DISCOVERY-REPLAY: a capped retry preserves manual completeness.
      if (!initialOptions.autoWasm || error?.code !== 'FUNCTION_DISCOVERY_INCOMPLETE') throw error;
      partialDiscovery = true;
    } finally { discoveryProgressOpen = false; }
    throwIfAborted(controller.signal);
    if (!isCurrent()) throw Object.assign(new Error('stale shared program'), { stale:true });
    // Apple symbol recovery must precede the generation binding and program
    // scan. The production UX replaces App.ensureProgram with this producer.
    await app.recoverRangeAppleMetadata?.({
      autoWasm:initialOptions.autoWasm,
      signal:controller.signal,
      priority:entry.producerOptions.priority,
      budget:entry.producerOptions.budget,
    });
    throwIfAborted(controller.signal);
    if (!isCurrent()) throw Object.assign(new Error('stale shared program'), { stale:true });
    const symbolsGeneration = symbolsGenerationOf(app);
    boundSymbolsGeneration = symbolsGeneration;
    const nextCacheKey = programCacheKey(epoch, artifact, symbolsGeneration, key, sourceGeneration, initialOptions.autoWasm);
    if (nextCacheKey !== initialCacheKey) {
      const live = mapFor(PROGRAM_ENTRIES, app);
      const existing = live.get(nextCacheKey);
      if (existing && existing !== entry) {
        // A newer-generation producer has already claimed this key. Abort early
        // before running redundant region scans.
        throw Object.assign(new Error('stale shared program symbols'), { stale:true });
      }
      if (live.get(initialCacheKey) === entry) live.delete(initialCacheKey);
      cacheKey = nextCacheKey;
      live.set(cacheKey, entry);
    }
    // REG-SCAN-REUSE (ux-review-51-staged-auto-analysis.test.mjs): a complete
    // region scan with unresolved function starts is still partial. Retry
    // discovery above, but reuse its graph only while every input is unchanged.
    const discovery = app.symbols?.functionDiscovery;
    const dataRangeUniverse = dataRanges(app);
    const ranges = dataRangeUniverse.ranges;
    const cached = app.program;
    const stamp = cached && DISCOVERY_ONLY_GRAPHS.get(cached);
    if (stamp && stamp.appId === sourceObjectId(app) && stamp.mapKey === cacheKey && app.programKey === key
        && stamp.symbols === app.symbols && stamp.discovery === discovery
        && (discovery?.attempted === true || discovery?.byteDeferred === true) && discovery.complete === false
        && discovery.discoveryKey === stamp.discoveryKey && app.symbols.functionStartsComplete !== true
        && cached.completeness?.reasons?.length === 1
        && cached.completeness.reasons[0] === 'function-discovery-incomplete'
        && stamp.complete === dataRangeUniverse.complete && stamp.ranges.length === ranges.length
        && stamp.ranges.every((r, i) => r.lo === ranges[i].lo && r.hi === ranges[i].hi)
        && stamp.regions.length === regions.length && stamp.regions.every((r, i) =>
          r.id === regions[i].id && r.size === regions[i].size && r.vmAddr === regions[i].vmAddr
          && r.fileOffset === regions[i].fileOffset)) {
      entry.retryableIncomplete = true;
      entry.result = cached;
      return cached;
    }
    // REG-QUESTION-OWNERS (tests/investigation-metadata-readiness.test.mjs):
    // owners need the recovered names, not the finished graph. Only notify
    // consumers after binding this attempt to the discovered generation.
    entry.programBound = true;
    for (const subscriber of entry.subscribers) void notifyProgramBound(entry, subscriber);
    const scans = [], failures = [];
    let backendIncomplete = false;
    const counts = new Map();
    let scannedRefs = 0;
    const scanBudget = createProgramScanBudget(regions, PROGRAM_MERGE_LIMITS);
    for (let index = 0; index < regions.length; index++) {
      if (backgroundApp) await waitForInteractive(app, controller.signal);
      throwIfAborted(controller.signal);
      if (!isCurrent()) throw Object.assign(new Error('stale shared program'), { stale:true });
      if (symbolsGeneration !== symbolsGenerationOf(app)) throw Object.assign(new Error('stale shared program symbols'), { stale:true });
      const region = regions[index], size = BigInt(region.size);
      // #9993: the installed program route must preserve App's bounded,
      // monotonic region progress (tests/audit-9993-app-state.test.mjs).
      let scanProgressOpen = true, fraction = 0;
      const request = app.backend.scanProgram(region.id, (progress) => {
        if (!scanProgressOpen || controller.signal.aborted) return;
        const { done, all } = progress ?? {};
        if (Number.isFinite(done) && Number.isFinite(all) && all > 0) fraction = Math.max(fraction, Math.min(1, done / all));
        publishProgress(entry, { phase:'program', region:region.id, done:index + fraction, all:regions.length });
      }, {
        architecture,
        ...(initialOptions.autoWasm ? { autoWasm:true } : {}),
        ...scanBudget.nextRegion(size),
        analysisPriority:String(entry.producerOptions.priority || 'user-visible'),
      });
      try {
        const scan = await requestWithSignal(request, controller.signal);
        scanProgressOpen = false;
        if (scan && !scan.cancelled) {
          if (backgroundApp) await waitForInteractive(app, controller.signal);
          // A5-1f (tests/ux-a5-cancel-classtree-pinpoint.test.mjs): a
          // response without exec0's id leaves exec0 unscanned in the merge.
          if (scan.regionId !== region.id) backendIncomplete = true;
          // REG-PROGRAM-FETCH-STATUS (tests/phase7/issues-5312-5337-5349-shared-artifacts.test.mjs):
          // a truncated t1 still contributes its edges, but its source gap
          // must survive the merge and allow the next request to retry.
          if (partialFetch(scan) || scan.complete === false) {
            const reasons = [
              ...(Array.isArray(scan.completeness?.reasons) ? scan.completeness.reasons : []),
              ...(Array.isArray(scan.reasons) ? scan.reasons : []),
              scan.truncationReason,
            ].filter(Boolean);
            // Older responses can report a cap with only a flag.
            backendIncomplete ||= reasons.length
              ? reasons.some(reason => !PERMANENT_SCAN_REASONS.has(reason))
              : !(scan.callsCapped || scan.refsCapped || scan.budgetCapped || scan.unsupported);
            if (!reasons.length) reasons.push('program-region-incomplete');
            for (const reason of reasons) failures.push(`${region.id}:${reason}`);
          }
          scans.push(scan);
          scannedRefs += await accumulateGlobalRefs(counts, scan, ranges, { signal:controller.signal, autoWasm:initialOptions.autoWasm, backgroundApp });
          scanBudget.consume(scan);
        } else {
          backendIncomplete = true;
          failures.push(`${region.id}:program-scan-cancelled`);
        }
      } catch (error) {
        if (controller.signal.aborted || error?.code === 'AUTO_WASM_REQUIRED') throw error;
        backendIncomplete = true;
        failures.push(`${region.id}:program-scan-failed`);
      } finally {
        scanProgressOpen = false;
      }
    }
    if (backgroundApp) await waitForInteractive(app, controller.signal);
    entry.waitingForStarts = app.symbols?.functionStartsComplete !== true;
    if (partialDiscovery || entry.waitingForStarts) failures.push('function-discovery-incomplete');
    throwIfAborted(controller.signal);
    if (!isCurrent()) throw Object.assign(new Error('stale shared program'), { stale:true });
    if (symbolsGeneration !== symbolsGenerationOf(app)) {
      throw Object.assign(new Error('stale shared program symbols'), { stale:true });
    }
    const merged = mergeProgramScans(scans, { regions, reasons:failures, limits:PROGRAM_MERGE_LIMITS, autoWasm:initialOptions.autoWasm === true },
      initialOptions.autoWasm ? scanOrderOps : null);
    // One failed section out of eight must invalidate both caches, even
    // when a different section exhausted its edge allowance (#5312).
    if (backendIncomplete) merged.completeness.backendIncomplete = true;
    const program = new ProgramIndex(merged, app.symbols, primary);
    const stats = statsFor(program, counts, scannedRefs, entry.producerOptions, dataRangeUniverse.complete);
    Object.defineProperty(program, 'globalReferenceStats', { value:stats, enumerable:false, configurable:true });
    Object.defineProperties(program, {
      __hexEpoch: { value: epoch, enumerable: false, configurable: true },
      __hexArtifact: { value: artifact, enumerable: false, configurable: true },
      __hexSourceGeneration: { value: sourceGeneration, enumerable: false, configurable: true },
    });
    Object.defineProperty(merged, 'globalReferenceStats', { value:stats, enumerable:false, configurable:true });
    const discoveryOnly = failures.length === 1 && failures[0] === 'function-discovery-incomplete'
      && program.completeness.reasons.length === 1 && !program.unsupported
      && !program.callsCapped && !program.refsCapped && scans.length === regions.length;
    entry.retryableIncomplete = backendIncomplete || discoveryOnly;
    if (discoveryOnly && (discovery?.attempted === true || discovery?.byteDeferred === true)
        && discovery.complete === false && discovery.discoveryKey) {
      DISCOVERY_ONLY_GRAPHS.set(program, {
        appId:sourceObjectId(app), mapKey:cacheKey, symbols:app.symbols, discovery, discoveryKey:discovery.discoveryKey,
        ranges, complete:dataRangeUniverse.complete,
        regions:regions.map(({ id, size, vmAddr, fileOffset }) => ({ id, size, vmAddr, fileOffset })),
      });
    }
    app.programScan = merged;
    app.programKey = key;
    app.program = program;
    entry.result = program;
    return program;
  })().then((value) => {
    entry.settled = true;
    evictSettledEntry(PROGRAM_ENTRIES, app, cacheKey, entry);
    return value;
  }).catch((error) => {
    entry.settled = true;
    const live = mapFor(PROGRAM_ENTRIES, app);
    if (live.get(cacheKey) === entry) live.delete(cacheKey);
    throw error;
  }).finally(() => {
    if (app.programBusyEpoch === epoch && app.programBusy === entry.promise) {
      app.programBusy = null;
      app.programBusyEpoch = -1;
    }
  });
  app.programBusyEpoch = epoch;
  registerProgramMode(entry.promise, initialOptions.autoWasm);
  app.programBusy = entry.promise;
  mapFor(PROGRAM_ENTRIES, app).set(cacheKey, entry);
  return entry;
}

/*
 * B1a downstream noreturn-continuation refinement orchestration.
 *
 * This is the explicit, downstream step `ensureProgram(T0) ->
 * ensureNoreturnFunctionRefinement(T0) -> ensureProgram(T1/rebind)`. It is
 * disabled unless product policy turns it on (`app.noreturnTopologyRefinement`),
 * because the refinement reproduces a reference convention (post-noreturn
 * boundary splits) that the binary alone does not prove — bootstrap discovery
 * D0 remains the binary-faithful result.
 *
 * The semantic authority is supplied by the caller as
 * `app.noreturnRefinementAuthority` (a `noreturn-refinement` authority object),
 * which keeps the summary/CFG owner out of the discovery phase and breaks the
 * discovery -> entity model -> summary -> discovery cycle.
 */
function noreturnRefinementCalls(program) {
  const out = [];
  const count = Math.min(program?.callFrom?.length || 0, program?.callTo?.length || 0);
  for (let i = 0; i < count; i++) out.push({ site: program.callFrom[i], target: program.callTo[i] });
  return out;
}
function programCallEvidenceDigest(program) {
  let digest = `${program?.callFrom?.length || 0}:`;
  const count = Math.min(program?.callFrom?.length || 0, program?.callTo?.length || 0);
  for (let i = 0; i < count; i++) digest += `${program.callFrom[i].toString(16)}>${program.callTo[i].toString(16)},`;
  return digest;
}

async function runNoreturnRefinement(app) {
  const policy = app.noreturnTopologyRefinement || null;
  if (!policy || policy.enabled !== true) return null;
  const authority = app.noreturnRefinementAuthority || null;
  if (!authority || typeof authority !== 'object') return null;
  const program = app.program || null;
  const symbols = app.symbols || null;
  if (!program || !symbols) return null;
  // Direct-call evidence must itself be complete before it can authorise a split.
  if (program.unsupported === true || program.callsCapped === true
    || program.completeness?.complete === false || program.graphCompleteness?.callsComplete !== true) return null;
  if (app.symbols.functionStartsComplete !== true) return null;

  const discoveryKey = symbols.functionDiscovery?.discoveryKey ?? null;
  const binding = Object.freeze({
    binaryId: app.binaryId ?? app.currentSlice?.()?.binaryId ?? null,
    analysisEpoch: epochOf(app),
    discoveryKey,
    symbolsGeneration: symbols.gen,
    functionTopologyRevision: symbols.functionTopologyRevision ?? 0,
    startSetDigest: typeof symbols.functionTopologyStartDigest === 'function' ? symbols.functionTopologyStartDigest() : null,
    programGeneration: program.gen ?? null,
    programEvidenceDigest: programCallEvidenceDigest(program),
  });

  const proposal = buildNoreturnContinuationProposal({
    binding,
    calls: noreturnRefinementCalls(program),
    authority,
  });

  const capturedSymbols = symbols;
  const bindingIsCurrent = (candidate) => app.symbols === capturedSymbols
    && app.symbols.gen === candidate.symbolsGeneration
    && (app.symbols.functionTopologyRevision ?? 0) === candidate.functionTopologyRevision
    && (typeof app.symbols.functionTopologyStartDigest === 'function'
      ? app.symbols.functionTopologyStartDigest() === candidate.startSetDigest : true)
    && epochOf(app) === candidate.analysisEpoch
    && (app.symbols.functionDiscovery?.discoveryKey ?? null) === candidate.discoveryKey
    && app.program === program
    && (program.gen ?? null) === candidate.programGeneration
    && programCallEvidenceDigest(program) === candidate.programEvidenceDigest;

  const waves = app.__noreturnRefinementWaves instanceof Set ? app.__noreturnRefinementWaves : new Set();
  Object.defineProperty(app, '__noreturnRefinementWaves', { value: waves, configurable: true });
  const wave = {
    has: (key) => waves.has(key),
    mark: (key) => { waves.add(key); },
  };
  const invalidate = () => {
    // Retain the raw scan; drop the topology-bound projection and cancel old work.
    app.program = null;
    app.programKey = null;
    if (typeof app.clearAnalysisCache === 'function') app.clearAnalysisCache();
  };
  return commitFunctionTopologyRefinement({ proposal, symbols, bindingIsCurrent, wave, invalidate });
}

export function installSharedAppArtifacts(app) {
  if (!app || app.__sharedAppArtifactsVersion === INSTALL_VERSION) return app;

  function sharedStrings(rawOptions = {}, resume = false, maxWorkBytes = Infinity) {
    const options = { ...normalizeOptions(app, rawOptions), maxWorkBytes };
    if (resume && rawOptions?.autoWasm == null && app.stringIndex?.__hexAutoWasm) options.autoWasm = true;
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
    const epoch = epochOf(app);
    const artifact = artifactIdentityOf(app);
    const sourceGeneration = artifactSourceGeneration(app);
    const key = `${epoch}:${artifact}:${sourceGeneration}:${+!!options.autoWasm}`;
    const map = pruneStaleEntries(STRING_ENTRIES, app, epoch, artifact, sourceGeneration);
    // Only a complete artifact short-circuits: a pinned partial would make a
    // transient backend gap permanent (#5337). External preset caches without
    // stamps remain compatible (#5279); stamped caches must match epoch & artifact.
    const cachedStrings = app.stringIndex;
    const stringsStampMatches = (cachedStrings?.__hexEpoch === undefined && cachedStrings?.__hexArtifact === undefined)
      || (cachedStrings?.__hexEpoch === epoch && cachedStrings?.__hexArtifact === artifact);
    const stringsSourceMatches = cachedStrings?.__hexSourceGeneration === sourceGeneration
      || (cachedStrings?.__hexSourceGeneration === undefined && sourceGeneration === 1);
    if ((!options.autoWasm || cachedStrings?.__hexAutoWasm === true) && cachedStrings?.complete === true && !partialFetch(cachedStrings) && stringsStampMatches && stringsSourceMatches) return Promise.resolve(cachedStrings);
    // REG-INDEX-GAP: explicit continuation must reach C even when A
    // failed. Ordinary requests still retry transient failures (#5337).
    const current = map.get(key);
    const continuing = resume || (rawOptions?.completeScan && !options.budget && current?.resume);
    let entry = continuing && current?.settled ? current : liveEntry(map, key, current);
    const previous = resume && entry?.settled && entry.resume ? entry : null;
    // REG-INDEX-RACE: a caller's work stop must not replace a newer,
    // resumable snapshot with the result of a zero-read batch.
    if (previous && !canReplayStringCursor(previous.resume.cursor, maxWorkBytes)) {
      return Promise.resolve(previous.result);
    }
    if (!entry || previous) {
      entry = createStringEntry(app, key, options, previous);
      if (previous) {
        // Restore synchronously on last-waiter abort, even when a retry is
        // launched before the cancelled request's rejection has settled.
        const restore = () => {
          if (map.get(key) === entry) map.set(key, previous);
        };
        entry.controller.signal.addEventListener('abort', restore, { once:true });
        const detach = () => entry.controller.signal.removeEventListener('abort', restore);
        entry.promise.then(detach, detach);
      }
      // The producer IIFE starts synchronously inside createStringEntry, so a
      // consumer abort during that window reaches attach() unregistered. A
      // zero-waiter producer must be cancelled and detached, never left to
      // publish into the shared cache (#5816).
      if (options.signal?.aborted) {
        entry.controller.abort(options.signal.reason ?? 'consumer-aborted-during-producer-start');
        entry.promise?.catch?.(() => { /* no waiters left: swallow the abort */ });
        if (map.get(key) === entry) map.delete(key);
        if (app.stringsBusyEpoch === epoch && app.stringsBusy === entry.promise) { app.stringsBusy = null; app.stringsBusyEpoch = -1; }
      }
    }
    return attach(entry, options);
  }
  app.ensureStrings = (options) => {
    if (!options?.completeScan || options.budget) return sharedStrings(options);
    // Keep a warm automatic cursor on its WASM producer unless the caller
    // explicitly requested manual mode. A manual prefix cannot satisfy strict mode.
    const request = { ...options, autoWasm:options.autoWasm ?? (app.stringIndex?.__hexAutoWasm === true) };
    const source = artifactSourceGeneration(app);
    const epoch = epochOf(app);
    const artifact = artifactIdentityOf(app);
    const cached = app.stringIndex;
    const resume = remaining => {
      if (source !== artifactSourceGeneration(app) || epoch !== epochOf(app)
        || !sameArtifactOrSettled(artifact, artifactIdentityOf(app))) {
        throw Object.assign(new Error('stale shared strings'), { stale:true });
      }
      return sharedStrings(request, true, remaining);
    };
    return sharedStrings(request, false, STRING_SCAN_BUDGET.inputBytes)
      .then(rows => resumeRequestedStrings(rows, resume, request.signal, rows === cached));
  };
  app.continueStrings = (options) => sharedStrings(options, true);

  app.ensureProgram = function sharedProgram(rawOptions = {}) {
    const options = normalizeOptions(app, rawOptions);
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal));
    const regions = executableRegions(app);
    if (!regions.length) return Promise.resolve(null);
    const epoch = epochOf(app);
    const architecture = programArchitecture(app);
    const artifact = programArtifactIdentity(app, architecture);
    const key = regions.map((region) => region.id).join('|');
    const sourceGeneration = artifactSourceGeneration(app);
    const mapKey = programCacheKey(epoch, artifact, symbolsGenerationOf(app), key, sourceGeneration, options.autoWasm);
    const map = pruneStaleEntries(PROGRAM_ENTRIES, app, epoch, artifact, sourceGeneration);
    const cachedProgram = app.program;
    const programStampMatches = (cachedProgram?.__hexEpoch === undefined && cachedProgram?.__hexArtifact === undefined)
      || (cachedProgram?.__hexEpoch === epoch && cachedProgram?.__hexArtifact === artifact);
    const programSourceMatches = cachedProgram?.__hexSourceGeneration === sourceGeneration
      || (cachedProgram?.__hexSourceGeneration === undefined && sourceGeneration === 1);
    // REG-SCRIPT-PARTIAL: the scripting preview may use incomplete calls
    // only under the same source, epoch and symbol binding as a full index.
    const current = cachedProgram && (!options.autoWasm || cachedProgram.__hexAutoWasm === true)
      && app.programKey === key && cachedProgram.gen === app.symbols?.gen && programStampMatches && programSourceMatches;
    if (rawOptions?.cachedOnly === true) return Promise.resolve(current ? cachedProgram : null);
    if (current && cachedProgram.globalReferenceStats && cachedProgram.completeness?.complete === true) return Promise.resolve(cachedProgram);
    let entry = liveEntry(map, mapKey, map.get(mapKey));
    // REG-GRAPH-RETRY-LIMITS: confirming the existing starts can leave
    // gen unchanged. A cached budget stop must not pin stale discovery.
    if (!entry || (entry.settled && entry.waitingForStarts && app.symbols?.functionStartsComplete === true)) {
      entry = createProgramEntry(app, key, regions, architecture, options);
      // Same producer-start race as ensureStrings (#5816): invalidate a
      // zero-waiter entry whose consumer aborted during producer start.
      if (options.signal?.aborted) {
        entry.controller.abort(options.signal.reason ?? 'consumer-aborted-during-producer-start');
        entry.promise?.catch?.(() => { /* no waiters left: swallow the abort */ });
        if (map.get(mapKey) === entry) map.delete(mapKey);
        if (app.programBusyEpoch === epoch && app.programBusy === entry.promise) { app.programBusy = null; app.programBusyEpoch = -1; }
      }
    }
    const request = attach(entry, options);
    PROGRAM_ATTEMPTS.set(request, entry.promise);
    return request;
  };

  // B1a is an explicit downstream step, single-flighted per bootstrap discovery
  // key. It is a no-op unless product policy enables it and an authority is set.
  app.ensureNoreturnFunctionRefinement = function sharedNoreturnRefinement() {
    if (app.noreturnTopologyRefinement?.enabled !== true) return Promise.resolve(null);
    const key = `noreturn-refinement:${app.symbols?.functionDiscovery?.discoveryKey ?? 'none'}:${epochOf(app)}:${app.symbols?.gen ?? 0}`;
    const existing = app.__noreturnRefinementBusy;
    if (existing && existing.key === key) return existing.promise;
    const entry = { key, promise:null };
    entry.promise = runNoreturnRefinement(app).catch(() => null).finally(() => {
      if (app.__noreturnRefinementBusy === entry) {
        Object.defineProperty(app, '__noreturnRefinementBusy', { value:null, configurable:true });
      }
    });
    Object.defineProperty(app, '__noreturnRefinementBusy', { value:entry, configurable:true });
    return entry.promise;
  };

  // Investigation, schema recovery, Globals, and legacy callers now converge on
  // one producer per artifact instead of maintaining parallel whole-binary scans.
  const service = investigationServiceFor(app);
  service.collectStrings = (options = {}) => app.ensureStrings(options);
  service.continueStrings = (options = {}) => app.continueStrings(options);
  service.buildProgram = (options = {}) => ensureCurrentProgram(app, options);

  Object.defineProperty(app, '__sharedAppArtifactsVersion', { value:INSTALL_VERSION, configurable:true });
  return app;
}

export const __sharedAppArtifactInternalsForTests = Object.freeze({
  normalizeOptions,
  accumulateGlobalRefs,
  statsFor,
  cacheSizes(app) {
    return Object.freeze({
      stringEntries: STRING_ENTRIES.get(app)?.size ?? 0,
      programEntries: PROGRAM_ENTRIES.get(app)?.size ?? 0,
    });
  },
});
