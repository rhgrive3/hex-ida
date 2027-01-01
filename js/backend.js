/* Format-neutral backend facade. Legacy ARM64/Mach-O worker remains a compatibility engine. */
import { ipadMemoryProfile } from './core/budgets/runtime-profile.js';
import { LRU } from './lru.js';
import { markMachOSymbolTruthIncomplete, mergeMachOAnalysisResults } from './macho-analysis-merge.js';
import { AnalysisCache } from './cache/analysis-cache.js';
import { sha256BlobHex } from './cache/content-identity.js';
import { createBinaryIdFromDigest } from './core/identity/index.js';
import {
  ANALYSIS_ORCHESTRATION_ROUTE,
  ArtifactAnalysisOrchestrator,
  awaitCancellableProducer,
  createWorkerAnalysisArtifactDescriptor,
  normalizeAnalysisRoute,
} from './cache/artifact-orchestration.js';
import { X86_DECODER_SEMANTIC_VERSION } from './targets/architecture/x86_64/decoded-instruction.js';
import { X86_64_MACHINE_EFFECTS_SEMANTIC_VERSION } from './targets/architecture/x86_64/effects/common.js';
import {
  X86_SEMANTIC_FUNCTION_ANALYSIS_VERSION,
  X86_SEMANTIC_FUNCTION_MAX_DECODE_BYTES,
  X86_SEMANTIC_FUNCTION_SCHEMA_VERSION,
} from './targets/architecture/x86_64/semantic-function-contract.js';
import { RISCV64_DECODER_SEMANTIC_VERSION } from './targets/architecture/riscv64/decoded-instruction.js';
import { RISCV64_MACHINE_EFFECTS_SEMANTIC_VERSION } from './targets/architecture/riscv64/effects/common.js';
import { resolveRiscvIsaProfile } from './binary/riscv-isa.js';
import { ScanWorkerPool } from './scan-pool.js';
import {
  CHUNK_ROWS,
  isMobileDevice,
  computeMaxScanWorkers,
  planProgramChunks,
  planShapeChunks,
  routeCrossChunkForwardTargets,
  mergeChunkProgramScans,
  mergeChunkShapeScans,
  computeWaveConcurrency,
} from './scan-planner.js';
import { recordFallback } from './core/wasm-telemetry.js';
import { requireAutoBatch } from './core/wasm-auto-batch.js';

/*
 * Per-architecture inputs to the shared semantic-function route.
 *
 * The route itself is architecture-neutral (js/analysis/semantic-function.js);
 * what differs is which decoder contract, which effects semantic version, and
 * which calling conventions are legal. `artifactKind` is pinned per
 * architecture rather than derived, so extending this table cannot silently
 * change an existing architecture's artifact identity and invalidate its
 * warm-reuse evidence.
 */
const SEMANTIC_FUNCTION_TARGETS = Object.freeze({
  x86_64: Object.freeze({
    artifactKind: 'phase5-x86-semantic-function',
    decoderContract: 'x86-64-decoded-instruction/v1',
    decoderSemanticVersion: X86_DECODER_SEMANTIC_VERSION,
    architectureSemanticVersion: X86_64_MACHINE_EFFECTS_SEMANTIC_VERSION,
    analysisVersion: X86_SEMANTIC_FUNCTION_ANALYSIS_VERSION,
    schemaVersion: X86_SEMANTIC_FUNCTION_SCHEMA_VERSION,
    abiIds: Object.freeze(['sysv-amd64', 'microsoft-x64']),
    defaultPlatform: (formatId) => (formatId === 'pe' ? 'windows' : 'linux'),
  }),
  riscv64: Object.freeze({
    artifactKind: 'phase6-riscv64-semantic-function',
    decoderContract: 'riscv64-decoded-instruction/v1',
    decoderSemanticVersion: RISCV64_DECODER_SEMANTIC_VERSION,
    architectureSemanticVersion: RISCV64_MACHINE_EFFECTS_SEMANTIC_VERSION,
    analysisVersion: RISCV64_MACHINE_EFFECTS_SEMANTIC_VERSION,
    schemaVersion: X86_SEMANTIC_FUNCTION_SCHEMA_VERSION,
    abiIds: Object.freeze(['lp64', 'lp64f', 'lp64d']),
    defaultPlatform: () => 'linux',
  }),
});

function semanticFunctionTarget(architecture) {
  const target = SEMANTIC_FUNCTION_TARGETS[String(architecture || 'x86_64')];
  if (!target) throw new TypeError(`semantic-function-unsupported-architecture:${architecture}`);
  return target;
}

const INTEGRITY_BUDGET_LIMIT_RE = /\b(?:budget|materialization\s+limit|record\s+limit|cache\s+limit|parser\s+limit|memory\s+limit|size\s+limit|count\s+limit|entry\s+limit|rate\s+limit|wall-clock|estimated\s+memory)\b/i;
const INTEGRITY_TRUNCATION_RE = /truncat(?:ed|ion)|invalid segment file\/vm range|exceeds\s+(?:the\s+)?(?:file|image|slice|command|section|segment|buffer|input|declared|available|header|table|bounds?|size|length|range|end)|damaged header|could not be parsed|invalid load-command|outside (?:parent\/slice|the selected slice|slice|file)|shorter than abi minimum|extends past end of file/i;

export function normalizeIntegrityWarnings(result, extraWarnings = [], forceTruncated = false) {
  if (!result || typeof result !== 'object') return result;
  const warnings = [];
  const seen = new Set();
  let truncated = Boolean(forceTruncated || result.truncated === true || result.detection?.truncated === true || result.platform?.detected?.truncated === true);

  const pushWarning = (value) => {
    if (value == null) return;
    if (Array.isArray(value)) {
      for (const item of value) pushWarning(item);
      return;
    }
    const raw = typeof value === 'string'
      ? value
      : (typeof value === 'object' && typeof value.message === 'string' ? value.message : null);
    if (!raw) return;
    const text = raw.trim();
    if (!text) return;
    if (!INTEGRITY_BUDGET_LIMIT_RE.test(text) && INTEGRITY_TRUNCATION_RE.test(text)) truncated = true;
    if (!seen.has(text)) {
      seen.add(text);
      warnings.push(text);
    }
  };

  pushWarning(result.warnings);
  pushWarning(extraWarnings);

  if (Array.isArray(result.slices)) {
    for (const slice of result.slices) {
      if (!slice || typeof slice !== 'object') continue;
      if (slice.truncated === true || slice.info?.truncated === true) truncated = true;
      pushWarning(slice.warnings);
      pushWarning(slice.error);
      pushWarning(slice.info?.diagnostics);
      pushWarning(slice.info?.warnings);
    }
  }

  result.warnings = warnings;
  result.truncated = truncated;
  return result;
}

const LEGACY_MACHO_ARCHITECTURES = Object.freeze(['arm64', 'arm64e', 'arm64_32']);
function isLegacyMachArchitecture(architecture) {
  return LEGACY_MACHO_ARCHITECTURES.includes(String(architecture || '').toLowerCase());
}

const AARCH64_ARCHITECTURES = Object.freeze(['arm64', 'arm64e', 'arm64_32', 'arm64ec', 'aarch64', 'aarch64_be']);
function isAarch64Architecture(architecture) {
  return AARCH64_ARCHITECTURES.includes(String(architecture || '').toLowerCase());
}

const DEFAULT_PARALLEL_SCAN_THRESHOLD_BYTES = 16 * 1024 * 1024;
const PROGRAM_INDEX_BUDGET_BYTES = 96 * 1024 * 1024;
const MAX_PROGRAM_EDGES = 8_000_000;
const MAX_PROGRAM_REFS = 8_000_000;
const MAX_PROGRAM_KIND_WORDS = 16 * 1024 * 1024;
const MAX_SHAPE_EVENTS = 200_000;
const SCAN_PROGRESS_THROTTLE_MS = 50;

function capOf(value, hard) {
  return value == null ? hard : Math.max(0, Math.min(hard, Math.floor(Number(value) || 0)));
}

function disposedBackendError() {
  const error = new Error('Backend has been disposed.');
  error.code = 'BACKEND_DISPOSED';
  return error;
}

function rejectedDisposedRequest() {
  const promise = /** @type {any} */ (Promise.reject(disposedBackendError()));
  promise.requestId = null;
  promise.cancel = () => {};
  return promise;
}

function isFatalScanError(error) {
  if (!error) return false;
  return error.code === 'WORKER_FAILED'
    || error.code === 'BACKEND_DISPOSED'
    || error.stale === true
    || error.name === 'StaleRequestError'
    || error.name === 'AbortError'
    || error.code === 'ABORT_ERR';
}

function isPoolNonFallbackError(error) {
  if (!error) return false;
  if (String(error.message || error).includes('AUTO_WASM_REQUIRED')) return true;
  return error.code === 'BACKEND_DISPOSED'
    || error.stale === true
    || error.name === 'StaleRequestError'
    || error.name === 'AbortError'
    || error.code === 'ABORT_ERR';
}

function cancelJobList(jobs) {
  for (const job of jobs) {
    try { job?.cancel?.(); } catch { recordFallback('backend:catch_L179'); /* best effort */ }
  }
}

function requirePrimitiveSafeInteger(value, code) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new TypeError(code);
  return value;
}

function requirePrimitiveString(value, code) {
  if (typeof value !== 'string') throw new TypeError(code);
  return value;
}

function semanticFunctionAddress(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('semantic-function-address-required');
    return BigInt(value);
  }
  if (typeof value === 'string') {
    if (!value.trim()) throw new TypeError('semantic-function-address-required');
    try { return BigInt(value); }
    catch { throw new TypeError('semantic-function-address-required'); }
  }
  throw new TypeError('semantic-function-address-required');
}

export { CHUNK_ROWS };
export const CHUNK_BYTES = CHUNK_ROWS * 4;
const CHUNK_CACHE = 64;
const MAX_INFLIGHT = 6;
const MACHO_SPECULATIVE_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);
const ELF_MAGIC_BE = 0x7f454c46;

// Phase 4 production cutover: ArtifactStore/scheduler is the default analysis
// route. CURRENT remains available only through explicit route selection as the
// differential/compatibility oracle; there is no automatic fallback.
export const BACKEND_DEFAULT_ANALYSIS_ROUTE = ANALYSIS_ORCHESTRATION_ROUTE.ARTIFACT;
const DEFAULT_ARTIFACT_COMPLETENESS = 'complete';

function configuredAnalysisRoute() {
  // Test/CI-only rehearsal override. Browser production has no `process` and
  // therefore follows BACKEND_DEFAULT_ANALYSIS_ROUTE exactly.
  const rehearsal = typeof process !== 'undefined' ? process?.env?.HEX_ANALYSIS_ROUTE : null;
  return normalizeAnalysisRoute(rehearsal || BACKEND_DEFAULT_ANALYSIS_ROUTE);
}

const BACKEND_ANALYSIS_ARTIFACT_VERSIONS = Object.freeze({
  // REG-RESULT-SYMTAB (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
  // v1 cached incomplete symbol truth for isolated Mach-O function-start failures.
  // PR #10239: v2 persisted null symbol truth for partial ELF and COFF tables.
  // PR #10279: v3 results lack C++, Go, PLT and compressed or split DWARF facts.
  producer:'hex-current-backend-analysis-v4',
  loader:'hex-current-loader-orchestration-v1',
  architectureSemantic:'hex-current-semantic-oracle-v1',
  abiSemantic:'hex-current-abi-oracle-v1',
  semanticSchema:'hex-current-analysis-result-v1',
});

export class StaleRequestError extends Error {
  constructor() {
    super('The analysis request belongs to a file or slice that is no longer active.');
    this.name = 'StaleRequestError';
    this.stale = true;
  }
}

function cancelledRequestError(message = 'Analysis request cancelled.') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function workerFailureError(workerName, event, fallback = 'The analysis worker failed.') {
  const message = event?.message || event?.error?.message || fallback;
  const error = event?.error instanceof Error ? event.error : new Error(message);
  if (!error.code) error.code = 'WORKER_FAILED';
  error.workerName = workerName;
  return error;
}

// REG-READAHEAD-SHORT-BLOCK (tests/bytesource/worker-and-wasm-builder-wo5.test.mjs):
// four pages can pin one 256 KiB buffer. Evict by backing allocation
// and bound the number of records even for tiny region tails.
function rememberReadAhead(cache, key, result, limit, pageSize) {
  if (!result?.found || !result.bytes?.length) return;
  const size = result.bytes.buffer.byteLength;
  if (size > limit * pageSize) return;
  const previous = cache.entries.get(key);
  if (previous) {
    cache.bytes -= previous.size;
    cache.entries.delete(key);
  }
  cache.entries.set(key, { result, size });
  cache.bytes += size;
  while (cache.entries.size > limit || cache.bytes > limit * pageSize) {
    const oldest = cache.entries.keys().next().value;
    cache.bytes -= cache.entries.get(oldest).size;
    cache.entries.delete(oldest);
  }
}

// Exact fallback replies previously belonged to one caller, which
// may transfer the buffer. Never hand out that shared allocation.
function copyExactPage(page) { return { ...page, bytes: new Uint8Array(page.bytes) }; }

// REG-T3-READ-PAGE / REG-T3-EMPTY-PAGE (tests/macho-large-image-metadata.test.mjs):
// project even a short or empty block onto the requested page.
function projectReadAheadPage(res, offset, len) {
  const bytes = res.bytes.subarray(offset, offset + len);
  const truncated = bytes.length < len;
  const fileOffset = res.fileOffset;
  return {
    found: true, region: res.region,
    fileOffset: typeof fileOffset === 'bigint' ? fileOffset + BigInt(offset)
      : fileOffset != null ? fileOffset + offset : undefined,
    bytes, requestedBytes: len, complete: !truncated, truncated,
    truncationReason: truncated ? res.truncationReason ?? 'range-end' : null,
  };
}

function carryCancellation(mapped, source) {
  mapped.requestId = source?.requestId ?? null;
  mapped.cancel = () => source?.cancel?.();
  return mapped;
}

// REG-AUTO-WASM-WORKER-CODE: workers report errors as text, while automatic
// callers stop on `error.code`. Regression: tests/backend-disposal.mjs.
function restoreAutoWasmError(mapped, source, domain, message) {
  return carryCancellation(mapped.catch((err) => {
    if (!String(err?.message || err).includes('AUTO_WASM_REQUIRED')) throw err;
    throw Object.assign(new Error(message), { code: 'AUTO_WASM_REQUIRED', domain, cause: err });
  }), source);
}

// Only packet-built arrays can transfer ownership to a region merge.
const regionFieldRows = new WeakMap();
export function takeRegionFieldRows(rows, regionId) {
  if (regionId === undefined || regionFieldRows.get(rows) !== regionId) return false;
  return regionFieldRows.delete(rows);
}

// REG-FIELD-PACKET (tests/scan-parallel-equivalence.test.mjs). Each
// worker page owns its buffer. Check native ordinals across page boundaries
// before publishing any results. Preserve legacy Object.keys ordering for
// integer-like displacements, including negative and full-width keys.
function fieldAccessPacket(packet, regionId) {
  const invalid = () => { throw new Error('AUTO_WASM_REQUIRED: fieldAccess packet'); };
  const { keys, pages, vm } = packet;
  if (!Array.isArray(keys) || keys.length > 65536 || !Array.isArray(pages) || typeof vm !== 'bigint') invalid();
  const groups = Object.create(null);
  const slots = Array.from(keys, key => {
    if (typeof key !== 'string' || groups[key] !== undefined) invalid();
    return groups[key] = [];
  });
  // REG-FIELD-PACKET (tests/wasm-auto-verify.test.mjs). Retain the high
  // limb on the host. Adding a safe byte displacement to the low 63 bits
  // never wraps, even for an image that straddles the 64-bit boundary.
  const origin = BigInt.asUintN(63, vm), high = vm - origin;
  const counts = new Uint32Array(keys.length);
  const start = 2 + keys.length + (keys.length & 1);
  let batch = [], rows = 0;
  function flush() {
    if (!rows) return;
    const bytes = 4 * (start + 5 * rows + 3 * batch.length);
    requireAutoBatch('auto_field_packet', 'hex_auto_accessor', bytes, (run, buffer, ptr) => {
      const data = new Uint32Array(buffer, ptr, bytes / 4);
      new BigUint64Array(buffer, ptr, 1)[0] = origin;
      data.set(counts, 2);
      const addresses = new BigUint64Array(buffer, ptr + 4 * start, rows);
      let at = start + rows * 2;
      for (const {first, hits} of batch) {
        data[at++] = first;
        data[at++] = first / 0x100000000;
        data[at++] = hits.length / 3;
        data.set(hits, at);
        at += hits.length;
      }
      if (run(ptr, bytes, 11, rows, counts.length)) return null;
      counts.set(data.subarray(2, 2 + counts.length));
      // Decode only the validated copy, even for a shared worker buffer.
      let index = 0;
      at = start + rows * 2;
      for (const {first} of batch) {
        const count = data[at + 2];
        at += 3;
        for (let j = 0; j < count; ++j, at += 3) {
          const flags = data[at + 2], addr = addresses[index++];
          const site = { row:first + data[at + 1], addr:high ? high + addr : addr,
            kind:flags & 256 ? 'load' : 'store', base:flags & 31, size:flags >>> 16,
            atomic:!!(flags & 1024), rmw:!!(flags & 512) };
          if (regionId !== undefined) site.regionId = regionId;
          slots[data[at] & 65535][data[at] >>> 16] = site;
        }
      }
      return true;
    });
    batch = [];
    rows = 0;
  }
  for (const page of pages) {
    const { first, hits } = page || {};
    if (!(hits instanceof Uint32Array) || hits.length % 3 || hits.length > 3 * 4 * 16384 ||
        !Number.isSafeInteger(first) || first < 0) invalid();
    if (!hits.length) continue;
    if (start + 5 * (rows + hits.length / 3) + 3 * (batch.length + 1) > 2097152) flush();
    batch.push({first, hits:new Uint32Array(hits.buffer, hits.byteOffset, hits.length)});
    rows += hits.length / 3;
  }
  flush();
  if (regionId !== undefined) for (const slot of slots) regionFieldRows.set(slot, regionId);
  return new Map(Object.entries(groups));
}

function freezeArchitectureProbeResult(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) freezeArchitectureProbeResult(child, seen);
  return Object.freeze(value);
}

export class Backend {
  constructor(options = {}) {
    this._legacyWorker = null;
    this._platformWorker = null;
    this._createdWorkers = new WeakSet();
    this.seq = 1;
    this.analysisEpoch = 0;
    this.transportEpoch = 0;
    this._opening = null;
    this._fileSession = 0;
    this._committedWorkers = new Map();
    this._platformEpochs = new WeakMap();
    this._scanEpoch = 0;
    this.pending = new Map();
    this.memoryProfile = ipadMemoryProfile(options.navigator);
    this.cache = new LRU(this.memoryProfile?.chunks ?? CHUNK_CACHE);
    this.cacheEpoch = 0;
    this.uiSuspended = false;
    this._platformPurgePending = false;
    this._platformPurgeDeferred = null;
    this.onMemoryPressure = null;
    this.onMemoryResume = null;
    this.inflight = new Map();
    this.queue = [];
    this.file = null;
    this.formatId = 'unknown';
    this.platformInfo = null;
    this.legacyInfo = null;
    this._activeMachArchitecture = null;
    this.arm64Bridge = false;
    this.onSearchProgress = null;
    this.onScanProgress = null;
    this.onAnalysisProgress = null;
    this.onChunk = null;
    this.onFatal = null;
    this._archProbe = null;
    this._archProbeWorker = null;
    this._archProbeFinish = null;
    this._archProbeResult = null;
    this._disasmWorker = null;
    this._disasmSeq = 1;
    this._disasmPending = new Map();
    this.contentHash = null;
    this.binaryId = null;
    this._binaryIdPromise = null;
    this._binaryIdFlight = null;
    this.disposed = false;
    this.analysisRoute = normalizeAnalysisRoute(options.analysisRoute ?? configuredAnalysisRoute());
    this._artifactOrchestrator = options.artifactOrchestrator ?? null;
    this._artifactStoreOptions = options.artifactStoreOptions ?? {};
    this._artifactSchedulerOptions = options.artifactSchedulerOptions ?? {};
    this.analysisCache = options.analysisCache || new AnalysisCache(options.analysisCacheOptions);
    this._scanWorkerFactory = options.scanWorkerFactory ?? null;
    this._parallelScanThresholdBytes = options.parallelScanThresholdBytes ?? DEFAULT_PARALLEL_SCAN_THRESHOLD_BYTES;
    this._scanPool = null;

    if (typeof document !== 'undefined') {
      this._memoryPressureHandler = (event) => {
        if (!document.hidden && event?.type !== 'pagehide') {
          if (this.uiSuspended) {
            this.uiSuspended = false;
            this.onMemoryResume?.();
          }
          return;
        }
        if (this.uiSuspended) return;
        this.uiSuspended = !!this.memoryProfile;
        this.cleanupMemory().catch(() => recordFallback('backend:memory-pressure'));
      };
      if (this.memoryProfile && typeof window !== 'undefined') {
        window.addEventListener('pagehide', this._memoryPressureHandler, { passive: true });
        window.addEventListener('pageshow', this._memoryPressureHandler, { passive: true });
      }
      document.addEventListener('visibilitychange', this._memoryPressureHandler, { passive: true });
    }
  }

  get legacyWorker() {
    return this._legacyWorker;
  }

  set legacyWorker(worker) {
    this._setWorker('legacy', worker);
  }

  get platformWorker() {
    return this._platformWorker;
  }

  set platformWorker(worker) {
    this._setWorker('platform', worker);
  }

  _setWorker(name, worker) {
    if (worker && this.disposed) throw disposedBackendError();
    const previous = name === 'legacy' ? this._legacyWorker : this._platformWorker;
    if (worker === previous) return;
    // A caller-supplied port can be reused after replacement. Retire our own
    // workers, but detach borrowed ones without terminating them.
    if (previous) this._disposeWorker(name);
    if (name === 'legacy') this._legacyWorker = worker;
    else this._platformWorker = worker;
    if (worker) {
      worker.onmessage = (event) => this._onMessage(event.data, name, worker);
      const failed = (event) => {
        if ((name === 'legacy' ? this._legacyWorker : this._platformWorker) !== worker) return;
        this._failWorker(name, workerFailureError(name, event));
      };
      worker.onerror = failed;
      worker.onmessageerror = failed;
    }
    // Install the new owner before running cancellation callbacks, which may
    // synchronously submit new requests. Only the old pending set is retired.
    if (previous) this._rejectWorkerPending(name, workerFailureError(name, null, 'Analysis worker replaced.'));
  }

  get worker() {
    return this._legacyWorker || this._platformWorker || this._worker('legacy');
  }

  set worker(w) {
    this.legacyWorker = w;
  }

  get gen() { return this.analysisEpoch; }

  setAnalysisRoute(route) {
    this.analysisRoute = normalizeAnalysisRoute(route);
    return this.analysisRoute;
  }

  analysisRouteInfo() {
    return Object.freeze({
      route:this.analysisRoute,
      defaultCutover:BACKEND_DEFAULT_ANALYSIS_ROUTE === ANALYSIS_ORCHESTRATION_ROUTE.ARTIFACT,
      canonicalIdentityRequired:true,
      completenessRequired:true,
      artifactRuntimeCreated:!!this._artifactOrchestrator,
      artifactRuntime:this._artifactOrchestrator?.stats?.() ?? null,
    });
  }

  _artifactRuntime() {
    if (!this._artifactOrchestrator) {
      this._artifactOrchestrator = new ArtifactAnalysisOrchestrator({
        storeOptions:this._artifactStoreOptions,
        schedulerOptions:this._artifactSchedulerOptions,
      });
    }
    return this._artifactOrchestrator;
  }

  _notifyFatal(opening, error) {
    // REG-DEFERRED-FATAL (tests/audit-9993-backend.test.mjs): a legacy
    // detach or 10 s ack timeout can fail an open without notifying anyone.
    // Count only actual notifications, including a required worker crash.
    if (!this.onFatal || opening?.fatalNotified) return;
    if (opening) opening.fatalNotified = true;
    this.onFatal(error.message);
  }

  _failWorker(name, error) {
    const opening = this._opening;
    // REG-LATE-BRIDGE-ERROR (tests/audit-9993-backend.test.mjs): a fatal
    // from the timed-out port before platform ack belongs to that optional
    // attempt. Only suppress the exact port, never its replacement.
    const optional = name === 'legacy' && opening?.optionalLegacy
      && opening.participants.get(name)?.worker === this._legacyWorker;
    this._disposeWorker(name, error);
    this._rejectWorkerPending(name, error);
    // REG-MACHO-PLATFORM-LOSS (tests/audit-9993-backend.test.mjs):
    // defer this exact crash until we know whether legacy can open the Mach-O.
    if (!optional && opening?.platformLoss?.failure !== error) this._notifyFatal(opening, error);
  }

  _disposeWorker(workerName, error = null) {
    const worker = workerName === 'legacy' ? this._legacyWorker : workerName === 'platform' ? this._platformWorker : null;
    if (!worker) return;
    if (this._committedWorkers.get(workerName) === worker) this._committedWorkers.set(workerName, null);
    const opening = this._opening;
    const participant = opening?.participants.get(workerName);
    // REG-PLATFORM-REJECTION (tests/audit-9993-backend.test.mjs): a
    // rejected platform parse can crash during legacy-only commit. Its
    // stage is already retired, but the crash still belongs to this open.
    const optionalPlatform = workerName === 'platform' && !opening?.platformRequired && opening?.participants.has('legacy');
    if (participant?.worker === worker && (!participant.inactive || optionalPlatform)) {
      const failure = error || workerFailureError(workerName, null, 'Open participant disconnected.');
      if (!participant.inactive) this._cancelWorker(worker, this.transportEpoch, 'rollback', participant.id);
      // REG-BRIDGE-LOSS (tests/audit-9993-backend.test.mjs): fatal
      // "legacy import failed" during ELF setup disables only the bridge.
      // Required participants still fail the transaction during settlement.
      if (workerName === 'legacy' && opening.optionalLegacy) {
        opening.legacyFailure = failure;
        opening.participants.delete(workerName);
      } else if (optionalPlatform) {
        // REG-MACHO-PLATFORM-LOSS: reject only an unanswered platform
        // request. A prior parse error must survive as the fallback warning.
        opening.platformLoss = { failure, fatal:error != null };
        opening.optionalLegacy = false;
        opening.participants.delete(workerName);
        const parse = this.pending.get(participant.id);
        if (parse?.opening === opening) {
          this.pending.delete(participant.id);
          parse.reject(failure);
        }
      } else {
        opening.failure = failure;
        this._retireRegionOpening(this.transportEpoch, opening);
        this._rejectOpenPending(opening, failure);
      }
    }
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    // REG-PORT-OWNER (tests/audit-9993-backend.test.mjs): messageerror
    // retires local jobs, but a borrowed worker still belongs to its caller.
    if (this._createdWorkers.has(worker)) {
      try { worker.terminate(); } catch { recordFallback('backend:catch_L430'); }
    }
    if (workerName === 'legacy') this._legacyWorker = null;
    else if (workerName === 'platform') {
      this._platformWorker = null;
      this._resetPlatformPurge();
    }
  }

  _rejectOpenPending(opening, error) {
    for (const [id, pending] of this.pending) {
      if (pending.opening !== opening) continue;
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  _rejectWorkerPending(workerName, error) {
    const matched = [];
    for (const [id, pending] of this.pending) {
      if (pending.workerName !== workerName) continue;
      matched.push([id, pending]);
    }
    for (const [id] of matched) this.pending.delete(id);
    for (const [, pending] of matched) {
      try { pending.onCancel?.(); } catch (err) { console.warn('[backend] pending onCancel failed:', err?.message || String(err)); }
      pending.reject(error);
    }
  }

  _onMessage(message, workerName, sourceWorker = null) {
    if (!message) return;
    const currentWorker = workerName === 'platform' ? this._platformWorker : this._legacyWorker;
    if (sourceWorker != null && sourceWorker !== currentWorker) return;
    if (message.t === 'searchProgress' || message.t === 'scanProgress' || message.t === 'analysisProgress') {
      const pending = this.pending.get(message.requestId);
      if (!pending || pending.workerName !== workerName || pending.uiEpoch !== this.gen || pending.transportEpoch !== this.transportEpoch || message.epoch !== pending.transportEpoch) return;
      try {
        if (pending.onProgress) pending.onProgress(message);
        else if (message.t === 'searchProgress' && this.onSearchProgress) this.onSearchProgress(message);
        else if (message.t === 'scanProgress' && this.onScanProgress) this.onScanProgress(message);
        else if (message.t === 'analysisProgress' && this.onAnalysisProgress) this.onAnalysisProgress(message);
      } catch (err) { console.warn('[backend] progress listener failed:', err?.message || String(err)); }
      return;
    }
    if (message.t === 'fatal') {
      this._failWorker(workerName, workerFailureError(workerName, { message: message.error }));
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending || pending.workerName !== workerName) return;
    // REG-OPEN-PURGE (tests/audit-9993-legacy-worker.test.mjs): only
    // the ELF port at epoch 1 can answer its purge after Mach-O epoch 2.
    // The backend generation and transport must still match independently.
    if (pending.platformPurge && pending.platformPurge.worker !== sourceWorker) return;
    this.pending.delete(message.id);
    if (this._platformPurgePending && workerName === 'platform') this._flushPlatformPurge();
    const expectedEpoch = pending.platformPurge?.epoch ?? pending.transportEpoch;
    if (pending.uiEpoch !== this.gen || message.epoch !== expectedEpoch
        || (pending.transportEpoch !== this.transportEpoch && !this._isRollbackRegistration(pending))) {
      pending.reject(new StaleRequestError());
      return;
    }
    if (message.t === 'ok') {
      // REG-PLATFORM-REJECTION and REG-OPEN-ACK (tests/audit-9993-backend.test.mjs):
      // a Mach-O descriptor makes the platform required before a same-turn
      // crash can run. A rejected RPC supplies no descriptor.
      if (workerName === 'platform' && message.result && pending.opening?.participants.get(workerName)?.id === message.id) {
        pending.opening.platformRequired = true;
      }
      pending.resolve(message.result);
    } else pending.reject(new Error(message.error || 'Analysis failed.'));
  }

  _worker(name) {
    if (this.disposed) {
      const error = new Error('Backend has been disposed.');
      error.code = 'BACKEND_DISPOSED';
      throw error;
    }
    if (name === 'platform') {
      if (!this._platformWorker) {
        const worker = new Worker(new URL('./platform/worker.js', import.meta.url), { type: 'module' });
        this._createdWorkers.add(worker);
        this.platformWorker = worker;
      }
      return this._platformWorker;
    }
    if (name === 'legacy') {
      if (!this._legacyWorker) {
        const worker = new Worker(new URL('./worker.js', import.meta.url));
        this._createdWorkers.add(worker);
        this.legacyWorker = worker;
      }
      return this._legacyWorker;
    }
    throw new Error(`Unknown worker: ${name}`);
  }

  _callTo(workerName, t, payload = {}, transfer, onProgress, options = {}) {
    if (this.disposed) {
      return rejectedDisposedRequest();
    }
    // REG-LISTING-SESSION (tests/audit-9993-legacy-worker.test.mjs):
    // during commit of B, even direct chunk calls would read B's 0x4c
    // under A's generation. Reserve the tentative epoch for this open.
    if ((options?.opening ?? null) !== this._opening) {
      return carryCancellation(Promise.reject(new StaleRequestError()), null);
    }
    const id = this.seq++;
    if (options?.trackLastRequest !== false) this.lastRequestId = id;
    const uiEpoch = this.gen;
    const transportEpoch = this.transportEpoch;
    const promise = new Promise((resolve, reject) => {
      const indexing = workerName === 'legacy' && t === 'scanProgram' && payload.analysisPriority === 'background';
      const opening = options?.opening;
      try {
        const worker = this._worker(workerName);
        // REG-OPEN-PURGE (tests/audit-9993-legacy-worker.test.mjs):
        // after a legacy-only epoch 2, clean the platform's epoch-1 ELF.
        // A fresh port owns epoch 0. File reads keep the backend epoch.
        const platformPurge = workerName === 'platform' && t === 'cleanupMemory'
          ? { worker, epoch:this._platformEpochs.get(worker) ?? 0 } : null;
        this.pending.set(id, { resolve, reject, uiEpoch, transportEpoch, workerName, onProgress, indexing, platformPurge, opening,
          regionMap:options?.regionMap, regionOpening:options?.regionMap ? opening : null });
        if (opening && t === 'open') opening.participants.set(workerName, { worker, id });
        worker.postMessage({ ...payload, t, id, requestId:id, epoch:platformPurge?.epoch ?? transportEpoch }, transfer || []);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
    promise.requestId = id;
    promise.cancel = () => this.cancel(id);
    return promise;
  }

  _engineWorker(t) {
    // REG-OPEN-PARTICIPANT (tests/audit-9993-backend.test.mjs): an
    // unknown platform descriptor still owns reads after legacy rollback.
    if ((this.formatId === 'unknown' && !this.platformInfo) || this.formatId === 'macho') return 'legacy';
    if (this.arm64Bridge && !['analyze', 'metadata', 'memoryStats', 'cleanupMemory'].includes(t)) return 'legacy';
    return 'platform';
  }

  call(t, payload, transfer, onProgress, options) { return this._callTo(this._engineWorker(t), t, payload, transfer, onProgress, options); }

  _releaseDisassembly(error) {
    const worker = this._disasmWorker;
    if (worker) {
      this._disasmWorker = null;
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      try { worker.terminate(); }
      catch (err) { console.warn('[backend] decoder termination failed:', err?.message || String(err)); }
    }
    const failure = error || new Error('disassembly worker released');
    for (const pending of this._disasmPending.values()) {
      pending.cleanup?.();
      pending.reject(failure);
    }
    this._disasmPending.clear();
  }

  setIndexPriority(paused) {
    // Priority is a scheduling hint only. Do not create a worker, allocate a
    // request id, or change ownership of an in-flight scan to deliver it.
    this._indexPaused = paused;
    try { this._legacyWorker?.postMessage({ t:'indexPriority', epoch:this.transportEpoch, paused }); }
    catch (error) { console.warn('[backend] index priority unavailable', error); }
    this._scanPool?.setIndexPriority?.(paused);
  }

  _cancelWorker(worker, epoch, openOutcome, openRequestId = undefined) {
    if (!worker) return;
    // REG-PLATFORM-OWNER (tests/audit-9993-legacy-worker.test.mjs):
    // two opens can share epoch 2. Only the staging id may roll it back.
    try { worker.postMessage({ t:'cancel', epoch, ...(openOutcome ? { openOutcome, openRequestId } : {}) }); }
    catch (err) { console.warn('[backend] cancel postMessage failed:', err?.message || String(err)); }
  }

  _retireRegionOpening(epoch, opening) {
    // REG-T3-ACK-ORDER (tests/macho-large-image-metadata.test.mjs):
    // B and C can both use epoch 2. Retire B's deliveries before rollback
    // returns, even if C has already superseded B as the active opening.
    const staged = this._stagedRegionState;
    if (opening && staged?.opening === opening && staged.epoch === epoch) {
      this._stagedRegionState = null;
      for (const [id, pending] of this.pending) {
        if (pending.regionOpening !== staged.opening) continue;
        this.pending.delete(id);
        pending.reject(new StaleRequestError());
      }
    }
  }

  _cancelTransport(epoch, openOutcome = null, opening = null) {
    if (openOutcome === 'rollback') this._retireRegionOpening(epoch, opening);
    this._indexPaused = false;
    for (const [name, worker] of [['legacy', this._legacyWorker], ['platform', this._platformWorker]]) {
      const participant = opening?.participants.get(name);
      // REG-LATE-BRIDGE-ERROR (tests/audit-9993-backend.test.mjs):
      // a 10 s bridge timeout has already rolled back its exact stage.
      if (!participant || (participant.worker === worker && !participant.inactive)) {
        this._cancelWorker(worker, epoch, openOutcome, participant?.id);
      }
    }
  }

  async _confirmOpen(opening, name, required) {
    if (opening !== this._opening) throw new StaleRequestError();
    const participant = opening.participants.get(name);
    if (!required) {
      if (participant) {
        // REG-PLATFORM-REJECTION: retire a rejected parse once, even if
        // the port crashes while waiting for the legacy commit ack.
        participant.inactive = true;
        this._cancelWorker(participant.worker, this.transportEpoch, 'rollback', participant.id);
      }
      return;
    }
    // REG-OPEN-ACK (tests/audit-9993-backend.test.mjs): a replacement
    // port never staged this descriptor. A successful send alone cannot
    // confirm adoption, and a failed peer must still be able to roll back.
    const worker = name === 'legacy' ? this._legacyWorker : this._platformWorker;
    if (!participant || participant.worker !== worker || opening.failure) throw opening.failure || new StaleRequestError();
    const openRequestId = participant.id;
    const request = this._callTo(name, 'cancel', { openOutcome:'commit', openRequestId }, null, null,
      { opening, trackLastRequest:false });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = request.cancel(); }, 10000); // clock-ok: bound a missing worker acknowledgement
    try {
      const result = await request;
      if (result?.openRequestId !== openRequestId) throw new Error('Wrong open commit acknowledgement.');
      participant.confirmed = true;
    } catch (error) {
      // REG-BRIDGE-TIMEOUT (tests/audit-9993-backend.test.mjs): after
      // 10 s without a legacy ack, roll back just the optional ELF bridge.
      // A missing required Mach-O or platform ack still rejects the open.
      if (timedOut) {
        const timeout = cancelledRequestError(name + ' open commit acknowledgement timed out after 10 seconds.');
        if (name !== 'legacy' || !opening.optionalLegacy || opening !== this._opening) throw timeout;
        opening.legacyFailure = timeout;
        // REG-LATE-BRIDGE-ERROR (tests/audit-9993-backend.test.mjs):
        // retain the timed-out port for error attribution only until the
        // platform settles. It cannot publish or roll back a second time.
        participant.inactive = true;
        this._cancelWorker(worker, this.transportEpoch, 'rollback', openRequestId);
        return;
      }
      // REG-BRIDGE-COMMIT (tests/audit-9993-backend.test.mjs): if the
      // optional port dies before its ack, disposal rolls back its stage.
      // Still wait for the platform. A required port or protocol error fails.
      if (name !== 'legacy' || !opening.optionalLegacy || !opening.legacyFailure) throw error;
    } finally { clearTimeout(timer); }
  }

  advanceEpoch(committingOpening = null) {
    if (this.disposed) return this.analysisEpoch;
    this.analysisEpoch++;
    if (committingOpening) this._resolveRegionState();
    this.resetCache();
    this._releaseDisassembly(new StaleRequestError());
    this._cancelTransport(this.transportEpoch);
    const previousScanEpoch = this._scanEpoch;
    this._scanEpoch++;
    this._scanPool?.cancelEpoch(previousScanEpoch);
    this._scanPool?.setIndexPriority?.(false);
    const stale = [];
    for (const [id, pending] of this.pending) {
      // REG-T3-LATE-REGISTRATION (tests/macho-large-image-metadata.test.mjs):
      // legacy may apply 0x4000 before commit but reply afterwards. Keep
      // only that open's registrations alive to receive success or failure.
      if (committingOpening && pending.regionOpening === committingOpening
          && pending.transportEpoch === this.transportEpoch) pending.uiEpoch = this.gen;
      if (pending.uiEpoch === this.gen) continue;
      stale.push([id, pending]);
    }
    for (const [id] of stale) this.pending.delete(id);
    for (const [, pending] of stale) {
      // REG-IPAD-PURGE (ipad-comfort.test.mjs): slice cancellation can
      // evict the last reader or the purge already posted after pagehide.
      if (pending.platformPurge) this._platformPurgePending = true;
      try { pending.onCancel?.(); } catch (err) { console.warn('[backend] pending onCancel failed:', err?.message || String(err)); }
      pending.reject(new StaleRequestError());
    }
    if (this._platformPurgePending) this._flushPlatformPurge();
    return this.analysisEpoch;
  }

  /**
   * `onProgress` reports what is really known while a file opens:
   * { phase:'read', done, total } with counted bytes, { phase:'structure' }
   * without a number, because nobody can say how much of the parsing is left.
   */
  async open(file, { onProgress = null } = {}) {
    const report = (progress) => {
      if (typeof onProgress !== 'function') return;
      try { onProgress(progress); } catch { recordFallback('backend:open_progress'); /* an observer cannot own the open */ }
    };
    if (this.disposed) {
      const error = new Error('Backend has been disposed.'); error.code = 'BACKEND_DISPOSED';
      throw error;
    }
    this._fileSession++;
    this.queue.length = 0;
    this.inflight.clear();
    const previousTransportEpoch = this.transportEpoch;
    // A queued or half-open file is never a rollback target. A unique attempt
    // also distinguishes delayed header reads after an epoch number is reused.
    const superseded = this._opening;
    superseded?.header?.abort(new StaleRequestError());
    superseded?.identity?.controller.abort(cancelledRequestError('Open superseded.'));
    const opening = {
      rollbackEpoch:superseded?.rollbackEpoch ?? previousTransportEpoch, identity:null, header:null,
      participants:new Map(), failure:null, fatalNotified:false,
      optionalLegacy:true, legacyFailure:null, platformRequired:false, platformLoss:null,
    };
    this._opening = opening;
    const openTransportEpoch = ++this.transportEpoch;
    // REG-OPEN-PURGE (tests/audit-9993-backend.test.mjs): cleanup queued
    // during parse must follow a superseding open to its settled epoch.
    if (!superseded) this._resetPlatformPurge();
    const previousScanEpoch = this._scanEpoch;
    this._scanEpoch++;
    this._cancelTransport(previousTransportEpoch, superseded ? 'rollback' : null, superseded);
    for (const [id, pending] of [...this.pending.entries()]) {
      if (pending.transportEpoch !== openTransportEpoch && !this._isRollbackRegistration(pending)) {
        this.pending.delete(id);
        try { pending.onCancel?.(); } catch (err) { console.warn('[backend] pending onCancel failed:', err?.message || String(err)); }
        pending.reject(new StaleRequestError());
      }
    }
    this._scanPool?.cancelEpoch(previousScanEpoch);
    this._scanPool?.setIndexPriority?.(false);
    const assertCurrent = () => {
      if (this._opening !== opening || this.transportEpoch !== openTransportEpoch) throw new StaleRequestError();
      if (opening.failure) throw opening.failure;
    };
    const step = async (promise) => {
      try {
        const value = await promise;
        assertCurrent();
        return value;
      } catch (error) {
        assertCurrent();
        throw error;
      }
    };

    // Sniff Mach-O magic when a sliceable File/Blob is provided so platform and
    // legacy workers can parse Mach-O binaries in parallel without touching the
    // legacy worker for non-Mach-O formats.
    let speculativeLegacyReq = null;
    let speculativeLegacyOutcome = null;
    let sniffedFormatId = null;
    if (typeof file?.slice === 'function' && Number(file?.size ?? 0) >= 4) {
      try {
        // REG-WORKER-DETACH (tests/audit-9993-backend.test.mjs): until
        // slice(0, 4) resolves there is no worker RPC to cancel on disposal.
        opening.header = new AbortController();
        const header = await awaitCancellableProducer(file.slice(0, 4).arrayBuffer(), opening.header.signal);
        assertCurrent();
        if (header.byteLength >= 4) {
          const magic = new DataView(header).getUint32(0, false);
          if (magic === ELF_MAGIC_BE) {
            sniffedFormatId = 'elf';
          } else if (MACHO_SPECULATIVE_MAGICS.has(magic)) {
            sniffedFormatId = 'macho';
            // REG-OPEN-IDENTITY (backend-hash-and-truncation): a 44 MiB
            // Mach-O paid for the file identity only after both workers
            // had parsed it. Overlap the same bounded reads with parsing
            // on ordinary local files. Keep large or custom sources lazy.
            if (typeof File === 'function' && file instanceof File && file.size <= 64 * 1024 * 1024) {
              report({ phase: 'read', done: 0, total: file.size });
              opening.identity = this._startBinaryIdentity(file, undefined, ({ bytesRead, totalBytes }) => {
                // The same reads continue for the identity after the file is open.
                if (this._opening === opening) report({ phase: 'read', done: bytesRead, total: totalBytes });
              });
            }
            speculativeLegacyReq = this._callTo('legacy', 'open', { file, transactional: true }, null, null, { opening });
            speculativeLegacyOutcome = speculativeLegacyReq.then(
              (value) => ({ ok: true, value }),
              (error) => ({ ok: false, error }),
            );
          }
        }
      } catch (error) {
        if (error?.stale || this.disposed) throw error;
        recordFallback('backend:header-sniff', error);
      } finally {
        opening.header = null;
      }
    } else if (file instanceof Uint8Array && file.byteLength >= 4) {
      if (file[0] === 0x7f && file[1] === 0x45 && file[2] === 0x4c && file[3] === 0x46) {
        sniffedFormatId = 'elf';
      }
    }
    const awaitLegacyOpen = async () => {
      if (opening.legacyFailure) throw opening.legacyFailure;
      if (speculativeLegacyOutcome) {
        const pending = speculativeLegacyOutcome;
        speculativeLegacyOutcome = null;
        speculativeLegacyReq = null;
        const outcome = await pending;
        assertCurrent();
        if (outcome.ok) return outcome.value;
        throw outcome.error;
      }
      return step(this._callTo('legacy', 'open', { file, transactional: true }, null, null, { opening }));
    };
    const cancelSpeculativeLegacy = () => {
      if (speculativeLegacyReq) {
        try { speculativeLegacyReq.cancel?.(); } catch { recordFallback('backend:catch_L651'); /* best effort */ }
        speculativeLegacyReq = null;
        speculativeLegacyOutcome = null;
      }
    };

    try {
    assertCurrent();
    let detection = null;
    let platformError = null;
    let initialPlatformInfo = null;
    // A platform open already performs source-backed format detection. Reuse that
    // parsed result instead of sending the same File through detect() and open().
    try {
      opening.platformRequired = sniffedFormatId === 'elf';
      initialPlatformInfo = await step(this._callTo('platform', 'open', { file, transactional: true }, null, (p) => {
        // The worker's 0…5 of 7 count its announcements, not its work.
        report({ phase: 'structure' });
        this.onAnalysisProgress?.(p);
      }, { opening }));
      detection = initialPlatformInfo?.detection ?? initialPlatformInfo?.detected ?? {
        formatId: initialPlatformInfo?.formatId || initialPlatformInfo?.capability?.format || 'unknown',
      };
    } catch (error) {
      if (error?.stale || error?.name === 'AbortError') { cancelSpeculativeLegacy(); throw error; }
      platformError = error;
    }
    assertCurrent();

    let nextFormat = 'unknown';
    let nextPlatform = null;
    let nextLegacy = null;
    let nextBridge = false;
    let result = null;
    if (detection?.formatId === 'macho') {
      nextFormat = 'macho';
      opening.optionalLegacy = false;
      const legacy = await awaitLegacyOpen();
      const normalized = initialPlatformInfo;
      assertCurrent();
      legacy.formatId = 'macho';
      for (const slice of legacy.slices || []) slice.capability = legacySliceCapability(slice);
      legacy.capability = legacy.slices?.[0]?.capability || legacySliceCapability(null);
      legacy.platform = {
        compatibility:'hybrid-macho', sourceBackedDetection:true, detected:detection,
        normalizedDyldTruth:!!normalized, duplicateUniversalParseAvoided:false,
        platformSelectedSliceReparseAvoided:normalized?.platform?.selectedSliceParseReused === true,
        legacyCompatibilityParseRequired:true,
        ...(platformError ? { normalizedDyldError: platformError.message } : {}),
      };
      const platformSliceWarnings = Array.isArray(normalized?.slices)
        ? normalized.slices.flatMap((slice) => [
          ...(Array.isArray(slice?.warnings) ? slice.warnings : []),
          ...(Array.isArray(slice?.info?.diagnostics) ? slice.info.diagnostics : []),
          ...(Array.isArray(slice?.info?.warnings) ? slice.info.warnings : []),
          slice?.error,
        ])
        : [];
      const platformSliceTruncated = Array.isArray(normalized?.slices)
        && normalized.slices.some((slice) => slice?.truncated === true || slice?.info?.truncated === true);
      normalizeIntegrityWarnings(
        legacy,
        [normalized?.warnings, platformSliceWarnings, platformError?.message],
        Boolean(normalized?.truncated === true || detection?.truncated === true || platformSliceTruncated),
      );
      nextLegacy = legacy;
      nextPlatform = normalized
        ? { ...normalized, normalizedDyldTruth:true, compatibility:'hybrid-macho' }
        : { formatId:'macho', capability:legacy.capability, detection, normalizedDyldTruth:false, compatibility:'legacy-macho' };
      result = legacy;
    } else {
      const platformInfo = initialPlatformInfo;
      assertCurrent();
      if (platformInfo) {
        nextPlatform = platformInfo;
        nextFormat = platformInfo.formatId || platformInfo.capability?.format || detection?.formatId || 'unknown';
        const capability = platformInfo.capability || platformInfo.slices?.[0]?.capability;
        nextBridge = capability?.architecture === 'arm64';
        if (nextBridge) {
          try {
            await awaitLegacyOpen();
            assertCurrent();
            if (opening.legacyFailure) throw opening.legacyFailure;
            const allRegions=[...(platformInfo.slices||[]).flatMap((slice)=>slice.regions||[]),platformInfo.raw].filter(Boolean);
            const registered = await step(this._callTo('legacy','setRegions',{regions:allRegions}, null, null, { opening }));
            if (opening.legacyFailure) throw opening.legacyFailure;
            if (registered?.ok === false) throw new Error(registered.error || 'Legacy region registration failed');
          } catch (error) {
            assertCurrent();
            if (error?.stale || error?.name === 'AbortError') throw error;
            // REG-BRIDGE-INIT (tests/audit-9993-backend.test.mjs): a
            // rejected ARM64 region list leaves the platform file usable.
            // Keep the diagnostic separate from file truncation inference.
            opening.legacyFailure ??= error;
          }
        } else {
          cancelSpeculativeLegacy();
        }
        normalizeIntegrityWarnings(
          platformInfo,
          [platformError?.message],
          Boolean(platformInfo?.truncated === true || detection?.truncated === true),
        );
        result=platformInfo;
      } else {
        if (detection?.formatId === 'elf' || sniffedFormatId === 'elf' || platformError?.formatId === 'elf') {
          cancelSpeculativeLegacy();
          throw platformError || new Error('ELF open failed in platform worker.');
        }
        opening.optionalLegacy = false;
        const legacy=await awaitLegacyOpen();
        const fallbackFormatId = legacyFallbackFormatId(legacy);
        assertCurrent();
        // REG-MACHO-PLATFORM-LOSS: CAFEBABE can be Java. A raw-only
        // legacy result cannot replace a crashed platform parser.
        if (opening.platformLoss && fallbackFormatId !== 'macho') throw opening.platformLoss.failure;
        if (fallbackFormatId === null) {
          const error = new Error('Legacy fallback could not determine a supported binary format; open failed.');
          error.code = 'BACKEND_LEGACY_FORMAT_UNSUPPORTED';
          throw error;
        }
        nextLegacy=legacy;
        if (fallbackFormatId === 'macho') {
          nextFormat='macho';
          legacy.formatId = 'macho';
          for (const slice of legacy.slices || []) slice.capability = legacySliceCapability(slice);
          legacy.capability = legacy.slices?.[0]?.capability || legacySliceCapability(null);
          legacy.platform = {
            compatibility:'legacy-macho', sourceBackedDetection:false, detected:detection,
            normalizedDyldTruth:false, duplicateUniversalParseAvoided:false,
            platformSelectedSliceReparseAvoided:false, legacyCompatibilityParseRequired:true,
            ...(platformError ? { normalizedDyldError: platformError.message } : {}),
          };
          nextPlatform = { formatId:'macho', capability:legacy.capability, detection:detection||{formatId:'macho'}, normalizedDyldTruth:false, compatibility:'legacy-macho', fallbackFromPlatformFailure:true };
        }
        normalizeIntegrityWarnings(
          legacy,
          [platformError?.message],
          Boolean(detection?.truncated === true),
        );
        result=legacy;
      }
    }
    assertCurrent();
    // REG-OPEN-PARTICIPANT (tests/audit-9993-backend.test.mjs): the
    // unused CAFEBABE stage rolls back even when its reply arrived first.
    // REG-BRIDGE-COMMIT (tests/audit-9993-backend.test.mjs): only a
    // legacy descriptor requires that port. ELF can lose its bridge after
    // setRegions and still use the acknowledged platform file.
    opening.optionalLegacy = !nextLegacy;
    await Promise.all([
      this._confirmOpen(opening, 'legacy', !!nextLegacy || (nextBridge && !opening.legacyFailure)),
      this._confirmOpen(opening, 'platform', !!initialPlatformInfo),
    ]);
    assertCurrent();
    // REG-MACHO-PLATFORM-LOSS (tests/audit-9993-backend.test.mjs):
    // the platform can crash after rejecting its parse, while the legacy
    // commit is pending. A raw-only ack still cannot establish Mach-O.
    if (opening.platformLoss && nextFormat !== 'macho') throw opening.platformLoss.failure;
    // REG-BRIDGE-COMMIT: a fatal "legacy import failed" can follow its
    // ack while the platform is pending. Publish once with a warning and
    // no bridge even when both promises have already resolved.
    if (nextBridge && opening.legacyFailure) {
      nextBridge = false;
      const error = opening.legacyFailure;
      recordFallback('backend:arm64-bridge-init', error);
      result.arm64BridgeError = 'ARM64 bridge unavailable: ' + (error?.message || String(error));
      result.warnings.push(result.arm64BridgeError);
    }
    this._opening = null;
    this._committedWorkers.clear();
    for (const [name, { worker, id, confirmed, inactive }] of opening.participants) {
      // REG-LATE-BRIDGE-ERROR (tests/audit-9993-backend.test.mjs):
      // after a timeout, only the acknowledged ELF port gets releaseOpen.
      if (inactive || !confirmed) continue;
      this._committedWorkers.set(name, worker);
      // REG-OPEN-PURGE: advance the port's epoch only on publication.
      // A failed Mach-O parse must leave the previous ELF epoch intact.
      if (name === 'platform') this._platformEpochs.set(worker, openTransportEpoch);
      try { worker.postMessage({ t:'releaseOpen', epoch:openTransportEpoch, openRequestId:id }); }
      catch (error) { recordFallback('backend:release-open-snapshot', error); }
    }
    this.advanceEpoch(opening);
    this.file=file;
    this.formatId=nextFormat;
    this._activeMachArchitecture=null;
    this.platformInfo=nextPlatform;
    this.legacyInfo=nextLegacy;
    this.arm64Bridge=nextBridge;
    this.contentHash=null;
    this.binaryId=null;
    this._binaryIdFlight?.controller.abort(cancelledRequestError('Binary identity superseded by a new file.'));
    this._binaryIdFlight=null;
    this._binaryIdPromise=null;
    if (opening.identity && nextFormat === 'macho') {
      // A failed speculative read leaves ensureBinaryId free to retry.
      // Never publish a digest before the transaction commits.
      const flight = opening.identity;
      opening.identity = null;
      if (!flight.settled) {
        this._binaryIdFlight = flight;
        this._binaryIdPromise = flight.promise;
      } else if (flight.value) this.binaryId = flight.value;
    }
    return result;
    } catch (openError) {
      if (this._opening === opening && this.transportEpoch === openTransportEpoch && !this.disposed) {
        this._cancelTransport(openTransportEpoch, 'rollback', opening);
        this._rejectOpenPending(opening, openError);
        // REG-INDEX-RESTORE (#10211, scan-parallel-equivalence.test.mjs):
        // the legacy worker may already have restored the old file and
        // ignored the failed epoch's cancel. Resume both it and the pool.
        this.transportEpoch = opening.rollbackEpoch;
        this.setIndexPriority(false);
        this._opening = null;
        // REG-OPEN-PURGE: a rejected parse must purge the restored epoch.
        // Successful opens drain the same queue in advanceEpoch().
        if (this._platformPurgePending) this._flushPlatformPurge();
        // REG-DEFERRED-FATAL: failed fallback after a platform crash must
        // notify once even when the legacy ack timeout raised AbortError.
        if (opening.platformLoss?.fatal) this._notifyFatal(opening, opening.platformLoss.failure);
      }
      throw openError;
    } finally {
      opening.identity?.controller.abort(cancelledRequestError('Open abandoned.'));
      cancelSpeculativeLegacy();
    }
  }

  probe() {
    // REG-BRIDGE-INIT (tests/audit-9993-backend.test.mjs): after failed
    // setRegions the platform chunk reader supplies bytes only. Surface
    // the failure to the viewer instead of reporting a working ARM64 engine.
    if (this.platformInfo?.arm64BridgeError) return Promise.reject(new Error(this.platformInfo.arm64BridgeError));
    const raw = this.formatId === 'unknown' && this.legacyInfo?.format === 'Raw binary';
    const architecture = raw ? this.legacyInfo.raw?.capability?.architecture : this.platformInfo?.capability?.architecture;
    if (this.formatId === 'macho' || this.arm64Bridge || (raw && architecture === 'arm64')) {
      return this._callTo('legacy', 'probe', {});
    }
    // REG-DECODE-DIAGNOSTIC (tests/audit-9993-backend.test.mjs):
    // platform's probe only checks the file descriptor. Raw and ELF x86
    // need an actual decoder probe rejection for App's hex/retry path.
    if (raw || architecture === 'x86_64' || architecture === 'riscv64') {
      return this.probeArchitectures().then(result => {
        if (!result?.ok) throw new Error(result?.error || 'Disassembler initialization failed');
        if (architecture && !result.support?.[architecture]) throw new Error('Unsupported architecture: ' + architecture);
        return result;
      });
    }
    return this._callTo('platform', 'probe', {});
  }

  probeArchitectures() {
    if (this.disposed) return Promise.resolve({ ok:false, error:'Backend has been disposed.', support:{ arm64:false, x86_64:false } });
    if (this._archProbe) return this._archProbe;
    // Capstone capability is a property of the engine runtime, not of the
    // binary this Backend has open, so a settled probe result stays valid for
    // the Backend lifetime. Regenerating a probe Worker (plus its WASM module
    // init) per sequential decode makes every disassembly pay a fixed
    // re-probe tax; only failure results are retried (#5957).
    if (this._archProbeResult) return Promise.resolve(this._archProbeResult);
    this._archProbe = new Promise((resolve) => {
      let worker;
      try {
        worker = new Worker(new URL('./platform/capstone-probe-worker.js', import.meta.url));
      } catch (error) {
        resolve({ ok: false, error: error?.message || String(error), support: { arm64: false, x86_64: false } });
        return;
      }
      this._archProbeWorker = worker;
      let finished = false;
      const finish = (value) => {
        if (finished) return;
        finished = true;
        if (this._archProbeWorker === worker) this._archProbeWorker = null;
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        try { worker.terminate(); } catch { recordFallback('backend:catch_L822'); /* best effort */ }
        resolve(value);
      };
      this._archProbeFinish = finish;
      worker.onmessage = (event) => finish(event.data);
      const fail = (event) => finish({ ok: false, error: event?.message || event?.error?.message || 'architecture probe worker failed', support: { arm64: false, x86_64: false } });
      worker.onerror = fail;
      worker.onmessageerror = fail;
      try { worker.postMessage({ t: 'probe' }); }
      catch (error) { finish({ ok:false, error:error.message, support:{ arm64:false, x86_64:false } }); }
    }).then((value) => {
      if (!this.disposed && value?.ok === true) this._archProbeResult = freezeArchitectureProbeResult(value);
      return value;
    }).finally(() => { this._archProbe = null; this._archProbeFinish = null; });
    return this._archProbe;
  }

  _resolveRegionState(create = false) {
    if (!this._regionStateByEpoch) {
      if (!create) return;
      this._regionStateByEpoch = new Map();
    }
    // REG-T3-REMAP-COMMIT (tests/macho-large-image-metadata.test.mjs):
    // when E2 commits after only platform mapped 0x4000, legacy still
    // serves 0x18000. Carry the same confirmations and pending deliveries
    // into the committed epoch, even if another open has already started.
    const maps = this._regionStateByEpoch;
    const opening = this._opening;
    const committed = opening?.rollbackEpoch ?? this.transportEpoch;
    const staged = this._stagedRegionState;
    if (staged && staged.opening !== opening) {
      this._stagedRegionState = null;
      if (staged.epoch === committed && staged.startGen !== this.gen) maps.set(committed, staged.map);
    }
    // REG-T3-REMAP-ROLLBACK (tests/macho-large-image-metadata.test.mjs):
    // E2 may register 0x4000 then roll back to E1, where legacy still
    // serves 0x18000. Keep just the committed owner and one staged map.
    for (const epoch of maps.keys()) if (epoch !== committed) maps.delete(epoch);
    const current = opening ? this._stagedRegionState?.map : maps.get(committed);
    if (current || !create) return current;
    const map = { generation:0, pending:0, confirmed:new Map() };
    if (opening) {
      this._stagedRegionState = { opening, epoch:this.transportEpoch, startGen:this.gen, map };
    } else maps.set(committed, map);
    return map;
  }

  // REG-COMMITTED-REMAP (tests/macho-large-image-metadata.test.mjs):
  // A maps VA 104 to byte 120, then B fails with a 16-byte ELF header.
  // The worker has applied A's map even if its reply arrives during B.
  // Only that exact rollback map may receive confirmations across epochs.
  _isRollbackRegistration(pending) {
    return pending.regionMap && pending.transportEpoch === this._opening?.rollbackEpoch
      && this._regionStateByEpoch?.get(pending.transportEpoch) === pending.regionMap;
  }

  _ownsRegionMap(map) {
    return this._resolveRegionState() === map
      || (this._opening && this._regionStateByEpoch?.get(this._opening.rollbackEpoch) === map);
  }

  async registerRegions(regions) {
    // REG-T3-REGION-EPOCH (tests/macho-large-image-metadata.test.mjs):
    // if one peer rejects before the other maps VA 0 from 0x18000 to
    // 0x4000, wait for both. No overlapping registration may expose 91
    // as a complete read from the new map (92 at byte 104).
    // REG-T3-REMAP-OWNER (tests/macho-large-image-metadata.test.mjs):
    // platform can apply 0x4000 while legacy still maps 0x18000. A
    // successful peer or an older acknowledgement cannot certify legacy.
    const opening = this._opening;
    const map = this._resolveRegionState(true);
    const generation = ++map.generation;
    map.pending++;
    this._readAtAhead = null;
    try {
      const routes = this.formatId === 'macho' || this.arm64Bridge ? ['platform', 'legacy'] : [this._engineWorker('readAt')];
      const jobs = routes.map(async route => {
        // REG-T3-LATE-REGISTRATION (tests/macho-large-image-metadata.test.mjs):
        // tie a delayed acknowledgement of byte 92 to this exact attempt.
        await this._callTo(route, 'setRegions', { regions }, null, null, { opening, regionMap:map });
        // REG-T3-ACK-ORDER (tests/macho-large-image-metadata.test.mjs):
        // legacy #1 can arrive after #2 already confirmed 0x4000. Only
        // advance the live route, never overwrite #2 or certify a retry.
        if (!this.disposed && this._ownsRegionMap(map) && (map.confirmed.get(route) ?? 0) < generation) {
          map.confirmed.set(route, generation);
        }
      });
      const results = await Promise.allSettled(jobs);
      if (this.disposed || !this._ownsRegionMap(map)) throw new StaleRequestError();
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      return { ok: true };
    } finally {
      map.pending--;
    }
  }

  search(params, onProgress) {
    const architecture = String(params?.architecture || this._activeMachArchitecture || this.platformInfo?.capability?.architecture || '').toLowerCase();
    if (this.formatId === 'macho' && architecture && !isLegacyMachArchitecture(architecture) && params?.kind !== 'hex' && params?.kind !== 'text') {
      return this._callTo('platform', 'search', params, null, onProgress);
    }
    return this.call('search', params, null, onProgress);
  }

  cancel(request) {
    // REG-REJECTED-CANCEL (backend-open-race-current-oracle.test.mjs):
    // a search rejected during open B has no ID. It must not cancel B.
    const requestId = request == null ? this.lastRequestId
      : typeof request === 'number' ? request : request.requestId;
    if (requestId == null) return false;
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    this.pending.delete(requestId);
    if (typeof pending.onCancel === 'function') {
      try { pending.onCancel(); } catch { recordFallback('backend:catch_L860'); /* local settlement is authoritative */ }
    } else {
      const epoch = pending.platformPurge?.epoch ?? pending.transportEpoch;
      try { this._worker(pending.workerName).postMessage({ t:'cancel', requestId, epoch }); } catch { recordFallback('backend:catch_L862'); /* local settlement is authoritative */ }
    }
    pending.reject(cancelledRequestError());
    if (this._platformPurgePending && pending.workerName === 'platform') this._flushPlatformPurge();
    return true;
  }

  cancelSearch(request) {
    if (request == null) return false;
    return this.cancel(request);
  }

  // ARTIFACT-FILE-SWITCH (tests/phase4/integration/public-artifact-route.test.mjs):
  // while opening B, the public binary ID can still be A's. Check ownership
  // before identity lookup and again when a deferred producer gets its turn.
  // A rollback restores the transport epoch, but not the file session.
  _analysisSession() {
    const session = this._fileSession, file = this.file, gen = this.gen, transport = this.transportEpoch;
    const isCurrent = () => !this._opening && session === this._fileSession && file === this.file
      && gen === this.gen && transport === this.transportEpoch;
    const assertCurrent = () => { if (!isCurrent()) throw new StaleRequestError(); };
    assertCurrent();
    return { isCurrent, assertCurrent };
  }

  analyze(sliceIndex, options = {}) {
    if (this._opening) return Promise.reject(new StaleRequestError());
    if (this.formatId === 'macho') {
      const capability = this.legacyInfo?.slices?.[sliceIndex]?.capability
        || this.platformInfo?.slices?.[sliceIndex]?.capability
        || this.platformInfo?.capability;
      const architecture = String(capability?.architecture || '').toLowerCase();
      if (architecture) this._activeMachArchitecture = architecture;
    }
    const explicitRoute = Object.hasOwn(options, 'route');
    const route = normalizeAnalysisRoute(options.route ?? this.analysisRoute);
    if (route === ANALYSIS_ORCHESTRATION_ROUTE.CURRENT) return this._analyzeCurrent(sliceIndex, options);
    if (explicitRoute) return this._analyzeArtifact(sliceIndex, options);
    return this._analyzeArtifactPublic(sliceIndex, options);
  }

  _analyzeCurrent(sliceIndex, options = {}) {
    if (this.formatId !== 'macho') {
      return awaitCancellableProducer(this._callTo('platform', 'analyze', this._platformAnalyzeParams(sliceIndex, options)), options.signal);
    }
    return this._analyzeCurrentMachO(sliceIndex, options);
  }

  // REG-DEBUG-FILE-IDENTITY (tests/loader-debug-file-cache.test.mjs): a result
  // is keyed by the debug files it was made with, and made with only those.
  _attachedDebugFiles() {
    const held = this._debugFiles;
    return held && held.transport === this.transportEpoch && held.file === this.file ? held.ids : [];
  }

  _platformAnalyzeParams(sliceIndex, options) {
    const debugFiles = options.debugFiles ?? this._attachedDebugFiles();
    return debugFiles.length ? { sliceIndex, debugFiles } : { sliceIndex };
  }

  async _analyzeCurrentMachO(sliceIndex, options = {}) {
    const uiEpoch = this.gen, transportEpoch = this.transportEpoch, file = this.file;
    const assertCurrent = () => {
      if (uiEpoch !== this.gen || transportEpoch !== this.transportEpoch || file !== this.file) throw new StaleRequestError();
    };
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    const wantNormalized = !!this.platformInfo?.normalizedDyldTruth;
    const legacyReq = this._callTo('legacy', 'analyze', { sliceIndex });
    const legacyPromise = awaitCancellableProducer(legacyReq, options.signal);
    let platformReq = null;
    let normalizedOutcome = null;
    if (wantNormalized) {
      platformReq = this._callTo('platform', 'analyze', this._platformAnalyzeParams(sliceIndex, options));
      normalizedOutcome = awaitCancellableProducer(platformReq, options.signal).then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      );
    }
    let enriched;
    try {
      const legacy = await legacyPromise;
      assertCurrent();
      // #8712 / #2622 startup graph tests: eager dyld decoding reaches 206
      // modules (limit <200). REG-DISCOVERY-LOAD-ABORT: release the scheduler
      // slot on abort even when a module fetch is stalled. Recheck ownership
      // before the first supplemental read if the file changed during import.
      const { augmentAnalysisResultWithChainedImports } = await awaitCancellableProducer(
        import('./chained.js'), options.signal,
      );
      assertCurrent();
      if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
      enriched = await augmentAnalysisResultWithChainedImports(file, sliceIndex, legacy);
      assertCurrent();
      if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    } catch (error) {
      try { platformReq?.cancel?.(); } catch { recordFallback('backend:catch_L921'); /* best effort */ }
      throw error;
    }
    if (!normalizedOutcome) {
      return markMachOSymbolTruthIncomplete(enriched, this.legacyInfo?.platform?.normalizedDyldError || 'normalized-macho-analysis-unavailable');
    }
    const outcome = await normalizedOutcome;
    if (outcome.ok) {
      assertCurrent();
      return mergeMachOAnalysisResults(enriched, outcome.value);
    }
    const error = outcome.error;
    if (error?.name === 'AbortError' || options.signal?.aborted) throw options.signal?.reason ?? error;
    if (error?.stale) throw error;
    assertCurrent();
    return markMachOSymbolTruthIncomplete(enriched, error?.message || 'normalized-macho-analysis-failed');
  }

  _analysisArtifactDescriptor(sliceIndex, options = {}) {
    const debugFiles = options.debugFiles ?? this._attachedDebugFiles();
    const capability = this.formatId === 'macho'
      ? (this.legacyInfo?.slices?.[sliceIndex]?.capability || this.platformInfo?.slices?.[sliceIndex]?.capability || this.platformInfo?.capability)
      : (this.platformInfo?.slices?.[sliceIndex]?.capability || this.platformInfo?.capability);
    const architecture = capability?.architecture || 'unknown';
    return createWorkerAnalysisArtifactDescriptor({
      binaryId:options.binaryId,
      sliceIndex:Number(sliceIndex),
      architecture,
      artifactKind:'backend-analysis-result',
      producerVersion:options.producerVersion ?? BACKEND_ANALYSIS_ARTIFACT_VERSIONS.producer,
      loaderVersion:options.loaderVersion ?? BACKEND_ANALYSIS_ARTIFACT_VERSIONS.loader,
      architectureSemanticVersion:options.architectureSemanticVersion ?? BACKEND_ANALYSIS_ARTIFACT_VERSIONS.architectureSemantic,
      abiSemanticVersion:options.abiSemanticVersion ?? BACKEND_ANALYSIS_ARTIFACT_VERSIONS.abiSemantic,
      semanticSchemaVersion:options.semanticSchemaVersion ?? BACKEND_ANALYSIS_ARTIFACT_VERSIONS.semanticSchema,
      config:{ sliceIndex:Number(sliceIndex), formatId:this.formatId, architecture,
        ...(debugFiles.length ? { debugFiles:debugFiles.join(',') } : {}), ...(options.config || {}) },
      originRefs:[`binary:${String(options.binaryId || '')}`],
    });
  }

  _semanticFunctionArtifactDescriptor(options = {}) {
    const abiId = String(options.abiId || '');
    if (!abiId) throw new TypeError('semantic-function-abi-id-required');
    const architecture = String(options.architecture || 'x86_64');
    const target = semanticFunctionTarget(architecture);
    return createWorkerAnalysisArtifactDescriptor({
      binaryId:options.binaryId,
      sliceIndex:Number(options.sliceIndex ?? 0),
      architecture,
      artifactKind:target.artifactKind,
      producerVersion:target.analysisVersion,
      loaderVersion:BACKEND_ANALYSIS_ARTIFACT_VERSIONS.loader,
      architectureSemanticVersion:target.architectureSemanticVersion,
      abiSemanticVersion:`${abiId}@${String(options.abiSemanticVersion || '1')}`,
      semanticSchemaVersion:target.schemaVersion,
      config:{
        address:BigInt(options.address).toString(),
        length:Number(options.length),
        architecture,
        abiId,
        platform:String(options.platform || 'unknown'),
        decoderSemanticVersion:target.decoderSemanticVersion,
        analysisVersion:target.analysisVersion,
        name:options.name ?? null,
        functionPrototype:options.functionPrototype ?? null,
        dataEndianness:String(options.dataEndianness || 'unknown'),
        instructionEndianness:String(options.instructionEndianness || 'unknown'),
        ...(options.riscvIsa == null ? {} : { riscvIsa:options.riscvIsa }),
      },
      keyExtras:{
        decoderContract:target.decoderContract,
        decoderSemanticVersion:target.decoderSemanticVersion,
        semanticRoute:'machine-effects>semantic-ir-v2>cfg>ssa>memoryssa>compat>shared-decompiler',
      },
      upstreamArtifactIds:options.upstreamArtifactIds ?? [],
      originRefs:[`binary:${String(options.binaryId)}`, `virtual-address:${BigInt(options.address).toString()}`],
    });
  }

  /**
   * Production Backend/API orchestration for the shared semantic-function
   * route. It adds no legacy fallback and promotes no capability by itself: the
   * architecture must already be registered with an exact lifter and a
   * supported calling convention.
   */
  async analyzeSemanticFunction(options = {}) {
    const address = semanticFunctionAddress(options.address);
    const length = requirePrimitiveSafeInteger(options.length, 'semantic-function-bounded-length-required');
    if (length < 1 || length > X86_SEMANTIC_FUNCTION_MAX_DECODE_BYTES) {
      throw new TypeError('semantic-function-bounded-length-required');
    }
    const architecture = options.architecture == null || options.architecture === ''
      ? 'x86_64'
      : requirePrimitiveString(options.architecture, 'semantic-function-architecture-required');
    const target = semanticFunctionTarget(architecture);
    const abiId = options.abiId == null || options.abiId === ''
      ? ''
      : requirePrimitiveString(options.abiId, 'semantic-function-abi-id-required');
    if (!target.abiIds.includes(abiId)) throw new TypeError(`semantic-function-${architecture}-abi-required`);
    const sliceIndex = options.sliceIndex == null
      ? 0
      : requirePrimitiveSafeInteger(options.sliceIndex, 'semantic-function-slice-index-required');
    if (sliceIndex < 0) throw new TypeError('semantic-function-slice-index-required');
    const formatMetadata = this.platformInfo?.productDescriptor?.formatMetadata
      || this.platformInfo?.slices?.[sliceIndex]?.info?.descriptor?.formatMetadata
      || {};
    const dataEndianness = String(options.dataEndianness || formatMetadata.endian || this.platformInfo?.capability?.endianness || 'unknown');
    const instructionEndianness = String(options.instructionEndianness || (architecture === 'arm64' ? 'little' : dataEndianness));
    const riscvIsa = architecture === 'riscv64'
      ? (options.riscvIsa || resolveRiscvIsaProfile(formatMetadata.riscvIsa, address, { allowAssumed:true }))
      : null;
    const { isCurrent, assertCurrent } = this._analysisSession();
    const binaryId = options.binaryId ?? await this.ensureBinaryId({ signal:options.signal, onProgress:options.onIdentityProgress });
    assertCurrent();
    const descriptor = this._semanticFunctionArtifactDescriptor({
      ...options, architecture, binaryId, address, length, abiId, dataEndianness, instructionEndianness, riscvIsa,
    });
    const result = await this._artifactRuntime().request({
      descriptor,
      signal:options.signal ?? null,
      budget:options.budget ?? null,
      priority:options.priority ?? 'current',
      // Artifact completeness describes whether this bounded analysis request
      // finished, not whether every decoded instruction has exact semantics.
      completeness:options.completeness ?? 'complete',
      validate:(payload) => payload?.route === 'phase5-shadow-v2'
        && payload?.pipeline?.instrumentation?.v2Executed === true
        && payload?.abiId === abiId,
      creation:{ backend:'Backend', route:'phase5-shadow-v2', abiId, address:address.toString(), length },
      produce:async ({ signal }) => {
        assertCurrent();
        const decoded = await this.disassembleAt(address, { architecture, length, signal, riscvIsa });
        assertCurrent();
        if (!decoded?.supported || !decoded?.found || !decoded.instructions?.length) throw new Error(`semantic-function-${architecture}-decode-unavailable`);
        const decodedWithOrigins = decoded.instructions.map((instruction) => {
          const instructionAddress = BigInt(instruction.address);
          const instructionLength = Number(instruction.length ?? instruction.size);
          const relative = instructionAddress - address;
          const byteStart = decoded.fileOffset == null ? null : BigInt(decoded.fileOffset) + relative;
          return {
            ...instruction,
            origin:{
              byteRanges:byteStart == null ? [] : [{ binaryId, start:byteStart, length:instructionLength }],
              virtualRanges:[{ sliceId:descriptor.sliceId, start:instructionAddress, length:instructionLength }],
            },
          };
        });
        return await awaitCancellableProducer(this._callTo('platform', 'semanticFunction', {
          input:{
            binaryId,
            sliceId:descriptor.sliceId,
            architecture,
            platform:options.platform || target.defaultPlatform(this.formatId),
            abiId,
            decoderSemanticVersion:target.decoderSemanticVersion,
            analysisVersion:target.analysisVersion,
            instructions:decodedWithOrigins,
            name:options.name,
            functionPrototype:options.functionPrototype ?? null,
            dataEndianness,
            instructionEndianness,
            ...(riscvIsa == null ? {} : { architectureProfile:riscvIsa }),
            machineEffectsContext:{
              dataEndianness,
              instructionEndianness,
              ...(riscvIsa?.instructionAlignment == null ? {} : { instructionAlignment:Number(riscvIsa.instructionAlignment) }),
            },
          },
        }), signal);
      },
    });
    if (!isCurrent()) {
      await this._artifactRuntime().store.delete(descriptor.artifactId).catch(() => {});
      throw new StaleRequestError();
    }
    return Object.freeze({ ...result.payload, artifactId:descriptor.artifactId, reused:result.reused === true });
  }

  _startBinaryIdentity(file, chunkBytes = undefined, observe = null) {
    const controller = new AbortController();
    const flight = { file, value:null, controller, waiters:new Set(), settled:false, promise:null };
    flight.promise = sha256BlobHex(file, {
      chunkBytes,
      signal:controller.signal,
      onProgress:(progress) => {
        observe?.(progress);
        for (const waiter of flight.waiters) {
          try { waiter.onProgress?.(progress); } catch { recordFallback('backend:catch_L1113'); /* progress observers cannot own the producer */ }
        }
      },
    }).then((result) => {
      if (controller.signal.aborted) throw controller.signal.reason;
      const binaryId = createBinaryIdFromDigest(result.hex);
      flight.value = binaryId;
      if (this._binaryIdFlight === flight) {
        if (this.file !== file) throw new StaleRequestError();
        this.binaryId = binaryId;
      }
      return binaryId;
    }).finally(() => {
      flight.settled = true;
      if (this._binaryIdFlight === flight) this._binaryIdFlight = null;
      if (this._binaryIdPromise === flight.promise) this._binaryIdPromise = null;
    });
    flight.promise.catch(() => {});
    return flight;
  }

  async ensureBinaryId(options = {}) {
    if (this.binaryId) return this.binaryId;
    if (!this.file) throw new Error('binary-id-file-unavailable');
    if (options.signal?.aborted) throw cancelledRequestError(String(options.signal.reason || 'Binary identity request cancelled.'));
    const file = this.file;
    let flight = this._binaryIdFlight;
    if (flight?.controller.signal.aborted && flight.waiters.size === 0) {
      if (this._binaryIdFlight === flight) this._binaryIdFlight = null;
      if (this._binaryIdPromise === flight.promise) this._binaryIdPromise = null;
      flight = null;
    }
    if (!flight) {
      flight = this._startBinaryIdentity(file, options.chunkBytes);
      this._binaryIdFlight = flight;
      this._binaryIdPromise = flight.promise;
    }
    const signal = options.signal ?? null;
    const waiter = { onProgress:typeof options.onProgress === 'function' ? options.onProgress : null };
    flight.waiters.add(waiter);
    return new Promise((resolve, reject) => {
      let done = false;
      const detach = (consumerCancelled = false) => {
        if (done) return;
        done = true;
        signal?.removeEventListener?.('abort', onAbort);
        flight.waiters.delete(waiter);
        if (consumerCancelled && !flight.settled && flight.waiters.size === 0) {
          flight.controller.abort(cancelledRequestError('Binary identity has no active consumers.'));
        }
      };
      const onAbort = () => {
        detach(true);
        reject(cancelledRequestError(String(signal?.reason || 'Binary identity request cancelled.')));
      };
      signal?.addEventListener?.('abort', onAbort, { once:true });
      if (signal?.aborted) return onAbort();
      flight.promise.then(
        (value) => { detach(false); resolve(value); },
        (error) => { detach(false); reject(error); },
      );
    });
  }

  async _analyzeArtifactPublic(sliceIndex, options = {}) {
    const { assertCurrent } = this._analysisSession();
    const binaryId = options.binaryId ?? await this.ensureBinaryId({ signal:options.signal, onProgress:options.onIdentityProgress });
    if (options.signal?.aborted) throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
    assertCurrent();
    return this._analyzeArtifact(sliceIndex, {
      ...options,
      binaryId,
      completeness:Object.hasOwn(options, 'completeness') ? options.completeness : DEFAULT_ARTIFACT_COMPLETENESS,
    });
  }

  async _analyzeArtifact(sliceIndex, options = {}) {
    if (!Object.hasOwn(options, 'completeness')) throw new TypeError('analysis-artifact-completeness-required');
    options = { ...options, debugFiles:options.debugFiles ?? this._attachedDebugFiles() };
    const { isCurrent, assertCurrent } = this._analysisSession();
    const descriptor = this._analysisArtifactDescriptor(sliceIndex, options);
    assertCurrent();
    // REG-ARTIFACT-REOPEN-STALE (tests/phase4/integration/backend-open-race-current-oracle.test.mjs):
    // Rapidly reopening the same binary shares descriptor.artifactId in the
    // orchestrator. If the newer open joins the prior epoch's in-flight producer,
    // the prior producer's StaleRequestError rejects the shared flight even
    // though the newer open is still current (leaving symbols empty). Retry
    // while this open remains current and un-aborted.
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await this._artifactRuntime().request({
          descriptor,
          signal:options.signal ?? null,
          budget:options.budget ?? null,
          priority:options.priority ?? 'current',
          completeness:options.completeness,
          validate:options.validate ?? null,
          creation:{ backend:'Backend', formatId:this.formatId, sliceIndex:Number(sliceIndex) },
          produce:({ signal }) => {
            assertCurrent();
            return this._analyzeCurrent(sliceIndex, { ...options, route:ANALYSIS_ORCHESTRATION_ROUTE.CURRENT, signal });
          },
        });
        break;
      } catch (error) {
        if (attempt < 3 && error?.stale && isCurrent() && !options.signal?.aborted) continue;
        throw error;
      }
    }
    if (!isCurrent()) {
      await this._artifactRuntime().store.delete(descriptor.artifactId).catch(() => {});
      throw new StaleRequestError();
    }
    return result.payload;
  }

  guessFunctions(regionId, limit, onProgress, options = {}) {
    const architecture = String(options.architecture || this._activeMachArchitecture || this.platformInfo?.capability?.architecture || '').toLowerCase();
    if (this.formatId === 'macho' && architecture && !isLegacyMachArchitecture(architecture)) {
      const params={regionId,limit,architecture,...(options.autoWasm?{autoWasm:true}:{})};
      const request=this._callTo('platform','guessFunctions',params,null,onProgress);
      return options.autoWasm ? restoreAutoWasmError(request,request,'function_seeds','関数候補の抽出用 WASM モジュールを実行できませんでした。ページを再読み込みし、改善しない場合はブラウザを更新してください。') : request;
    }
    const params = options.autoWasm ? { regionId, limit, autoWasm:true } : { regionId, limit };
    if (options.analysisPriority === 'background') params.analysisPriority = 'background';
    const request = this.call('guessFunctions', params, null, onProgress);
    return options.autoWasm ? restoreAutoWasmError(request, request, 'function_discovery', '関数検出用 WASM モジュールを実行できませんでした。ページを再読み込みし、改善しない場合は別のブラウザでお試しください。') : request;
  }
  _ensureScanPool() {
    if (!this._scanPool) {
      this._scanPool = new ScanWorkerPool({
        maxWorkers: computeMaxScanWorkers({ document: { hidden: false } }),
        workerFactory: this._scanWorkerFactory || undefined,
      });
      if (this._indexPaused) this._scanPool.setIndexPriority(true);
    }
    return this._scanPool;
  }

  /** Blocks worth preparing at once: one for each scan worker and the next one. */
  engineBlockLimit() { return this.disposed || !this._canUseParallelScan('') ? 0 : this._ensureScanPool().maxWorkers + 1; }
  /**
   * One self-contained engine block on a scan worker, or null when the caller
   * has to run it. REG-STATE-SCAN-WORKERS (tests/state-scan-workers.test.mjs).
   */
  runEngineBlock(task) {
    if (!this.engineBlockLimit()) return null;
    return this._ensureScanPool().runTask({ t:'engineBlock', payload:{ task }, transfer:[task.block], epoch:this._scanEpoch, priority:1 });
  }

  _resolveScanEffectiveArch(limits = null) {
    const machArch = this.formatId === 'macho'
      ? (this._activeMachArchitecture || this.legacyInfo?.slices?.[0]?.capability?.architecture || '')
      : '';
    return String(limits?.architecture || machArch || this.platformInfo?.capability?.architecture || '').toLowerCase();
  }

  _canUseParallelScan(effectiveArch) {
    return (!effectiveArch || isLegacyMachArchitecture(effectiveArch))
      && !!(this.file && typeof this.file.slice === 'function')
      && (typeof Worker !== 'undefined' || typeof this._scanWorkerFactory === 'function')
      && !(typeof document !== 'undefined' && document.hidden);
  }

  _orchestrateParallelScan(onProgress, executor) {
    const outerId = this.seq++;
    this.lastRequestId = outerId;
    const uiEpoch = this.gen;
    const transportEpoch = this.transportEpoch;
    const scanEpoch = this._scanEpoch;
    const sourceFile = this.file;

    let settled = false;
    let aborted = false;
    let activeChild = null;
    let outerResolve = null;
    let outerReject = null;

    const isCurrent = () => !aborted
      && !this.disposed
      && uiEpoch === this.gen
      && transportEpoch === this.transportEpoch
      && scanEpoch === this._scanEpoch
      && sourceFile === this.file;

    const currentAbortError = () => {
      if (this.disposed) return disposedBackendError();
      if (uiEpoch !== this.gen || transportEpoch !== this.transportEpoch || scanEpoch !== this._scanEpoch || sourceFile !== this.file) {
        return new StaleRequestError();
      }
      return cancelledRequestError();
    };

    const setActiveChild = (child) => {
      activeChild = child;
      if (aborted && child) {
        activeChild = null;
        try {
          if (typeof child.cancel === 'function') child.cancel();
          else if (typeof child === 'function') child();
        } catch { recordFallback('backend:catch_L1256'); /* best effort */ }
      }
    };

    const clearActiveChild = (child) => {
      if (child == null || activeChild === child) activeChild = null;
    };

    const cancelActiveChild = () => {
      const child = activeChild;
      activeChild = null;
      if (!child) return;
      try {
        if (typeof child.cancel === 'function') child.cancel();
        else if (typeof child === 'function') child();
      } catch { recordFallback('backend:catch_L1271'); /* best effort */ }
    };

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      this.pending.delete(outerId);
      outerResolve(value);
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      this.pending.delete(outerId);
      outerReject(error);
    };

    const promise = new Promise((resolve, reject) => {
      outerResolve = resolve;
      outerReject = reject;
      this.pending.set(outerId, {
        resolve: finishResolve,
        reject: finishReject,
        uiEpoch,
        transportEpoch,
        workerName: 'scan-pool',
        onProgress: typeof onProgress === 'function' ? onProgress : null,
        onCancel: () => {
          aborted = true;
          cancelActiveChild();
        },
      });
    });
    (/** @type {any} */ (promise)).requestId = outerId;
    (/** @type {any} */ (promise)).cancel = () => this.cancel(outerId);

    (async () => {
      try {
        return await executor({
          outerId,
          uiEpoch,
          transportEpoch,
          scanEpoch,
          sourceFile,
          isCurrent,
          currentAbortError,
          setActiveChild,
          clearActiveChild,
        });
      } finally {
        activeChild = null;
        this.pending.delete(outerId);
      }
    })().then(finishResolve, finishReject);

    return promise;
  }

  /** @param {{gaps?: Array<{start:bigint, end:bigint}>, regionIds?: Array<string|number>, architecture?:string, endian?:string, analysisPriority?:string}} [options] */
  classifyExecutableCoverage({ gaps, regionIds, architecture, endian, analysisPriority } = {}) {
    if (this._engineWorker('readAt') !== 'legacy' || !isAarch64Architecture(architecture)) {
      const promise = /** @type {any} */ (Promise.resolve(null));
      promise.requestId = null;
      promise.cancel = () => {};
      return promise;
    }
    const params = { gaps, regionIds, endian };
    if (analysisPriority === 'background') params.analysisPriority = 'background';
    return this._callTo('legacy', 'classifyExecutableCoverage', params);
  }

  scanProgram(regionId, onProgress, limits = {}) {
    const request = this._scanProgram(regionId, onProgress, limits);
    return limits?.autoWasm
      ? restoreAutoWasmError(request, request, 'program_scan', 'プログラム索引作成用 WASM モジュールを実行できませんでした。索引は利用できませんが、コードや関数は直接閲覧できます。ページを再読み込みすると改善する場合があります。')
      : request;
  }

  _scanProgram(regionId, onProgress, limits) {
    if (this.disposed) return rejectedDisposedRequest();
    const effectiveArch = this._resolveScanEffectiveArch(limits);
    const payload = { regionId, ...limits };
    const background = limits.analysisPriority === 'background';
    if (background) payload.priority = 'background';
    const priority = background ? -1 : 1;
    if (this.formatId === 'macho' && effectiveArch) {
      if (!isLegacyMachArchitecture(effectiveArch)) {
        return this._callTo('platform', 'scanProgram', payload, null, onProgress);
      }
    } else if (this._engineWorker('scanProgram') !== 'legacy') {
      return this._callTo('platform', 'scanProgram', payload, null, onProgress);
    }

    if (!this._canUseParallelScan(effectiveArch)) {
      return this._callTo('legacy', 'scanProgram', payload, null, onProgress);
    }

    return this._orchestrateParallelScan(onProgress, async ({
      outerId,
      uiEpoch,
      transportEpoch,
      scanEpoch,
      sourceFile,
      isCurrent,
      currentAbortError,
      setActiveChild,
      clearActiveChild,
    }) => {
      const runLegacyFallback = async () => {
        if (!isCurrent()) throw currentAbortError();
        const fallbackReq = this._callTo('legacy', 'scanProgram', payload, null, onProgress, { trackLastRequest: false });
        setActiveChild(fallbackReq);
        try {
          return await fallbackReq;
        } finally {
          clearActiveChild(fallbackReq);
        }
      };

      let meta = null;
      const metaReq = this._callTo('legacy', 'getScanMeta', { regionId }, null, null, { trackLastRequest: false });
      setActiveChild(metaReq);
      try {
        meta = await metaReq;
      } catch (error) {
        clearActiveChild(metaReq);
        if (!isCurrent()) throw currentAbortError();
        if (isFatalScanError(error)) throw error;
        return await runLegacyFallback();
      }
      clearActiveChild(metaReq);
      if (!isCurrent()) throw currentAbortError();

      const region = meta?.region;
      const regionSize = region ? Number(region.size) : 0;
      const thresholdBytes = Math.max(0, Number(this._parallelScanThresholdBytes ?? DEFAULT_PARALLEL_SCAN_THRESHOLD_BYTES));
      // REG-MACHO-OBJECT-BRANCH26: parallel scan tasks receive raw words
      // but no Mach-O relocation metadata. Use the relocation-aware streaming
      // worker for a section with a relocated branch, before scheduling tasks.
      if (!region || meta.hasDataInCode || meta.hasObjectBranchRelocations || !Number.isSafeInteger(regionSize) || regionSize < 4) {
        return await runLegacyFallback();
      }

      const isMobile = isMobileDevice();
      const maxWorkers = computeMaxScanWorkers();
      let chunks = planProgramChunks({
        region,
        functionStarts: meta.functionStarts,
        maxWorkers,
        isMobile,
        parallelThresholdBytes: thresholdBytes,
      });
      if (chunks.length < 2) {
        // REG-INTERACTIVE-GRAPH (scan-parallel-equivalence.test.mjs):
        // even a 12-byte foreground scan cannot acquire the single WASM
        // session held by a paused legacy scan. Use one independent worker
        // without inventing a split or discarding the background cursor.
        const busy = !background && this._indexPaused
          && [...this.pending.values()].some(request => request.indexing);
        if (!busy) return await runLegacyFallback();
        chunks = [{ chunkIndex:0, chunkStart:0, chunkEnd:regionSize - regionSize % 4,
          wordBase:0, functionStarts:meta.functionStarts }];
      }

      const pool = this._ensureScanPool();
      const totalBytes = regionSize;
      const stage1DoneByChunk = new Float64Array(chunks.length);
      const stage2DoneByChunk = new Float64Array(chunks.length);
      const stage2HitsByChunk = new Float64Array(chunks.length);
      let lastProgressAt = 0;

      const emitProgress = (force = false) => {
        if (!isCurrent()) return;
        const handler = typeof onProgress === 'function' ? onProgress : this.onScanProgress;
        if (typeof handler !== 'function') return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (!force && now - lastProgressAt < SCAN_PROGRESS_THROTTLE_MS) return;
        lastProgressAt = now;
        let stage1Done = 0;
        let stage2Done = 0;
        let hits = 0;
        for (let i = 0; i < chunks.length; i++) {
          stage1Done += stage1DoneByChunk[i];
          stage2Done += stage2DoneByChunk[i];
          hits += stage2HitsByChunk[i];
        }
        const done = Math.min(totalBytes, Math.floor(stage1Done * 0.2 + stage2Done * 0.8));
        try {
          handler({ t: 'scanProgress', requestId: outerId, epoch: transportEpoch, done, all: totalBytes, hits });
        } catch { recordFallback('backend:catch_L1440'); /* progress observers cannot own the producer */ }
      };

      // Stage 1: parallel local backward loop kills + cross-chunk forward targets
      const stage1Jobs = [];
      const cancelStage1 = () => cancelJobList(stage1Jobs);
      setActiveChild(cancelStage1);
      for (const chunk of chunks) {
        const job = pool.runTask({
          t: 'scanStage1', priority,
          payload: {
            background,
            ...(limits.autoWasm ? { autoWasm:true } : {}),
            file: sourceFile,
            region,
            chunkIndex: chunk.chunkIndex,
            chunkStart: chunk.chunkStart,
            chunkEnd: chunk.chunkEnd,
            functionStarts: chunk.functionStarts,
          },
          epoch: scanEpoch,
          requestId: outerId,
          onProgress: (msg) => {
            if (!isCurrent()) return;
            stage1DoneByChunk[chunk.chunkIndex] = Math.min(chunk.chunkEnd - chunk.chunkStart, Number(msg?.done || 0));
            emitProgress(false);
          },
        });
        job.catch(() => {});
        stage1Jobs.push(job);
      }

      let stage1Results;
      try {
        stage1Results = await Promise.all(stage1Jobs);
      } catch (error) {
        cancelStage1();
        clearActiveChild(cancelStage1);
        stage1Jobs.length = 0;
        if (!isCurrent()) throw currentAbortError();
        if (isPoolNonFallbackError(error)) throw error;
        return await runLegacyFallback();
      }
      clearActiveChild(cancelStage1);
      if (!isCurrent()) throw currentAbortError();
      for (let i = 0; i < chunks.length; i++) {
        stage1DoneByChunk[i] = chunks[i].chunkEnd - chunks[i].chunkStart;
      }
      emitProgress(false);

      const incomingByChunk = routeCrossChunkForwardTargets(chunks, stage1Results);

      // Stage 2: strictly ascending chunkIndex waves with adaptive concurrency & fail-fast
      const words = Math.floor(regionSize / 4);
      const globalCallCap = capOf(limits?.callLimit, MAX_PROGRAM_EDGES);
      const globalRefCap = capOf(limits?.refLimit, MAX_PROGRAM_REFS);
      const globalKindCap = capOf(limits?.kindLimit, MAX_PROGRAM_KIND_WORDS);

      let kinds = new Uint8Array(Math.min(words, globalKindCap));
      const liveByteCeiling = isMobile ? PROGRAM_INDEX_BUDGET_BYTES : Math.floor(PROGRAM_INDEX_BUDGET_BYTES * 1.5);
      const stage2Results = new Array(chunks.length).fill(null);
      let callsSoFar = 0;
      let refsSoFar = 0;
      let accumulatedChunkBytes = 0;
      let needLegacyFallback = false;

      const releaseParallelBuffers = () => {
        kinds = null;
        for (let i = 0; i < stage2Results.length; i++) {
          const res = stage2Results[i];
          if (res) {
            res.callFrom = null;
            res.callTo = null;
            res.refFrom = null;
            res.refTo = null;
            res.refKind = null;
            res.kinds = null;
            stage2Results[i] = null;
          }
        }
        for (let i = 0; i < stage1Results.length; i++) {
          const s1 = stage1Results[i];
          if (s1) {
            s1.crossChunkForwardTargets = null;
            s1.loopKillAddrs = null;
            s1.loopKillMasks = null;
            stage1Results[i] = null;
          }
        }
        if (Array.isArray(incomingByChunk)) incomingByChunk.fill(null);
      };

      let nextChunkIdx = 0;
      while (nextChunkIdx < chunks.length) {
        if (!isCurrent()) {
          releaseParallelBuffers();
          throw currentAbortError();
        }
        const remainingBudget = Math.max(0, liveByteCeiling - (kinds ? kinds.byteLength : 0) - accumulatedChunkBytes);
        const hiddenCap = (typeof document !== 'undefined' && document.hidden) ? 1 : maxWorkers;
        const waveMax = Math.min(hiddenCap, chunks.length - nextChunkIdx);
        const waveInfo = computeWaveConcurrency({
          remainingBudget,
          maxWaveWorkers: waveMax,
          isMobile,
          hidden: typeof document !== 'undefined' && !!document.hidden,
        });
        const activeWaveWorkers = Math.max(1, Math.min(waveMax, waveInfo));
        const chunkBudgetBytes = Math.floor(remainingBudget / activeWaveWorkers);

        const waveCallLimit = Math.max(0, globalCallCap - callsSoFar);
        const waveRefLimit = Math.max(0, globalRefCap - refsSoFar);
        const waveChunks = chunks.slice(nextChunkIdx, nextChunkIdx + activeWaveWorkers);
        nextChunkIdx += waveChunks.length;

        const waveJobs = [];
        const cancelWave = () => cancelJobList(waveJobs);
        setActiveChild(cancelWave);
        let waveFailed = false;
        let waveError = null;

        const wavePromises = waveChunks.map((chunk) => {
          const s1 = stage1Results[chunk.chunkIndex];
          const job = pool.runTask({
            t: 'scanProgramChunk', priority,
            payload: {
              background,
              ...(limits.autoWasm ? { autoWasm:true } : {}),
              file: sourceFile,
              region,
              chunkIndex: chunk.chunkIndex,
              chunkStart: chunk.chunkStart,
              chunkEnd: chunk.chunkEnd,
              functionStarts: chunk.functionStarts,
              stringRanges: meta.stringRanges,
              incomingForwardTargets: incomingByChunk[chunk.chunkIndex],
              loopKillAddrs: s1?.loopKillAddrs,
              loopKillMasks: s1?.loopKillMasks,
              callLimit: waveCallLimit,
              refLimit: waveRefLimit,
              globalKindCap,
              chunkBudgetBytes,
            },
            epoch: scanEpoch,
            requestId: outerId,
            onProgress: (msg) => {
              if (!isCurrent()) return;
              stage2DoneByChunk[chunk.chunkIndex] = Math.min(chunk.chunkEnd - chunk.chunkStart, Number(msg?.done || 0));
              stage2HitsByChunk[chunk.chunkIndex] = Number(msg?.hits || 0);
              emitProgress(false);
            },
          });
          job.catch(() => {});
          waveJobs.push(job);
          if (s1) {
            s1.crossChunkForwardTargets = null;
            s1.loopKillAddrs = null;
            s1.loopKillMasks = null;
            stage1Results[chunk.chunkIndex] = null;
          }
          return job.then((res) => {
            if (waveFailed || needLegacyFallback || !isCurrent()) return;
            if (res?.kinds && kinds) {
              const wordBase = chunk.wordBase ?? Math.floor(chunk.chunkStart / 4);
              const copyLen = Math.min(res.kinds.length, Math.max(0, kinds.length - wordBase));
              if (copyLen > 0) {
                kinds.set(copyLen === res.kinds.length ? res.kinds : res.kinds.subarray(0, copyLen), wordBase);
              }
              res.kinds = null;
            }
            stage2Results[chunk.chunkIndex] = res;
            const cCount = Number(res?.callCount ?? res?.callFrom?.length ?? 0);
            const rCount = Number(res?.refCount ?? res?.refFrom?.length ?? 0);
            callsSoFar += cCount;
            refsSoFar += rCount;
            accumulatedChunkBytes += (res?.callFrom?.byteLength || 0)
              + (res?.callTo?.byteLength || 0)
              + (res?.refFrom?.byteLength || 0)
              + (res?.refTo?.byteLength || 0)
              + (res?.refKind?.byteLength || 0);
            stage2DoneByChunk[chunk.chunkIndex] = chunk.chunkEnd - chunk.chunkStart;
            stage2HitsByChunk[chunk.chunkIndex] = cCount + rCount;
            emitProgress(false);

            const clampedBytes = Math.min(callsSoFar, globalCallCap) * 16
              + Math.min(refsSoFar, globalRefCap) * 17
              + (kinds ? kinds.byteLength : 0);
            if (res?.budgetCapped === true || clampedBytes > PROGRAM_INDEX_BUDGET_BYTES) {
              needLegacyFallback = true;
              cancelWave();
            }
          }, (error) => {
            if (needLegacyFallback) return;
            if (!waveFailed) {
              waveFailed = true;
              waveError = error;
              cancelWave();
            }
          });
        });

        await Promise.all(wavePromises);
        clearActiveChild(cancelWave);

        if (!isCurrent()) {
          releaseParallelBuffers();
          throw currentAbortError();
        }
        if (needLegacyFallback) {
          releaseParallelBuffers();
          return await runLegacyFallback();
        }
        if (waveFailed) {
          releaseParallelBuffers();
          if (isPoolNonFallbackError(waveError)) throw waveError;
          return await runLegacyFallback();
        }
      }

      if (!isCurrent()) {
        releaseParallelBuffers();
        throw currentAbortError();
      }
      emitProgress(true);
      return mergeChunkProgramScans({
        region,
        chunks,
        chunkResults: stage2Results,
        kinds,
        callLimit: globalCallCap,
        refLimit: globalRefCap,
        kindLimit: globalKindCap,
        memoryBudgetBytes: PROGRAM_INDEX_BUDGET_BYTES,
      });
    });
  }

  fieldAccess(params, onProgress) {
    const request = this.call('fieldAccess', params, null, onProgress);
    return params?.autoWasm ? restoreAutoWasmError(request, request, 'fieldAccess', 'フィールド参照解析用 WASM モジュールを実行できませんでした。ページを再読み込みして再試行してください。') : request;
  }

  valueShapes(regionId, onProgress, autoWasm = false) {
    if (this.disposed) return rejectedDisposedRequest();
    const effectiveArch = this._resolveScanEffectiveArch(null);
    if (this.formatId === 'macho' && effectiveArch && !isLegacyMachArchitecture(effectiveArch)) {
      return this._callTo('platform', 'valueShapes', autoWasm ? { regionId,autoWasm } : { regionId }, null, onProgress);
    }
    if (this._engineWorker('valueShapes') !== 'legacy') {
      return this._callTo('platform', 'valueShapes', autoWasm ? { regionId,autoWasm } : { regionId }, null, onProgress);
    }

    // The automatic path uses one continuous native state, even below
    // the worker-pool threshold. It never retries a failed chunk in JS.
    if (autoWasm) {
      const request = this._callTo('legacy', 'valueShapes', { regionId, autoWasm }, null, onProgress);
      return restoreAutoWasmError(request, request, 'valueShapes', '値変化解析用 WASM モジュールを実行できませんでした。ページを再読み込みして再試行してください。');
    }
    if (!this._canUseParallelScan(effectiveArch)) {
      return this._callTo('legacy', 'valueShapes', { regionId }, null, onProgress);
    }

    return this._orchestrateParallelScan(onProgress, async ({
      outerId,
      uiEpoch,
      transportEpoch,
      scanEpoch,
      sourceFile,
      isCurrent,
      currentAbortError,
      setActiveChild,
      clearActiveChild,
    }) => {
      const runLegacyFallback = async () => {
        if (!isCurrent()) throw currentAbortError();
        const fallbackReq = this._callTo('legacy', 'valueShapes', { regionId }, null, onProgress, { trackLastRequest: false });
        setActiveChild(fallbackReq);
        try {
          return await fallbackReq;
        } finally {
          clearActiveChild(fallbackReq);
        }
      };

      let meta = null;
      const metaReq = this._callTo('legacy', 'getScanMeta', { regionId }, null, null, { trackLastRequest: false });
      setActiveChild(metaReq);
      try {
        meta = await metaReq;
      } catch (error) {
        clearActiveChild(metaReq);
        if (!isCurrent()) throw currentAbortError();
        if (isFatalScanError(error)) throw error;
        return await runLegacyFallback();
      }
      clearActiveChild(metaReq);
      if (!isCurrent()) throw currentAbortError();

      const region = meta?.region;
      const regionSize = region ? Number(region.size) : 0;
      const thresholdBytes = Math.max(0, Number(this._parallelScanThresholdBytes ?? DEFAULT_PARALLEL_SCAN_THRESHOLD_BYTES));
      if (!region || !Number.isFinite(regionSize) || regionSize < thresholdBytes) {
        return await runLegacyFallback();
      }

      const isMobile = isMobileDevice();
      const maxWorkers = computeMaxScanWorkers();
      if (maxWorkers < 2) {
        return await runLegacyFallback();
      }

      const chunks = await planShapeChunks({
        file: sourceFile,
        region,
        maxWorkers,
        isMobile,
        parallelThresholdBytes: thresholdBytes,
      });
      if (!isCurrent()) throw currentAbortError();
      if (!Array.isArray(chunks) || chunks.length < 2) {
        return await runLegacyFallback();
      }

      const pool = this._ensureScanPool();
      const totalBytes = regionSize;
      const doneByChunk = new Float64Array(chunks.length);
      const hitsByChunk = new Float64Array(chunks.length);
      let lastProgressAt = 0;

      const emitProgress = (force = false) => {
        if (!isCurrent()) return;
        const handler = typeof onProgress === 'function' ? onProgress : this.onScanProgress;
        if (typeof handler !== 'function') return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (!force && now - lastProgressAt < SCAN_PROGRESS_THROTTLE_MS) return;
        lastProgressAt = now;
        let done = 0;
        let hits = 0;
        for (let i = 0; i < chunks.length; i++) {
          done += doneByChunk[i];
          hits += hitsByChunk[i];
        }
        try {
          handler({ t: 'scanProgress', requestId: outerId, epoch: transportEpoch, done: Math.min(totalBytes, Math.floor(done)), all: totalBytes, hits });
        } catch { recordFallback('backend:catch_L1771'); /* progress observers cannot own the producer */ }
      };

      const shapeResults = new Array(chunks.length).fill(null);
      let eventsSoFar = 0;
      const releaseShapeBuffers = () => {
        for (let i = 0; i < shapeResults.length; i++) shapeResults[i] = null;
      };

      let nextChunkIdx = 0;
      while (nextChunkIdx < chunks.length && eventsSoFar < MAX_SHAPE_EVENTS) {
        if (!isCurrent()) {
          releaseShapeBuffers();
          throw currentAbortError();
        }
        const hiddenCap = (typeof document !== 'undefined' && document.hidden) ? 1 : maxWorkers;
        const waveSize = Math.max(1, Math.min(hiddenCap, chunks.length - nextChunkIdx));
        const waveChunks = chunks.slice(nextChunkIdx, nextChunkIdx + waveSize);
        nextChunkIdx += waveChunks.length;

        const shapeLimit = Math.max(0, MAX_SHAPE_EVENTS - eventsSoFar);
        const waveJobs = [];
        const cancelWave = () => cancelJobList(waveJobs);
        setActiveChild(cancelWave);
        let waveFailed = false;
        let waveError = null;

        const wavePromises = waveChunks.map((chunk) => {
          const job = pool.runTask({
            t: 'scanShapesChunk',
            payload: {
              file: sourceFile,
              region,
              chunkIndex: chunk.chunkIndex,
              chunkStart: chunk.chunkStart,
              chunkEnd: chunk.chunkEnd,
              shapeLimit,
            },
            epoch: scanEpoch,
            requestId: outerId,
            onProgress: (msg) => {
              if (!isCurrent()) return;
              doneByChunk[chunk.chunkIndex] = Math.min(chunk.chunkEnd - chunk.chunkStart, Number(msg?.done || 0));
              hitsByChunk[chunk.chunkIndex] = Number(msg?.hits || 0);
              emitProgress(false);
            },
          });
          job.catch(() => {});
          waveJobs.push(job);
          return job.then((res) => {
            if (waveFailed || !isCurrent()) return;
            shapeResults[chunk.chunkIndex] = res;
            const count = Number(res?.count ?? res?.addr?.length ?? 0);
            eventsSoFar += count;
            doneByChunk[chunk.chunkIndex] = chunk.chunkEnd - chunk.chunkStart;
            hitsByChunk[chunk.chunkIndex] = count;
            emitProgress(false);
          }, (error) => {
            if (!waveFailed) {
              waveFailed = true;
              waveError = error;
              cancelWave();
            }
          });
        });

        await Promise.all(wavePromises);
        clearActiveChild(cancelWave);

        if (!isCurrent()) {
          releaseShapeBuffers();
          throw currentAbortError();
        }
        if (waveFailed) {
          releaseShapeBuffers();
          if (isPoolNonFallbackError(waveError)) throw waveError;
          return await runLegacyFallback();
        }
      }

      if (!isCurrent()) {
        releaseShapeBuffers();
        throw currentAbortError();
      }
      emitProgress(true);
      return mergeChunkShapeScans({
        region,
        chunkResults: shapeResults.filter(Boolean),
        maxEvents: MAX_SHAPE_EVENTS,
      });
    });
  }
  fieldAccessMany(regionId, offsets, autoWasm = false, includeRegion = false) {
    const request = this.call('fieldAccess', autoWasm ? { regionId, offsets, autoWasm, fieldPacket:1 } : { regionId, offsets });
    const mapped = request.then((res) => {
      const out = new Map();
      if (autoWasm && res?.fieldPacket != null) {
        if (res.fieldPacket !== 1) throw new Error("AUTO_WASM_REQUIRED: fieldAccess packet version");
        return fieldAccessPacket(res, includeRegion ? regionId : undefined);
      }
      for (const key of Object.keys(res?.groups || {})) out.set(key, res.groups[key]);
      return out;
    });
    if (autoWasm) return restoreAutoWasmError(mapped, request, 'fieldAccess', 'フィールド参照解析用 WASM モジュールを実行できませんでした。ページを再読み込みして再試行してください。');
    return carryCancellation(mapped, request);
  }
  strings(params, onProgress) {
    const request = this.call('strings', params, null, onProgress);
    return params?.autoWasm ? restoreAutoWasmError(request, request, 'strings', '文字列抽出用 WASM モジュールを実行できませんでした。ページを再読み込みして再試行してください。') : request;
  }
  xrefs(params, onProgress) { return this.call('xrefs', params, null, onProgress); }
  readAt(addr, len, text, options = {}) {
    // REG-T3-DIRECT-REGION / REG-T3-REGION-EPOCH (tests/macho-large-image-metadata.test.mjs):
    // direct 256-byte reads and 64 KiB pages at VA 0 must both reject
    // byte 91 when a registration remaps 0x18000 to 0x4000 (byte 92).
    // A peer may still be applying the change after the other fails.
    // REG-T3-REMAP-OWNER (tests/macho-large-image-metadata.test.mjs):
    // reject both direct and cached byte 91 on the unconfirmed route.
    // A new file owns a new transport epoch. A rollback restores the old one.
    const route = this._engineWorker('readAt');
    const transportEpoch = this.transportEpoch;
    // REG-T3-REMAP-ROLLBACK (tests/macho-large-image-metadata.test.mjs):
    // E1 must still reject stale legacy byte 91 after a failed E2 open.
    // A confirmed E1 must likewise never reuse E2's cached byte 92.
    const owner = this._opening ?? transportEpoch;
    const map = this._resolveRegionState();
    if (map && (map.pending || map.confirmed.get(route) !== map.generation)) {
      return carryCancellation(Promise.reject(new StaleRequestError()), null);
    }
    const regionGen = map?.generation;
    const gen = this.gen;
    const isStale = () => gen !== this.gen || transportEpoch !== this.transportEpoch
      || owner !== (this._opening ?? this.transportEpoch) || map !== this._resolveRegionState()
      || regionGen !== map?.generation || route !== this._engineWorker('readAt');
    const priority = options?.priority === 'background' ? 'background' : 'current';
    if (options?.readAhead === true && !text && len === 65536 && addr != null) {
      let at = null;
      try { at = BigInt(addr); } catch { at = null; }
      if (at != null && at >= 0n) {
        if (!this._readAtAhead || this._readAtAhead.gen !== gen
            || this._readAtAhead.owner !== owner || this._readAtAhead.route !== route) {
          this._readAtAhead = { gen, owner, route, entries: new Map(), inflight: new Map(), bytes: 0 };
        }
        const cache = this._readAtAhead;
        const pageKey = at.toString();
        // REG-IPAD-BUDGET: request just one page on constrained devices.
        const blockSize = this.memoryProfile ? len : 262144;
        const blockBase = this.memoryProfile ? at : (at / BigInt(blockSize)) * BigInt(blockSize);
        const blockKey = blockBase.toString();
        const offset = Number(at - blockBase);
        const remember = (key, result) => {
          if (this._readAtAhead === cache && !this.uiSuspended) {
            rememberReadAhead(cache, key, result, this.memoryProfile?.readAheadPages ?? 64, len);
          }
        };
        const exactHit = offset > 0 && cache.entries.has(pageKey);
        const key = exactHit ? pageKey : blockKey;
        const cached = cache.entries.get(key);
        // A transferred block can no longer supply even a prefix.
        const live = cached?.result.bytes.length > 0;
        if (live && (exactHit || offset < cached.result.bytes.length)) {
          cache.entries.delete(key);
          cache.entries.set(key, cached);
          const p = /** @type {any} */ (Promise.resolve().then(() => {
            if (isStale()) throw new StaleRequestError();
            return exactHit ? copyExactPage(cached.result) : projectReadAheadPage(cached.result, offset, len);
          }));
          p.cancel = () => {};
          return p;
        }
        const acquire = (addr, size) => {
          const key = addr.toString();
          let entry = cache.inflight.get(key);
          if (!entry) {
            const req = this.call('readAt', { addr, len: size, text: false, priority });
            entry = { key, req, refCount: 0, settled: false };
            cache.inflight.set(key, entry);
            const clearInflight = () => {
              entry.settled = true;
              if (cache.inflight.get(key) === entry) cache.inflight.delete(key);
            };
            req.then(clearInflight, clearInflight);
          }
          entry.refCount++;
          return entry;
        };
        // Exact retries are strictly inside the block, never at its base.
        const joiningExact = offset > 0 && (live || cache.inflight.has(pageKey));
        let shared = joiningExact ? acquire(at, len) : acquire(blockBase, blockSize);
        let done = false;
        let rejectCaller = null;
        const release = () => {
          if (done) return false;
          done = true;
          shared.refCount--;
          return true;
        };
        const callerPromise = new Promise((resolve, reject) => {
          rejectCaller = reject;
          const exactPage = res => {
            if (done) return;
            if (isStale()) throw new StaleRequestError();
            if (!res?.found || !res.bytes?.length) return res;
            remember(pageKey, res);
            return copyExactPage(res);
          };
          shared.req.then((res) => {
            if (joiningExact) return exactPage(res);
            if (done) return;
            if (isStale()) throw new StaleRequestError();
            remember(blockKey, res);
            if (res?.found && res.bytes && (offset === 0 || offset < res.bytes.length)) return projectReadAheadPage(res, offset, len);
            if (offset === 0) return res || { found: false };
            // REG-READAHEAD-SHORT-BLOCK: 0x101bc0000 stops before
            // 0x101bf0000. Share and retain the latter page independently.
            const exact = acquire(at, len);
            shared.refCount--;
            shared = exact;
            return shared.req.then(exactPage);
          }).then(
            value => {
              if (!release()) return;
              if (isStale()) reject(new StaleRequestError());
              else resolve(value);
            },
            error => { if (release()) reject(error); },
          );
        });
        callerPromise.cancel = () => {
          if (!release()) return;
          rejectCaller?.(cancelledRequestError('Read request cancelled.'));
          // A retry in the same turn must never join an abandoned producer.
          if (shared.settled || shared.refCount > 0) return;
          if (cache.inflight.get(shared.key) === shared) cache.inflight.delete(shared.key);
          try { shared.req.cancel?.(); }
          catch (error) { console.warn('[backend] read cancel failed:', error?.message || String(error)); }
        };
        return callerPromise;
      }
    }
    // REG-T3-DIRECT-REGION: even a delayed text reply from 0x18000
    // must reject after the remap. Keep the worker's request ID and cancel.
    const request = this.call('readAt', { addr, len, text, priority });
    return carryCancellation(request.then(result => {
      if (isStale()) throw new StaleRequestError();
      return result;
    }), request);
  }
  dataReferencesTo(target, sliceIndex, limit, signal) {
    if (this.formatId !== 'macho' || !this.platformInfo?.normalizedDyldTruth ||
        !this.legacyInfo?.slices?.[sliceIndex]?.info?.isArm64) return null;
    return awaitCancellableProducer(this._callTo('platform', 'dataReferencesTo', { target, sliceIndex, limit }), signal);
  }

  /**
   * Offers a separate debug file (.debug, dSYM, .dwo, .dwp) for the open image.
   * Answers `{ matched, identity | reason }`; analyze again after a match.
   */
  attachDebugFile(file, sliceIndex = null) {
    const transport = this.transportEpoch, opened = this.file;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(16)).join('-');
    const request = this._callTo('platform', 'attachDebugFile', { file, sliceIndex, debugFileId:id });
    return carryCancellation(request.then((answer) => {
      if (answer?.matched && transport === this.transportEpoch && opened === this.file) {
        this._debugFiles = { transport, file:opened, ids:[...this._attachedDebugFiles(), id] };
      }
      return answer;
    }), request);
  }

  // REG-OBJC-IMPORT-PASS (tests/macho-large-image-metadata.test.mjs):
  // reuse is scoped to active model builds for the same image and slice.
  beginPointerImportPass(sliceIndex, signal) {
    return this._beginPointerPass(sliceIndex, signal, 'importPass');
  }

  beginSwiftPointerPass(sliceIndex, signal) {
    return this._beginPointerPass(sliceIndex, signal, 'swiftPass');
  }

  _beginPointerPass(sliceIndex, signal, key) {
    const gen = this.gen, epoch = this.transportEpoch;
    let id = null, closed = false;
    const request = async (operation, payload) => {
      if (signal?.aborted || closed) throw cancelledRequestError('Pointer scan cancelled.');
      if (gen !== this.gen || epoch !== this.transportEpoch) throw new StaleRequestError();
      id ??= this.seq++;
      const pending = this._callTo('platform', operation, { ...payload, sliceIndex, [key]:id });
      const result = await awaitCancellableProducer(pending, signal);
      if (closed || gen !== this.gen || epoch !== this.transportEpoch) throw new StaleRequestError();
      return result;
    };
    const lookup = (raw, address) => request('resolvePointer', { raw, address, importName:true });
    const release = () => {
      if (closed) return;
      closed = true;
      if (id == null || this.disposed || epoch !== this.transportEpoch || this._opening) return;
      this._callTo('platform', 'releaseImportPass', { importPass:id }, null, null, { trackLastRequest:false })
        .catch(error => { if (!error?.stale) console.warn('[backend] pointer pass release failed:', error?.message); });
    };
    if (key === 'importPass') return { lookup, release };
    // REG-SWIFT-POINTER-PASS: a stale transport must cancel the model.
    // Otherwise the window fallback treats a file switch as a missing word.
    const swiftRequest = async (operation, payload) => {
      try { return await request(operation, payload); }
      catch (error) {
        if (error?.stale) throw Object.assign(cancelledRequestError(error.message), { stale:true });
        throw error;
      }
    };
    return {
      resolveMany:({ addresses, raws }) => swiftRequest('resolvePointers', { addresses, raws }),
      resolveOne:(raw, context) => swiftRequest('resolvePointer', { raw, address:context?.address ?? null }),
      importOne:(raw, context) => swiftRequest('resolvePointer', { raw, address:context?.address ?? null, importName:true }),
      release,
    };
  }

  /** Name of the imported symbol a pointer is bound to, or null. */
  resolvePointerImport(raw, context = {}) {
    return this._callTo('platform', 'resolvePointer', { raw, address: context?.address ?? null, sliceIndex: context?.sliceIndex ?? null, importName: true });
  }

  resolvePointer(raw, context = {}) {
    return this._callTo('platform', 'resolvePointer', { raw, address: context?.address ?? null, sliceIndex: context?.sliceIndex ?? null });
  }
  /** Resolve a block of pointer words in one message. Null when the worker cannot. */
  resolvePointers({ addresses, raws }, sliceIndex = null) {
    return this._callTo('platform', 'resolvePointers', { addresses, raws, sliceIndex });
  }
  binaryMetadata(kind = 'summary', start = 0, limit = 500) {
    if (this.formatId !== 'macho') return this._callTo('platform', 'metadata', { kind, start, limit });
    const slice = this.legacyInfo?.slices?.[0] || null;
    const capability = slice?.capability || this.platformInfo?.capability || null;
    if (kind === 'summary') {
      return Promise.resolve({
        summary: { format: 'macho', arch: capability?.architecture || 'unknown', bits: capability?.bits || 0, endian: capability?.endianness || 'unknown', sections: slice?.regions?.length || 0 },
        metadata: { compatibility: 'legacy-macho', duplicateUniversalParseAvoided: true }, capability,
      });
    }
    return Promise.resolve({ kind, start, total: 0, items: [], next: null, compatibility: 'legacy-macho', unsupported: true });
  }

  async ensureContentHash(onProgress, signal = null) {
    if (this.contentHash) return this.contentHash;
    const file = this.file;
    const gen = this.gen;
    const transportEpoch = this.transportEpoch;
    // REG-DEVICE-RAW: the platform worker rejected this file. Use the same
    // cancellable file digest as ensureBinaryId so a saved CPU is bound to
    // the actual bytes, even when another upload has the same name and size.
    const hash = this.formatId === 'unknown' && this.legacyInfo?.format === 'Raw binary'
      ? (await sha256BlobHex(file, { signal, onProgress })).hex
      : (await awaitCancellableProducer(this._callTo('platform', 'hash', {}, null, onProgress), signal)).hash;
    if (this.file !== file || this.gen !== gen || this.transportEpoch !== transportEpoch) {
      throw new StaleRequestError();
    }
    this.contentHash = hash;
    return this.contentHash;
  }

  _hasCommittedWorker(name) {
    // REG-DECODE-PORT (tests/audit-9993-backend.test.mjs): after A's
    // worker detaches, a borrowed port serving 0xcc must reopen A before
    // any mapped read. A null entry records loss without retaining the port.
    const owner = this._committedWorkers?.get(name);
    if (owner === undefined) return true;
    return owner !== null && owner === (name === 'platform' ? this._platformWorker : this._legacyWorker);
  }

  async disassembleAt(addr, options = {}) {
    // REG-DECODE-SESSION (tests/audit-9993-backend.test.mjs): while
    // probing A, B can stage 0xcc and roll back to A's numeric epoch.
    // Fence admission, IO and publication across every open attempt.
    const uiEpoch = this.gen, session = this._fileSession, transport = this.transportEpoch;
    const file = this.file, port = this._platformWorker;
    const assertSession = () => {
      if (this._opening || this._fileSession !== session || this.file !== file || this.gen !== uiEpoch
          || this.transportEpoch !== transport || !this._hasCommittedWorker('platform')
          || (port && port !== this._platformWorker)) throw new StaleRequestError();
    };
    const architecture = options.architecture || this.platformInfo?.capability?.architecture || 'arm64';
    if (this.disposed) throw disposedBackendError();
    assertSession();
    if (options.signal?.aborted) throw cancelledRequestError('disassembly cancelled');
    const support = await awaitCancellableProducer(this.probeArchitectures(), options.signal);
    if (this.disposed) throw disposedBackendError();
    assertSession();
    // REG-DECODE-DIAGNOSTIC (tests/audit-9993-backend.test.mjs):
    // a missing capstone.wasm is retryable. Preserve the supported/found
    // contract for an unavailable CPU or unmapped address (#4075).
    if (!support?.support || support.ok === false) throw new Error(support?.error || 'Disassembler initialization failed');
    const unsupported = error => ({ supported:false, architecture, instructions:[], error });
    if (!support.support[architecture]) return unsupported('Unsupported architecture: ' + architecture);
    if (this.formatId === 'macho') return { ...unsupported('Mach-O requires the legacy viewer'), compatibility:'legacy-viewer' };
    const requestedLength = Number(Math.min(1024 * 1024, options.length || 4096));
    // REG-DEVICE-RAW (workbench-columns.browser): a raw file has no
    // platform mapping. Only the chosen viewer decoder can read file offsets.
    let read;
    if (this.formatId === 'unknown' && this.legacyInfo?.format === 'Raw binary') {
      const raw = this.legacyInfo.raw;
      if (!options.architecture || raw?.capability?.architecture !== options.architecture ||
          !raw.capability.viewerCanDisassemble || typeof addr !== 'bigint' || addr < 0n || addr >= raw.size ||
          !Number.isSafeInteger(requestedLength) || requestedLength <= 0) {
        return unsupported('Invalid raw disassembly request for ' + architecture + ' at ' + addr);
      }
      const start = Number(addr);
      const buffer = await awaitCancellableProducer(this.file.slice(start, start + requestedLength).arrayBuffer(), options.signal ?? null);
      read = { found: true, region: raw.name, fileOffset: addr, bytes: new Uint8Array(buffer), transferredOwnedBytes: true };
    } else {
      read = await awaitCancellableProducer(this._callTo('platform', 'readAt', { addr, len: requestedLength, text: false }), options.signal ?? null);
    }
    assertSession();
    if (read?.error) throw new Error(read.error.message || String(read.error));
    if (!read?.found) return { supported:true, architecture, instructions:[], found:false, error:'No mapping at 0x' + addr.toString(16) };
    const readLength = Number(read.bytes?.length ?? 0);
    if (!readLength) throw new Error('Disassembly read returned no bytes at 0x' + addr.toString(16));
    const readComplete = readLength >= requestedLength;
    const formatMetadata = this.platformInfo?.productDescriptor?.formatMetadata || {};
    const riscvIsa = architecture === 'riscv64'
      ? (options.riscvIsa || resolveRiscvIsaProfile(formatMetadata.riscvIsa, addr, { allowAssumed:true }))
      : null;
    if (riscvIsa?.code === false) return { supported:true, architecture, found:true, instructions:[], region:read.region ?? null, fileOffset:read.fileOffset ?? null, riscvIsa, requestedLength, readLength, readComplete };
    const result = await awaitCancellableProducer(this._disassembleBytes(read.bytes, addr, architecture, uiEpoch, {
      riscvIsa, priority: options.priority, signal: options.signal,
      transferredOwnedBytes: read.transferredOwnedBytes === true,
    }), options.signal ?? null);
    assertSession();
    return { supported: true, architecture, found: true, region:read.region ?? null, fileOffset:read.fileOffset ?? null, ...(riscvIsa == null ? {} : { riscvIsa }), ...result, requestedLength, readLength, readComplete };
  }

  _disassembleBytes(bytes, address, architecture, uiEpoch = this.gen, decodeContext = {}) {
    if (this.disposed) return Promise.reject(new Error('backend disposed'));
    if (decodeContext.signal?.aborted) return Promise.reject(cancelledRequestError('disassembly cancelled'));
    if (!this._disasmWorker) {
      try {
        this._disasmWorker = new Worker(new URL('./platform/capstone-disasm-worker.js', import.meta.url));
      } catch (error) {
        this._disasmWorker = null;
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      const worker = this._disasmWorker;
      worker.onmessage = (event) => {
        const pending = this._disasmPending.get(event.data?.id);
        if (!pending) return;
        this._disasmPending.delete(event.data.id);
        pending.cleanup?.();
        if (pending.uiEpoch !== this.gen) { pending.reject(new StaleRequestError()); return; }
        if (!event.data.ok) pending.reject(Object.assign(
          new Error(event.data.error?.message || event.data.error || 'disassembly failed'), { code:event.data.code }));
        // REG-DECODE-DIAGNOSTIC (tests/audit-9993-backend.test.mjs):
        // {ok:true} without instructions is malformed and must reject.
        else if (!Array.isArray(event.data.instructions)) pending.reject(new Error('Disassembler returned invalid instructions'));
        else pending.resolve(event.data);
      };
      const fail = (event) => {
        if (this._disasmWorker !== worker) return;
        this._releaseDisassembly(workerFailureError('disassembly', event, 'disassembly worker failed'));
      };
      worker.onerror = fail;
      worker.onmessageerror = fail;
    }
    const id = this._disasmSeq++;
    // readAtAddress copied these bytes into a dedicated buffer, then transferred
    // ownership to this realm. Pass that buffer onward without copying it on
    // the UI thread. Other callers and partial/shared views retain the copy.
    const copy = decodeContext.transferredOwnedBytes === true
      && bytes instanceof Uint8Array
      && bytes.buffer instanceof ArrayBuffer
      && bytes.byteOffset === 0
      && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes);
    const priority = decodeContext.priority || 'current';
    let cleanupSignal = null;
    const promise = new Promise((resolve, reject) => {
      this._disasmPending.set(id, {
        resolve, reject, uiEpoch, priority,
        cleanup: () => cleanupSignal?.(),
      });
      try {
        const normalizedAddress = typeof address === 'bigint' ? address : BigInt(address);
        this._disasmWorker.postMessage({ id, architecture, address: normalizedAddress, bytes: copy, riscvIsa:decodeContext.riscvIsa ?? null, priority }, [copy.buffer]);
      } catch (error) {
        this._disasmPending.delete(id);
        cleanupSignal?.();
        reject(error);
      }
    });
    promise.cancel = () => {
      const pending = this._disasmPending.get(id);
      if (!pending) return;
      this._disasmPending.delete(id);
      pending.cleanup?.();
      try {
        this._disasmWorker?.postMessage({ t: 'cancel', id });
      } catch { recordFallback('backend:catch_L2069'); }
      pending.reject(cancelledRequestError('disassembly cancelled'));
    };
    const signal = decodeContext.signal;
    if (signal && this._disasmPending.has(id)) {
      const onAbort = () => promise.cancel();
      cleanupSignal = () => {
        try { signal.removeEventListener?.('abort', onAbort); } catch { recordFallback('backend:catch_L2076'); }
      };
      try {
        signal.addEventListener?.('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      } catch { recordFallback('backend:catch_L2081'); }
    }
    return promise;
  }

  async loadAnalysisCache(options = {}) {
    const hash = await this.ensureContentHash(options.onProgress, options.signal);
    return this.analysisCache.get(hash, { artifactId:options.artifactId });
  }
  async saveAnalysisCache(data, options = {}) {
    const hash = await this.ensureContentHash(options.onProgress, options.signal);
    return this.analysisCache.put(hash, data, { artifactId:options.artifactId });
  }
  memoryStats() { return this._callTo('platform', 'memoryStats', {}); }
  // REG-IPAD-READ: platform cleanup clears the RangeReader and aborts
  // its producers. Evict at the next idle boundary, before handing the last
  // reply back to its consumer. Main-thread caches are invalidated immediately.
  _platformBusy() {
    for (const request of this.pending.values()) {
      if (request.workerName === 'platform' && !request.platformPurge) return true;
    }
    return false;
  }

  _resetPlatformPurge(stats = null) {
    this._platformPurgePending = false;
    this._platformPurgeDeferred?.resolve(stats);
    this._platformPurgeDeferred = null;
  }

  _flushPlatformPurge() {
    // REG-OPEN-PURGE (tests/audit-9993-backend.test.mjs): the iPad
    // parse reply can empty the RPC queue before commit. Wait for the
    // transaction to settle so cleanup runs once on the accepted file.
    if (this._opening || this._platformBusy()) return;
    this._platformPurgePending = false;
    if (!this._platformWorker || this.disposed) return this._resetPlatformPurge();
    const deferred = this._platformPurgeDeferred;
    const request = this._callTo('platform', 'cleanupMemory', {}, null, null, { trackLastRequest: false });
    if (!deferred) {
      request.catch(() => recordFallback('backend:deferred-platform-purge'));
      return;
    }
    // A replacement purge owns the waiters if advanceEpoch cancelled this one.
    deferred.request = request;
    const current = () => this._platformPurgeDeferred?.request === request && !this._platformPurgePending;
    request.then(stats => {
      if (current()) this._resetPlatformPurge(stats);
    }, error => {
      if (!current()) return;
      this._platformPurgeDeferred = null;
      deferred.reject(error);
    });
  }

  cleanupMemory() {
    if (this.disposed) return rejectedDisposedRequest();
    this.resetCache();
    this.onMemoryPressure?.();
    this._releaseDisassembly(this.uiSuspended ? cancelledRequestError('viewer suspended')
      : new Error('disassembly worker released for memory pressure'));
    this._scanPool?.onMemoryPressure();
    // REG-OPEN-PURGE (tests/audit-9993-backend.test.mjs): even in
    // the gap between parse and commit, coalesce cleanup until settlement.
    if (this._platformWorker && (this._opening || (this.memoryProfile && this._platformBusy()))) {
      this._platformPurgePending = true;
      if (!this._platformPurgeDeferred) {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        this._platformPurgeDeferred = { promise, resolve, reject };
      }
    }
    if (!this._platformWorker || this._platformPurgeDeferred) {
      const promise = /** @type {any} */ (this._platformPurgeDeferred?.promise ?? Promise.resolve(null));
      promise.requestId = null;
      promise.cancel = () => false;
      return promise;
    }
    return this._callTo('platform', 'cleanupMemory', {}, null, null, { trackLastRequest: false });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this._resetPlatformPurge();
    const failure = new Error('Backend has been disposed.'); failure.code = 'BACKEND_DISPOSED';
    // REG-WORKER-DETACH (tests/audit-9993-backend.test.mjs): dispose
    // during a staged open must restore a reusable port before detaching.
    this._cancelTransport(this.transportEpoch, this._opening ? 'rollback' : null, this._opening);
    this.analysisEpoch++; this.transportEpoch++; this._scanEpoch++;
    this._opening?.header?.abort(failure);
    this._opening?.identity?.controller.abort(cancelledRequestError('Backend disposed.'));
    this._opening = null;
    this._binaryIdFlight?.controller.abort(cancelledRequestError('Backend disposed.'));
    this.binaryId = null; this._binaryIdPromise = null; this._binaryIdFlight = null;
    this.resetCache();
    this.file = null;
    this.platformInfo = this.legacyInfo = null;
    this.onMemoryPressure = this.onMemoryResume = null;
    this._releaseDisassembly(failure);
    this._archProbeFinish?.({ ok:false, error:failure.message, support:{ arm64:false, x86_64:false } });
    this._archProbeFinish = null; this._archProbeWorker = null; this._archProbeResult = null;
    const allPending = Array.from(this.pending.values());
    this.pending.clear();
    for (const pending of allPending) {
      try { pending.onCancel?.(); } catch (err) { console.warn('[backend] pending onCancel failed:', err?.message || String(err)); }
      // REG-T3-ACK-ORDER (tests/macho-large-image-metadata.test.mjs):
      // disposing B with legacy #1 held also retires its registration.
      pending.reject(pending.regionOpening ? new StaleRequestError() : failure);
    }
    if (this._scanPool) {
      try { this._scanPool.dispose(); } catch { recordFallback('backend:catch_L2127'); /* best effort */ }
      this._scanPool = null;
    }
    this._disposeWorker('legacy');
    this._disposeWorker('platform');
    this._artifactOrchestrator?.close?.().catch?.(err => recordFallback('backend:artifact-close', err));
    if (typeof document !== 'undefined' && this._memoryPressureHandler) {
      document.removeEventListener('visibilitychange', this._memoryPressureHandler);
      if (this.memoryProfile && typeof window !== 'undefined') {
        window.removeEventListener('pagehide', this._memoryPressureHandler);
        window.removeEventListener('pageshow', this._memoryPressureHandler);
      }
      this._memoryPressureHandler = null;
    }
  }

  resetCache() {
    this.cacheEpoch++;
    this.cache.clear();
    this.inflight.clear();
    this.queue.length = 0;
    // REG-T3-REMAP-COMMIT (tests/macho-large-image-metadata.test.mjs):
    // E2 can fail and the next open can reuse E2 without a single read.
    // Reconcile read ownership while the committing attempt is identifiable,
    // before its generation bump can be mistaken for the failed attempt's.
    if (this._stagedRegionState) this._resolveRegionState();
    if (this._readAtAhead) {
      this._readAtAhead.entries?.clear?.();
      this._readAtAhead.inflight?.clear?.();
      this._readAtAhead = null;
    }
  }

  key(regionId, chunk) { return this.gen + ':' + regionId + '#' + chunk; }

  peek(regionId, chunk, wantAsm) {
    const entry = this.cache.get(this.key(regionId, chunk));
    if (!entry) return undefined;
    if (wantAsm && !entry.mn) return undefined;
    return entry;
  }

  fetchChunk(regionId, chunk, wantAsm, options = {}) {
    if (this.disposed) return rejectedDisposedRequest();
    const signal = options?.signal ?? null;
    if (signal?.aborted) {
      const p = /** @type {any} */ (Promise.reject(cancelledRequestError('Chunk fetch cancelled.')));
      p.cancel = () => {};
      return p;
    }
    const session = this._fileSession;
    const owner = this._engineWorker('chunk');
    if (this._opening || !this._hasCommittedWorker(owner)) {
      return carryCancellation(Promise.reject(new StaleRequestError()), null);
    }
    const key = this.key(regionId, chunk);
    const cached = this.cache.get(key);
    // REG-HEX-TO-ASM (tests/audit-9993-backend.test.mjs): after both
    // modes failed, an explicit hex retry must read bytes, not reuse [].
    if (cached && (wantAsm ? cached.mn : !cached.missingBytes)) {
      const p = /** @type {any} */ (Promise.resolve(cached));
      p.cancel = () => {};
      return p;
    }
    const gen = this.gen;
    const cacheEpoch = this.cacheEpoch;
    const request = this.call('chunk', { regionId, chunk, wantAsm });
    let onAbort = null;
    if (signal && typeof signal.addEventListener === 'function') {
      onAbort = () => { try { request.cancel?.(); } catch (err) { console.warn('[backend] abort cancel failed:', err?.message || String(err)); } };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const mapped = request.then((res) => {
      // REG-LISTING-SESSION (tests/audit-9993-backend.test.mjs):
      // a reply already resolved when B starts must not publish after rollback.
      if (session !== this._fileSession || !this._hasCommittedWorker(owner)) throw new StaleRequestError();
      const entry = normalizeChunk(res, this.memoryProfile, wantAsm ? null : this.cache.get(key));
      if (gen === this.gen && cacheEpoch === this.cacheEpoch && !this.uiSuspended) this.cache.set(key, entry);
      return entry;
    }).finally(() => {
      if (onAbort && signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    });
    return carryCancellation(mapped, request);
  }

  request(regionId, chunk, wantAsm, options = {}) {
    if (this.disposed || this.uiSuspended || this._opening || !this._hasCommittedWorker(this._engineWorker('chunk'))) return;
    const priority = options?.priority ?? 'visible';
    const key = this.key(regionId, chunk);
    const cached = this.cache.get(key);
    // REG-HEX-TO-ASM and REG-HEX-RECOVERY (tests/audit-9993-backend.test.mjs):
    // a cold hex read failure still allows one decode and vice versa.
    // Check before upgrading a pending hex recovery on an ASM repaint.
    if (wantAsm ? cached?.error : cached?.hexError) return;
    const inflight = this.inflight.get(key);
    if (inflight) {
      if (wantAsm && !inflight.wantAsm) inflight.wantAsm = true;
      if (priority === 'visible' && inflight.priority === 'prefetch') {
        inflight.priority = 'visible';
        const qIdx = this.queue.indexOf(inflight);
        if (qIdx > 0) {
          this.queue.splice(qIdx, 1);
          const insertIdx = this.queue.findIndex((j) => j.priority === 'prefetch');
          if (insertIdx >= 0) this.queue.splice(insertIdx, 0, inflight);
          else this.queue.push(inflight);
        }
      }
      return;
    }
    // REG-CHUNK-ERROR (tests/audit-9993-backend.test.mjs): repainting
    // a failed ARM64 chunk must not enqueue it again. Explicit fetchChunk
    // or resetting the cache can retry it.
    if (cached && (wantAsm ? cached.mn : !cached.missingBytes)) return;
    const job = { regionId, chunk, wantAsm: !!wantAsm, priority, key, gen: this.gen, dispatchedWantAsm: null };
    this.inflight.set(key, job);
    const dispatched = this.inflight.size - this.queue.length;
    if (dispatched > (this.memoryProfile?.concurrentChunks ?? MAX_INFLIGHT)) {
      if (priority === 'visible') {
        const insertIdx = this.queue.findIndex((j) => j.priority === 'prefetch');
        if (insertIdx >= 0) this.queue.splice(insertIdx, 0, job);
        else this.queue.push(job);
      } else {
        this.queue.push(job);
      }
    } else {
      this._dispatch(job);
    }
  }

  _drainChunkQueue() {
    const next = this.queue.shift();
    if (next) this._dispatch(next);
  }

  _finishChunk(job, result, error = null) {
    // REG-IPAD-PRESSURE (tests/ui/ipad-comfort.test.mjs): a reset followed
    // by the same visible key must not let the old reply retire the new job.
    if (this.inflight.get(job.key) !== job) return;
    this.inflight.delete(job.key);
    if (job.gen !== this.gen || error?.stale || !this._hasCommittedWorker(this._engineWorker('chunk'))) {
      this._drainChunkQueue();
      return;
    }
    const storeError = failure => {
      const prior = this.cache.get(job.key);
      // REG-DECODE-MERGE and REG-HEX-MERGE (tests/audit-9993-backend.test.mjs):
      // once fetchChunk caches nop, a late decode or hex failure must
      // preserve the listing. A failed hex read also keeps existing bytes.
      if (prior?.mn || (!job.dispatchedWantAsm && prior?.bytes?.length)) return;
      // REG-HEX-TO-ASM: keep both failures if a hex recovery also fails.
      // The listing must still show "decoder offline" after "hex read failed".
      const message = failure.message || String(failure);
      this.cache.set(job.key, { bytes:prior?.bytes ?? new Uint8Array(0), rows:prior?.rows ?? 0,
        missingBytes:!prior?.bytes?.length, mn:null, ops:null,
        error:job.dispatchedWantAsm ? message : prior?.error,
        hexError:job.dispatchedWantAsm ? prior?.hexError : message });
    };
    if (error) {
      storeError(error);
      this.onChunk?.(job.regionId, job.chunk, error);
      this._drainChunkQueue();
      return;
    }

    try {
      const entry = normalizeChunk(result, this.memoryProfile, job.dispatchedWantAsm ? null : this.cache.get(job.key));
      this.cache.set(job.key, entry);
      this.onChunk?.(job.regionId, job.chunk);

      if (job.wantAsm && !job.dispatchedWantAsm && !entry.mn) {
        const retry = { ...job, wantAsm: true, dispatchedWantAsm: null };
        this.inflight.set(job.key, retry);
        this.queue.unshift(retry);
      }
    } catch (failure) {
      storeError(failure);
      this.onChunk?.(job.regionId, job.chunk, failure);
    }
    this._drainChunkQueue();
  }

  _dispatch(job) {
    job.dispatchedWantAsm = !!job.wantAsm;
    this.call('chunk', { regionId: job.regionId, chunk: job.chunk, wantAsm: job.dispatchedWantAsm }, undefined, null, { trackLastRequest: false })
      .then(
        (res) => this._finishChunk(job, res),
        (err) => this._finishChunk(job, null, err),
      );
  }
  pruneVisibleChunks(regionId, firstChunk, lastChunk, prefetchMargin = 1) {
    if (!this.queue.length) return;
    const keepMin = firstChunk - prefetchMargin;
    const keepMax = lastChunk + prefetchMargin;
    const visible = [];
    const prefetch = [];
    for (const job of this.queue) {
      if (job.regionId !== regionId || job.chunk < keepMin || job.chunk > keepMax) {
        this.inflight.delete(job.key);
        continue;
      }
      if (job.chunk >= firstChunk && job.chunk <= lastChunk) {
        job.priority = 'visible';
        visible.push(job);
      } else {
        job.priority = 'prefetch';
        prefetch.push(job);
      }
    }
    this.queue.length = 0;
    this.queue.push(...visible, ...prefetch);
  }

  dropQueued() {
    for (const job of this.queue) this.inflight.delete(job.key);
    this.queue.length = 0;
  }
}

function normalizeChunk(res, profile, current = null) {
  // Retain transferred, dedicated bytes as-is. A view onto a larger binary
  // must not keep the entire backing buffer alive in the listing LRU.
  const bytes = profile && res.bytes?.buffer && res.bytes.buffer.byteLength > res.bytes.byteLength
    ? new Uint8Array(res.bytes) : res.bytes;
  // REG-HEX-MERGE (tests/audit-9993-backend.test.mjs): a hex recovery
  // launched at "decoder offline" may finish after a successful nop retry.
  // Merge with the current decode, never with the failure seen at dispatch.
  if (current?.mn) return { ...current, bytes, rows:res.rows ?? current.rows };
  // REG-DECODE-MERGE (tests/audit-9993-backend.test.mjs): a one-row
  // nop has ops:'' and both fixed-row paint and details need ops[0] === ''.
  const mn = res.mn ? res.mn.split('\n') : null;
  const entry = { bytes, rows:res.rows, mn, ops:mn ? (res.ops ?? '').split('\n') : null };
  return current?.error ? { ...entry, error:current.error } : entry;
}

function legacyFallbackFormatId(legacy) {
  if (!legacy || typeof legacy !== 'object') return null;
  const slices = Array.isArray(legacy.slices) ? legacy.slices : null;
  if (!slices) return null;
  if (slices.some((slice) => slice && typeof slice.info === 'object' && slice.info !== null)) return 'macho';
  if (slices.length === 0 && legacy.raw && typeof legacy.raw === 'object' && legacy.raw.exec === true) return 'unknown';
  return null;
}

function legacySliceCapability(slice) {
  const info = slice?.info || {};
  const rawArch = info.architecture || (info.ilp32 ? 'arm64_32' : info.cpuSub === 'arm64e' ? 'arm64e' : info.isArm64 ? 'arm64' : String(info.cpu || 'unknown').toLowerCase());
  const architecture = rawArch === 'x86_64h' ? 'x86_64' : rawArch;
  const aarch64 = architecture === 'arm64' || architecture === 'arm64e' || architecture === 'arm64_32';
  const x64 = architecture === 'x86_64' || architecture === 'amd64' || architecture === 'x64';
  const rv64 = architecture === 'riscv64';
  const canDisassemble = aarch64 || x64 || rv64;
  const partial = architecture === 'arm64e' || architecture === 'arm64_32';
  const limitations = architecture === 'arm64e' ? ['pointer-authentication'] : architecture === 'arm64_32' ? ['ilp32-pointer-abi'] : [];
  return Object.freeze({
    format:'macho', architecture:rawArch, endianness:'little', bits:info.is64===false?32:64,
    pointerBits:info.pointerBits || (info.ilp32?32:(info.is64===false?32:64)), ilp32:!!info.ilp32,
    canDisassemble, canAnalyzeDataflow:aarch64, canEmulate:false, viewerCanDisassemble:canDisassemble,
    instructionAlignment:aarch64?4:(architecture==='arm'||rv64?2:1), fixedInstructionSize:aarch64?4:null,
    analysisLevel:partial?'partial':aarch64?'full':canDisassemble?'partial':'data-only', limitations, engineVerified:false,
  });
}
