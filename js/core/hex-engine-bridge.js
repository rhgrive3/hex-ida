/**
 * Unified JS <-> C++/WASM engine bridge (Wave 2: W2-bridge-decomp).
 *
 * Strictly fail-closed:
 * - Never throws when the unified WASM artifact (`./hex-engine-wasm.js`) is absent
 *   or bulk-memory is unsupported.
 * - Records `recordWasmCall(domain)` ONLY immediately before returning a verified
 *   WASM result.
 * - Records `recordFallback(domain + ':' + reason)` on every fallback path (no
 *   silent fallbacks).
 */
import { runEngineBlock, scanWorkerNumbers, scanWorkerStrings } from './worker-scans-wasm.js';
export { moveWideText } from './worker-scans-wasm.js';
import { autoWasmRequired, createPrivateEngine, isRetiredEngine, legacyWasmLoader, recordBridgeFailure, registerBridgeInitializer, resetScratchSafe } from './wasm-scratch.js';
import {
  recordWasmCall,
  recordFallback,
  getWasmCallCount,
  getFallbackCount,
  resetAllTelemetry,
  isWasmTrapError,
  registerWasmTrapObserver,
} from './wasm-telemetry.js';
import { STANDARD_C_LIBRARY_HEADERS, STANDARD_POSIX_LIBRARY_HEADERS, RESERVED_C_POSIX_GLOBAL_NAMES } from './standard-c-headers.js';

export {
  recordBridgeFailure,
  recordWasmCall,
  recordFallback,
  getWasmCallCount,
  getFallbackCount,
  resetAllTelemetry,
  isWasmTrapError,
};

export const HEX_OK = 0;
const HEX_ERR_INVALID_ARG = 1;
const HEX_ERR_OOM = 2;
const HEX_ERR_RESOURCE_LIMIT = 3;
const ARM64_DECOMPILE_MAX_WORDS = 32768; // cpp/src/engine_runtime.hpp HEX_ENGINE_MAX_DECOMP_WORDS
export const HEX_EMIT_FLAG_JS_PARITY = 1;
export const HEX_EMIT_FLAG_SWIFT_ABI = 16;
export const HEX_EMIT_FLAG_FOLD_GLOBALS = 1 << 10;
const HEX_EMIT_FLAG_OBJC_VOID_METHOD = 1 << 11;
const HEX_EMIT_FLAG_SOLE_RENDERER = 1 << 12;
const HEX_X86_EMIT_FLAG_CLEAN_C = 1 << 13;
// Match x86_64_decomp.hpp. Arity travels separately as param_count.
const HEX_X86_SYM_FLAG_DATA = 1 << 2;
const HEX_X86_SYM_FLAG_SELF = 1 << 4;
const HEX_X86_SYM_FLAG_RODATA = 1 << 5;

const FNV64_OFFSET_BASIS = 0xcbf29ce484222325n;
const SIZEOF_HEX_IMAGE_INFO = 72;
const SIZEOF_HEX_ARM64_DECODED = 208;
const SIZEOF_HEX_X86_DECODED = 72;
const SIZEOF_HEX_LINEMAP_ENTRY = 16;
const SIZEOF_HEX_IR_STATS = 56;
const SIZEOF_HEX_RISCV64_DECODED = 64;
const HEX_IR_NONE = 0xffffffff;

// Kept for consumers that inspect the historical exclusion list.
// ARM64 instruction support is decided by the native decoder.
export const EXPLICIT_UNSUPPORTED_ARM64_MNEMONICS = Object.freeze(new Set([]));

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Optional static-like load of ./hex-engine-wasm.js (generated in a parallel worktree).
import * as wasmModuleApi from './hex-engine-wasm.js';

function noteFallback(domain, reason) {
  recordFallback(`${domain}:${reason}`);
  return null;
}

// REG-WASM-BRIDGE-RETIREMENT: loader invalidation alone left an ARM64
// decode's trapped exports usable by held cleanup references. Require the
// actual exports in every exception path and retire them before observers run.
// Ordinary host-side errors still leave healthy exports installed.
// Test: tests/wasm-loader-dedup-and-async.test.mjs.
function noteWasmFailure(domain, ex, error) {
  if (isWasmTrapError(error)) {
    recordBridgeFailure(ex, `${domain}:wasm_exception`, error);
  } else if (error?.code === 'AUTO_WASM_REQUIRED') {
    // #10195 Preserve the rejecting stage across nested decompile cleanup.
    throw error;
  } else {
    recordFallback(`${domain}:js_exception`, { isWasmTrap: false });
  }
  return null;
}

// REG-WASM-INIT (tests/wasm-loader-dedup-and-async.test.mjs): a
// throwing option getter fails before the loader can cache its error.
// Keep a diagnostic for the bridge until successful initialization.
let bridgeInitError = null;
let initAttempt = 0;
let recoveryGeneration = 0;
// REG-WASM-RECOVERY-EVENT (tests/wasm-loader-dedup-and-async.test.mjs):
// direct recovery during fetch also cancels bridge notifications. The
// pre-train loader only supports recovery via the bridge generation.
const currentRecovery = Reflect.get(wasmModuleApi, 'getHexEngineRecoveryGeneration') ?? (() => recoveryGeneration);
// REG-WASM-RECOVERY-STATUS (tests/wasm-loader-dedup-and-async.test.mjs):
// direct loader recovery in onDegraded clears both the loader failure and
// any diagnostic held by the bridge, even before another startup attempt.
let diagnosticGeneration = null;
function rememberBridgeError(detail) {
  bridgeInitError = detail;
  diagnosticGeneration = currentRecovery();
}
function currentBridgeError() {
  if (diagnosticGeneration !== currentRecovery()) bridgeInitError = null;
  return bridgeInitError && { ...bridgeInitError };
}
const describeError = error => ({ name: error?.name || 'Error', message: error?.message || String(error) });
function bridgeFailure(reason, error = new Error('hex-engine-wasm-unavailable'), attempt = initAttempt) {
  recordFallback('hex_engine_init:' + reason, { isWasmTrap: false });
  const detail = describeError(error);
  if (attempt === initAttempt) rememberBridgeError(detail);
  return { ...detail };
}

// REG-WASM-PROBE-CACHE (tests/wasm-loader-dedup-and-async.test.mjs):
// two concurrent starts with validate throwing must retain the first
// exception and validate once. The old wrapper swallows it, so observe
// only its synchronous probe. Never replace a frozen host method or hold
// a replacement across an await. Already-cached failures have no cause.
let legacyProbeError = null;
let legacyProbing = false;
let legacyProbeSupported = false;
let pendingProbeReset = false;

// REG-WASM-DIRECT-PROBE / REG-WASM-KEEP-MODULE
// (tests/wasm-loader-dedup-and-async.test.mjs): a direct validation may
// cache an obsolete denial after bridge recovery returns. Once it unwinds,
// clear only a failed probe. A successful probe can belong to a trapped
// streamed module whose saved code is lost on a full reset.
function finishLegacyRecovery() {
  if (!pendingProbeReset || legacyProbing) return;
  pendingProbeReset = false;
  if (wasmModuleApi.getHexEngineWasmModule() || wasmModuleApi.getHexEngineLastError()) return;
  const generation = recoveryGeneration;
  legacyProbing = true;
  try {
    legacyProbeSupported = wasmModuleApi.isWasmBulkMemorySupported();
  } catch (error) {
    bridgeFailure('probe_failed', error);
  } finally {
    legacyProbing = false;
  }
  if (!legacyProbeSupported || generation !== recoveryGeneration) {
    legacyProbeSupported = false;
    wasmModuleApi.resetHexEngineForTest();
  }
}

function checkLegacyProbe() {
  if (!legacyWasmLoader) return true;
  finishLegacyRecovery();
  if (wasmModuleApi.getHexEngineWasmModule()) return true;
  // REG-WASM-PROBE-REENTRY (tests/wasm-loader-dedup-and-async.test.mjs):
  // status queried inside validate must not validate a second time.
  if (legacyProbeError || legacyProbing) return false;
  const generation = recoveryGeneration;
  const host = globalThis.WebAssembly;
  const descriptor = host && Object.getOwnPropertyDescriptor(host, 'validate');
  const observe = descriptor?.writable && typeof descriptor.value === 'function';
  let cause, supported = false;
  function validate(bytes) {
    try { return descriptor.value.call(host, bytes); }
    catch (error) { cause = error; throw error; }
  }
  legacyProbing = true;
  try {
    if (observe) host.validate = validate;
    supported = wasmModuleApi.isWasmBulkMemorySupported();
  } catch (error) {
    cause = error;
  } finally {
    // REG-WASM-PROBE-DESCRIPTOR (tests/wasm-loader-dedup-and-async.test.mjs):
    // validate can make itself read-only before throwing. Restore the
    // original value with the new flags, without reading a replacement getter.
    const current = observe && Object.getOwnPropertyDescriptor(host, 'validate');
    if (current?.value === validate && (current.configurable || current.writable)) {
      Object.defineProperty(host, 'validate', { ...current, value: descriptor.value });
    }
    legacyProbing = false;
  }
  // REG-WASM-PROBE-REENTRY: recovery during validation must discard
  // the obsolete denial written by the old loader as the call unwinds.
  if (generation !== recoveryGeneration) {
    wasmModuleApi.resetHexEngineForTest();
    return false;
  }
  legacyProbeSupported = supported;
  if (supported) return true;
  legacyProbeError = bridgeFailure('bulk_memory_unsupported', cause ?? new Error('WASM bulk memory probe failed'));
  return false;
}

// REG-WASM-CACHED-ERROR (tests/wasm-loader-dedup-and-async.test.mjs):
// a malformed direct injection may have failed before the bridge ran.
// Count its first observation, keeping the stream cause on cached reads.
let legacyLoaderError = null;
function observeLegacyFailure(error) {
  if (!legacyWasmLoader || !error || error.name === 'WasmTrapRecoveryExhausted') return;
  if (legacyLoaderError?.name === error.name && legacyLoaderError.message === error.message) return;
  legacyLoaderError = error;
  recordFallback('hex_engine_init:loader_failed', { isWasmTrap: false });
}

function getHexEngineExportsSafe(opts = null) {
  const attempt = ++initAttempt;
  if (!wasmModuleApi || typeof wasmModuleApi.getHexEngineExports !== 'function') {
    bridgeFailure('loader_unavailable');
    return null;
  }
  try {
    if (!checkLegacyProbe()) return null;
    // REG-WASM-STAGES (tests/wasm-loader-dedup-and-async.test.mjs):
    // two reads of the same cached sync compile rejection count once.
    const cachedFailure = wasmModuleApi.getHexEngineLastError();
    if (!cachedFailure) legacyLoaderError = null;
    const ex = wasmModuleApi.getHexEngineExports(opts);
    if (ex && isRetiredEngine(ex)) return noteFallback('hex_engine_init', 'retired');
    if (ex) {
      if (attempt === initAttempt) bridgeInitError = null;
    } else {
      const error = wasmModuleApi.getHexEngineLastError();
      observeLegacyFailure(error);
      if (error && !cachedFailure && attempt === initAttempt) bridgeInitError = null;
    }
    return ex || null;
  } catch (error) {
    bridgeFailure('exports_failed', error, attempt);
    return null;
  }
}

export function isWasmBulkMemorySupported() {
  if (!wasmModuleApi || typeof wasmModuleApi.isWasmBulkMemorySupported !== 'function') {
    bridgeFailure('probe_unavailable');
    return false;
  }
  try {
    return legacyWasmLoader ? checkLegacyProbe() : Boolean(wasmModuleApi.isWasmBulkMemorySupported());
  } catch (error) {
    bridgeFailure('probe_failed', error);
    return false;
  }
}

let notifiedGeneration = null;

// REG-WASM-TRAP-RESIDENT-STATE: about 30 modules use the loader directly, and a
// trap in any of them drops the shared instance. A program-scan session opened
// here went on scanning with the dropped instance and returned rows from
// corrupt memory. Expected: its next chunk throws `session_disposed`, so the
// caller falls back. When the loader has given up on recovery, say so in the UI.
// The loader registered its observer first, so its status is already current.
// Test: tests/wasm-trap-recovery.test.mjs.
registerWasmTrapObserver(() => {
  // REG-WASM-PRIVATE (tests/wasm-trap-recovery.test.mjs): the parked
  // engine's trap does not own the foreground scan's independent memory.
  const status = getHexEngineStatus();
  if (status.ready) return; // A standalone scanner trapped on different memory.
  sharedProgramScan.generation = 0;
  if (status.error?.name === 'WasmTrapRecoveryExhausted') {
    notifyHexEngineDegraded(status, null, 'trap_recovery_exhausted');
  }
});

function notifyHexEngineDegraded(errorOrStatus = null, opts = null, reason = 'compile_failed') {
  const generation = currentRecovery();
  recordFallback(`hex_engine_init:${reason}`);
  const detail = {
    failed: true,
    error: errorOrStatus?.error ?? getHexEngineLastError(),
    source: errorOrStatus?.source ?? null,
  };
  if (typeof opts?.onDegraded === 'function') {
    try { opts.onDegraded(detail); } catch (err) { recordFallback('hex_engine_init:onDegraded_error'); if (typeof console !== 'undefined') console.warn(err); }
  }
  // REG-WASM-RECOVERY-EVENT (tests/wasm-loader-dedup-and-async.test.mjs):
  // onDegraded can recover synchronously. Do not dispatch its old event
  // or consume the next generation's notification slot.
  if (generation !== currentRecovery()) return;
  if (notifiedGeneration !== generation) {
    notifiedGeneration = generation;
    if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try {
        document.dispatchEvent(new CustomEvent('hex:wasm-degraded', { detail }));
      } catch (err) { recordFallback('hex_engine_init:dispatch_error'); if (typeof console !== 'undefined') console.warn(err); }
    }
  }
}

// REG-WASM-STAGES (tests/wasm-loader-dedup-and-async.test.mjs): the
// pre-train preload catch discards the stream error. Own that stage here
// until the generated loader provides its own stage diagnostics. A normal
// init joining preload must share both the stream and its fallback.
let legacyFlight = null;
const streamedModules = new WeakSet();

async function publishLegacyStream(flight, module, opts) {
  // REG-WASM-STREAM-GENERATION (tests/wasm-loader-dedup-and-async.test.mjs):
  // malformed embedded bytes can poison the sync getter during fetch.
  // Async initialization reads the worker slot synchronously, then checks
  // the loader's recovery generation and trap budget before publication.
  const key = '__HEX_ENGINE_WASM_MODULE__';
  // REG-WASM-STREAM-JOIN (tests/wasm-loader-dedup-and-async.test.mjs):
  // a concurrent direct compile of bad bytes may already own the loader
  // flight. Retry only if it failed without reading our validated module.
  for (let attempt = 0; attempt < 2; ++attempt) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    let consumed = false;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      get() { consumed = true; return module; },
    });
    let loading;
    try {
      loading = wasmModuleApi.initHexEngineWasmAsync(opts);
    } finally {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    }
    const ex = await loading;
    if (!legacyFlightActive(flight)) return null;
    if (ex) {
      if (wasmModuleApi.getHexEngineWasmModule() === module) streamedModules.add(module);
      return ex;
    }
    if (consumed) throw wasmModuleApi.getHexEngineLastError() || new Error('Streamed WASM initialization failed');
    observeLegacyFailure(wasmModuleApi.getHexEngineLastError());
  }
  return null;
}

// REG-WASM-STREAM-BUDGET (tests/wasm-loader-dedup-and-async.test.mjs):
// eight traps during fetch or instantiation cancel the stream. Check
// before every subsequent stage, including retry and embedded fallback.
function legacyFlightActive(flight) {
  return legacyFlight === flight && wasmModuleApi.getHexEngineLastError()?.name !== 'WasmTrapRecoveryExhausted';
}

function canStreamLegacy(url) {
  return url !== undefined && typeof fetch === 'function' &&
    typeof WebAssembly.instantiateStreaming === 'function' &&
    ['http:', 'https:'].includes(globalThis.location?.protocol);
}

async function loadLegacyEngine(flight, opts, url) {
  // REG-WASM-STAGES (tests/wasm-loader-dedup-and-async.test.mjs):
  // a sync caller may publish while fetch or streaming is pending. Keep
  // its instance, and never start a sync compilation to check for it.
  const published = () => wasmModuleApi.getHexEngineWasmModule()
    ? wasmModuleApi.getHexEngineExports(opts) || null : null;
  const ready = published();
  if (ready) return ready;
  if (!checkLegacyProbe()) return null;
  // REG-WASM-STREAM-GENERATION (tests/wasm-loader-dedup-and-async.test.mjs):
  // after eight traps without progress even a valid stream must not
  // fetch or instantiate until the caller requests explicit recovery.
  if (!legacyFlightActive(flight)) return null;
  if (canStreamLegacy(url)) {
    try {
      const response = await fetch(url);
      // REG-WASM-STREAM-GENERATION (tests/wasm-loader-dedup-and-async.test.mjs):
      // recovery while fetch or instantiation is pending cancels both
      // publication and fallback. Each await can cross that boundary.
      if (!legacyFlightActive(flight)) return null;
      const fetchedWinner = published();
      if (fetchedWinner) return fetchedWinner;
      if (!response?.ok) throw new Error('HTTP ' + (response?.status ?? 'error'));
      const result = await WebAssembly.instantiateStreaming(response, {});
      if (!legacyFlightActive(flight)) return null;
      const winner = published();
      if (winner) return winner;
      return await publishLegacyStream(flight, result.module, opts);
    } catch (error) {
      if (!legacyFlightActive(flight)) return null;
      const winner = published();
      if (winner) return winner;
      flight.streamError = describeError(error);
      recordFallback('hex_engine_init:stream_failed', { isWasmTrap: false });
    }
  }
  if (!legacyFlightActive(flight)) return null;
  const ex = await wasmModuleApi.initHexEngineWasmAsync(opts);
  if (!legacyFlightActive(flight)) return null;
  legacyLoaderError = null;
  if (!ex) observeLegacyFailure(wasmModuleApi.getHexEngineLastError());
  return ex;
}

async function loadHexEngine(opts, url) {
  // REG-WASM-ATTEMPT (tests/wasm-loader-dedup-and-async.test.mjs):
  // a pending success cannot erase a later bad option. Conversely a new
  // compile rejection must supersede that option in status and callbacks.
  const attempt = ++initAttempt;
  const generation = currentRecovery();
  try {
    const mode = getEngineMode(opts);
    if (mode === 'js') return null;
    const options = { _engine: mode };
    let flight;
    if (legacyWasmLoader) {
      flight = legacyFlight;
      // REG-WASM-DIRECT-FIRST / REG-WASM-QUEUED-READY
      // (tests/wasm-loader-dedup-and-async.test.mjs): a bad compile
      // followed by two preloads must expose the queued stream to Swift
      // and HexSig immediately. Only the last promise may release it.
      if (!flight || (flight.promise && !flight.preload && canStreamLegacy(url))) {
        if (!flight) flight = legacyFlight = { promise: null, streamError: null, preload: false };
        const direct = flight.promise;
        flight.preload = url !== undefined;
        const loading = direct ? direct.then(joined => {
          if (generation !== currentRecovery() || legacyProbeError) return null;
          return joined || loadLegacyEngine(flight, options, url);
        }) : loadLegacyEngine(flight, options, url);
        const pending = loading.finally(() => {
          if (legacyFlight === flight && flight.promise === pending) legacyFlight = null;
        });
        flight.promise = pending;
      }
    }
    const ex = await (flight ? flight.promise : url === undefined
      ? wasmModuleApi.initHexEngineWasmAsync(options)
      : wasmModuleApi.preloadHexEngineWasm(url, options));
    // REG-WASM-STREAM-GENERATION (tests/wasm-loader-dedup-and-async.test.mjs):
    // a cancelled fetch resolving after a newer compile failure must
    // neither publish nor deliver the new error to the old callback.
    if (generation !== currentRecovery()) return null;
    if (ex && !isRetiredEngine(ex)) {
      if (attempt === initAttempt) bridgeInitError = null;
      return ex;
    }
    // REG-WASM-RETIRED: a trap can intervene between resolution and
    // resumption. Never return the old exports to the awaiting caller.
    if (ex) return noteFallback('hex_engine_init', 'retired');
    // REG-WASM-PROBE-DESCRIPTOR: status can re-read a throwing validate
    // accessor. Deliver the captured failure without probing again.
    const status = legacyProbeError ? { error: legacyProbeError } : wasmModuleApi.getHexEngineStatus();
    const error = status.error;
    if (error) {
      const detail = flight?.streamError ? { ...error, streamError: flight.streamError } : error;
      if (attempt === initAttempt) rememberBridgeError(detail);
      notifyHexEngineDegraded({ ...status, error: detail }, opts);
    }
  } catch (error) {
    if (generation !== currentRecovery()) return null;
    notifyHexEngineDegraded({ error: bridgeFailure('bridge_failed', error, attempt) }, opts);
  }
  return null;
}

export function initHexEngineWasmAsync(opts = null) {
  return loadHexEngine(opts);
}

registerBridgeInitializer(initHexEngineWasmAsync);

export function preloadHexEngineWasm(url = './wasm/hex_engine.wasm', opts = null) {
  return loadHexEngine(opts, url);
}

export function getHexEngineLastError() {
  try {
    const error = wasmModuleApi.getHexEngineLastError();
    observeLegacyFailure(error);
    return currentBridgeError() ?? error;
  } catch (error) {
    return bridgeFailure('last_error_failed', error);
  }
}

export function getHexEngineStatus() {
  try {
    // REG-WASM-DIRECT-PROBE (tests/wasm-loader-dedup-and-async.test.mjs):
    // direct validate can read status before the legacy loader has cached
    // anything. Its status getter would run validate again. Report only
    // observed support until a module or loader error is published.
    if (legacyWasmLoader && !wasmModuleApi.getHexEngineWasmModule() && !wasmModuleApi.getHexEngineLastError()) {
      const error = currentBridgeError() ?? legacyProbeError;
      return { ready: false, failed: !!error, bulkMemorySupported: legacyProbeSupported, source: null,
        error: error && { ...error } };
    }
    const status = wasmModuleApi.getHexEngineStatus();
    observeLegacyFailure(status.error);
    if (legacyWasmLoader && streamedModules.has(wasmModuleApi.getHexEngineWasmModule())) status.source = 'streaming-fetch';
    // REG-WASM-OWNER (wasm-loader-dedup-and-async.test.mjs): an old
    // ready instance cannot erase a newer throwing configuration getter.
    const error = currentBridgeError();
    return error ? { ...status, failed: !status.ready, error } : status;
  } catch (error) {
    return { ready: false, failed: true, bulkMemorySupported: false, source: null,
      error: bridgeFailure('status_failed', error) };
  }
}

function resetBridgeInitialization() {
  ++recoveryGeneration;
  ++initAttempt;
  notifiedGeneration = null;
  bridgeInitError = null;
  legacyProbeError = null;
  legacyProbeSupported = false;
  pendingProbeReset = false;
  legacyLoaderError = null;
  legacyFlight = null;
}

export function recoverHexEngineAfterTrap() {
  // REG-WASM-PROBE-CACHE / REG-WASM-STREAM-GENERATION
  // (tests/wasm-loader-dedup-and-async.test.mjs): a direct rejected
  // probe may predate the bridge. Only explicit recovery clears it and
  // detaches pending streams. The old wrapper's full reset is its only
  // API that forgets failed validation. Otherwise keep the compiled module.
  const failedProbe = !!legacyProbeError;
  resetBridgeInitialization();
  // REG-WASM-PROBE-DESCRIPTOR / REG-WASM-PROBE-REENTRY
  // (tests/wasm-loader-dedup-and-async.test.mjs): avoid calling a throwing
  // validate accessor during recovery. A probe already running performs
  // the full reset on unwind, after the old loader writes its result.
  if (legacyProbing) return;
  if (legacyWasmLoader && failedProbe) {
    wasmModuleApi.resetHexEngineForTest();
    return;
  }
  // REG-WASM-KEEP-MODULE: after eight traps, the legacy cache has no
  // live exports but still owns compiled code. A normal retry keeps it.
  const unknownProbe = legacyWasmLoader && !wasmModuleApi.getHexEngineWasmModule()
    && !wasmModuleApi.getHexEngineLastError();
  wasmModuleApi.recoverHexEngineAfterTrap();
  // REG-WASM-MODE-SCOPE / REG-WASM-IMMEDIATE-RETRY
  // (tests/wasm-loader-dedup-and-async.test.mjs): openBinary in JS mode
  // snapshots even a temporary mode property and can restore it as an
  // own undefined value. Keep recovery private. Same-turn retries must
  // enter through checkLegacyProbe until the generated loader can reject
  // an obsolete validation result using its own generation.
  if (unknownProbe) {
    pendingProbeReset = true;
    queueMicrotask(finishLegacyRecovery);
  }
}

export function resetHexEngineForTest() {
  sharedProgramScan.generation = foregroundProgramScan.generation = 0;
  resetBridgeInitialization();
  if (wasmModuleApi && typeof wasmModuleApi.resetHexEngineForTest === 'function') {
    wasmModuleApi.resetHexEngineForTest();
  }
  resetAllTelemetry();
}

export function getEngineMode(opts = null) {
  const raw = (opts && opts._engine != null ? opts._engine : null)
    ?? (typeof globalThis !== 'undefined' ? (globalThis.HEX_ENGINE ?? globalThis.__HEX_ENGINE_MODE__) : null)
    ?? (typeof process !== 'undefined' && process && process.env ? process.env.HEX_ENGINE : null)
    ?? 'auto';
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'js' || norm === 'wasm' || norm === 'auto') return norm;
  return 'auto';
}

/**
 * REG-ARM64-ENGINE-ONLY (tests/arm64-engine-policy.test.mjs).
 * Opening Strings or References on an arm64e file used to start its own
 * producer that could finish in JavaScript, beside the engine's producer for
 * the same bytes. The product app sets `engineOnly`: on ARM64 the engine
 * answers, or the request ends in AUTO_WASM_REQUIRED. Disabling WASM
 * cannot opt the product into a separate JavaScript pipeline.
 */
export function engineRequired(app) {
  if (app?.engineOnly !== true) return false;
  const architecture = app.store?.get?.('architecture');
  return typeof architecture === 'string' && /^arm64(?:e)?$/i.test(architecture.trim());
}

/** `autoWasm:false` cannot opt an ARM64 request of the product app out of the engine. */
export function requestUsesEngine(app, options) {
  return options?.autoWasm === true || engineRequired(app);
}

export function isWasmEngineAvailable() {
  return getEngineMode() !== 'js'
    && isWasmBulkMemorySupported()
    && Boolean(getHexEngineExportsSafe());
}

// REG-BRIDGE-DECODE-VIEW-CHURN: the batch decoders used to build one DataView
// and one or two Uint8Arrays over WASM memory for every instruction (4096 ARM64
// rows => 12288 throwaway views), which is GC pressure on iPad. One pair of
// views now serves a whole chunk. Take the pair only after the WASM call returned and
// drop it before the next one: memory.grow detaches both, and a detached
// Uint8Array reads as undefined instead of throwing.
// Test: tests/wasm-bridge-decode-views.test.mjs.
function memoryViews(ex) {
  const mem = ex.memory.buffer;
  return { dv: new DataView(mem), bytes: new Uint8Array(mem) };
}

function readCString(bytes, ptr, maxLen) {
  let end = ptr;
  const limit = ptr + maxLen;
  while (end < limit && bytes[end] !== 0) end += 1;
  return end === ptr ? '' : textDecoder.decode(bytes.subarray(ptr, end));
}

function allocScratch(ex, bytes) {
  if (typeof ex.hex_identity_alloc === 'function') return ex.hex_identity_alloc(bytes);
  if (typeof ex.hex_image_scratch_alloc === 'function') return ex.hex_image_scratch_alloc(bytes);
  if (typeof ex.cfg_alloc === 'function') return ex.cfg_alloc(bytes);
  return 0;
}

function resetScratch(ex) {
  if (typeof ex.hex_identity_reset === 'function') ex.hex_identity_reset();
  else if (typeof ex.hex_image_scratch_reset === 'function') ex.hex_image_scratch_reset();
  else if (typeof ex.cfg_reset === 'function') ex.cfg_reset();
}

// ---------------------------------------------------------------------------
// Identity API
// ---------------------------------------------------------------------------
export function wasmFnv64Bytes(bytes) {
  if (getEngineMode() === 'js') return noteFallback('identity', 'wasm_disabled');
  if (!(bytes instanceof Uint8Array)) return noteFallback('identity', 'invalid_bytes');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_identity_fnv64_bytes !== 'function') {
    return noteFallback('identity', 'wasm_unavailable');
  }
  try {
    if (bytes.length === 0) {
      const raw = ex.hex_identity_fnv64_bytes(0, 0, FNV64_OFFSET_BASIS);
      const result = BigInt.asUintN(64, BigInt(raw));
      recordWasmCall('identity');
      return result;
    }
    const CHUNK_BYTES = 524288;
    const allocLen = Math.min(bytes.length, CHUNK_BYTES);
    ex.hex_identity_reset?.();
    const ptr = ex.hex_identity_alloc(allocLen);
    if (!ptr) return noteFallback('identity', 'oom');
    let hash = FNV64_OFFSET_BASIS;
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const chunkLen = Math.min(CHUNK_BYTES, bytes.length - offset);
      new Uint8Array(ex.memory.buffer, ptr, chunkLen).set(bytes.subarray(offset, offset + chunkLen));
      const raw = ex.hex_identity_fnv64_bytes(ptr, chunkLen, hash);
      hash = BigInt.asUintN(64, BigInt(raw));
    }
    recordWasmCall('identity');
    return hash;
  } catch (err) {
    return noteWasmFailure('identity', ex, err);
  }
}

export function wasmStableStringify(value) {
  if (getEngineMode() === 'js') return noteFallback('identity', 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_identity_stable_stringify !== 'function') {
    return noteFallback('identity', 'wasm_unavailable');
  }
  let jsonText;
  try {
    jsonText = JSON.stringify(value);
  } catch {
    return noteFallback('identity', 'non_json_value');
  }
  if (typeof jsonText !== 'string') return noteFallback('identity', 'undefined_value');
  // REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs): toJSON can
  // run a nested analysis that traps before the identity reset.
  if (isRetiredEngine(ex)) return noteFallback('identity', 'engine_retired');
  try {
    const encoded = textEncoder.encode(jsonText);
    ex.hex_identity_reset?.();
    const inPtr = encoded.length > 0 ? ex.hex_identity_alloc(encoded.length) : 0;
    if (encoded.length > 0 && !inPtr) return noteFallback('identity', 'oom');
    if (encoded.length > 0) new Uint8Array(ex.memory.buffer, inPtr, encoded.length).set(encoded);
    const outPtrPtr = ex.hex_identity_alloc(8);
    if (!outPtrPtr) return noteFallback('identity', 'oom');
    const outLenPtr = outPtrPtr + 4;
    const status = ex.hex_identity_stable_stringify(inPtr, encoded.length, outPtrPtr, outLenPtr);
    if (status !== HEX_OK) return noteFallback('identity', `wasm_status_${status}`);
    const dv = new DataView(ex.memory.buffer);
    const outPtr = dv.getUint32(outPtrPtr, true);
    const outLen = dv.getUint32(outLenPtr, true);
    const result = outLen > 0
      ? textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen))
      : '';
    recordWasmCall('identity');
    return result;
  } catch (err) {
    return noteWasmFailure('identity', ex, err);
  }
}

// Keep the hash state outside scratch between batches. Enumerating the next
// object can run JS getters, including nested calls into the engine.
export function wasmFeedIdentityJson(tokens, count, state) {
  const domain = 'identity_stream';
  if (getEngineMode() === 'js') return noteFallback(domain, 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (!ex?.hex_identity_feed_json || !isWasmBulkMemorySupported()) return noteFallback(domain, 'wasm_unavailable');
  if (!(tokens instanceof Uint16Array) || !(state instanceof Uint32Array) || state.length !== 4 ||
      !Number.isInteger(count) || count <= 0 || count > 32768 || count > tokens.length) {
    return noteFallback(domain, 'invalid_batch');
  }
  try {
    ex.hex_identity_reset();
    const ptr = ex.hex_identity_alloc(16 + count * 2);
    if (!ptr) return noteFallback(domain, 'oom');
    new Uint32Array(ex.memory.buffer, ptr, 4).set(state);
    new Uint16Array(ex.memory.buffer, ptr + 16, count).set(tokens.subarray(0, count));
    const rc = ex.hex_identity_feed_json(ptr + 16, count, ptr);
    if (rc !== HEX_OK) return noteFallback(domain, 'wasm_status_' + rc);
    state.set(new Uint32Array(ex.memory.buffer, ptr, 4));
    recordWasmCall(domain);
    return true;
  } catch (error) {
    return noteWasmFailure(domain, ex, error);
  } finally {
    resetScratchSafe(ex, domain);
  }
}

export function wasmDigestByteRange(bytes, start, end, maskStart, maskEnd) {
  const domain = 'identity_bytes';
  if (getEngineMode() === 'js') return null;
  const ex = getHexEngineExportsSafe();
  if (!ex?.hex_identity_digest_bytes || !isWasmBulkMemorySupported()) return noteFallback(domain, 'wasm_unavailable');
  if (!(bytes instanceof Uint8Array) || ![start, end, maskStart, maskEnd].every(Number.isSafeInteger) ||
      start < 0 || end < start || end > bytes.length) {
    return noteFallback(domain, 'invalid_range');
  }
  // REG-IDENTITY-LARGE: hash the entire file with one bounded allocation.
  // Keep mask coordinates absolute until each slice is ready to copy.
  const capacity = 1024 * 1024;
  const length = end - start;
  if (length > capacity && !ex.hex_identity_feed_bytes) return noteFallback(domain, 'stream_unavailable');
  try {
    const source = new Uint8Array(bytes.buffer, bytes.byteOffset + start, length);
    if (source.buffer === ex.memory.buffer) return noteFallback(domain, 'scratch_alias');
    ex.hex_identity_reset();
    const ptr = ex.hex_identity_alloc(32 + Math.min(length, capacity));
    if (!ptr) return noteFallback(domain, 'oom');
    const dest = new Uint8Array(ex.memory.buffer, ptr + 32, Math.min(length, capacity));
    for (let offset = 0; ; offset += capacity) {
      const n = Math.min(capacity, length - offset);
      const last = offset + n === length;
      dest.set(source.subarray(offset, offset + n));
      const relative = pos => Math.min(n, Math.max(0, pos - (start + offset)));
      const lo = relative(maskStart), hi = relative(maskEnd);
      const rc = length <= capacity
        ? ex.hex_identity_digest_bytes(ptr + 32, n, 0, n, lo, hi, ptr)
        : ex.hex_identity_feed_bytes(ptr + 32, n, lo, hi, (offset === 0 ? 1 : 0) | (last ? 2 : 0), ptr);
      if (rc !== HEX_OK) return noteFallback(domain, 'wasm_status_' + rc);
      if (last) break;
    }
    const result = textDecoder.decode(new Uint8Array(ex.memory.buffer, ptr, 32));
    recordWasmCall(domain);
    return result;
  } catch (error) {
    return noteWasmFailure(domain, ex, error);
  } finally {
    resetScratchSafe(ex, domain);
  }
}

export function wasmStableDigest(value) {
  if (getEngineMode() === 'js') return noteFallback('identity', 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_identity_digest_utf8 !== 'function') {
    return noteFallback('identity', 'wasm_unavailable');
  }
  let canonicalText;
  if (typeof value === 'string') {
    canonicalText = value;
  } else {
    canonicalText = wasmStableStringify(value);
    if (canonicalText === null) return null;
  }
  try {
    const encoded = textEncoder.encode(canonicalText);
    ex.hex_identity_reset?.();
    const inPtr = encoded.length > 0 ? ex.hex_identity_alloc(encoded.length) : 0;
    if (encoded.length > 0 && !inPtr) return noteFallback('identity', 'oom');
    if (encoded.length > 0) new Uint8Array(ex.memory.buffer, inPtr, encoded.length).set(encoded);
    const outHexPtr = ex.hex_identity_alloc(32);
    if (!outHexPtr) return noteFallback('identity', 'oom');
    const status = ex.hex_identity_digest_utf8(inPtr, encoded.length, outHexPtr);
    if (status !== HEX_OK) return noteFallback('identity', `wasm_status_${status}`);
    const digest = textDecoder.decode(new Uint8Array(ex.memory.buffer, outHexPtr, 32));
    recordWasmCall('identity');
    return digest;
  } catch (err) {
    return noteWasmFailure('identity', ex, err);
  }
}

// ---------------------------------------------------------------------------
// Binary Inspection API
// ---------------------------------------------------------------------------
export function wasmInspectBinary(bytes) {
  if (getEngineMode() === 'js') return noteFallback('binary', 'wasm_disabled');
  if (!(bytes instanceof Uint8Array)) return noteFallback('binary', 'invalid_bytes');
  const ex = getHexEngineExportsSafe();
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_image_alloc_input !== 'function'
    || typeof ex.hex_image_open !== 'function'
    || typeof ex.hex_image_get_info !== 'function'
    || typeof ex.hex_image_close !== 'function'
  ) {
    return noteFallback('binary', 'wasm_unavailable');
  }
  let handle = 0;
  try {
    ex.hex_image_scratch_reset?.();
    const inPtr = bytes.length > 0 ? ex.hex_image_alloc_input(bytes.length) : 0;
    if (bytes.length > 0 && !inPtr) {
      return noteFallback('binary', 'oom');
    }
    if (bytes.length > 0) new Uint8Array(ex.memory.buffer, inPtr, bytes.length).set(bytes);
    const outHandlePtr = ex.hex_image_scratch_alloc(8);
    if (!outHandlePtr) return noteFallback('binary', 'oom');
    const openStatus = ex.hex_image_open(inPtr, bytes.length, outHandlePtr);
    if (openStatus !== HEX_OK) return noteFallback('binary', `open_status_${openStatus}`);
    handle = new DataView(ex.memory.buffer).getUint32(outHandlePtr, true);
    if (!handle) return noteFallback('binary', 'invalid_handle');
    const outInfoPtr = ex.hex_image_scratch_alloc(SIZEOF_HEX_IMAGE_INFO);
    if (!outInfoPtr) return noteFallback('binary', 'oom');
    const infoStatus = ex.hex_image_get_info(handle, outInfoPtr);
    if (infoStatus !== HEX_OK) return noteFallback('binary', `info_status_${infoStatus}`);
    const dv = new DataView(ex.memory.buffer, outInfoPtr, SIZEOF_HEX_IMAGE_INFO);
    const info = {
      format: dv.getUint32(0, true),
      arch: dv.getUint32(4, true),
      bits: dv.getUint32(8, true),
      endian: dv.getUint32(12, true),
      sectionCount: dv.getUint32(16, true),
      isFat: dv.getUint32(20, true) !== 0,
      fatSliceCount: dv.getUint32(24, true),
      entryPoint: dv.getBigUint64(32, true),
      imageBase: dv.getBigUint64(40, true),
      fileSize: dv.getBigUint64(48, true),
      sliceOffset: dv.getBigUint64(56, true),
      sliceSize: dv.getBigUint64(64, true),
    };
    recordWasmCall('binary');
    return info;
  } catch (err) {
    return noteWasmFailure('binary', ex, err);
  } finally {
    if (handle && !isRetiredEngine(ex)) {
      try { ex.hex_image_close(handle); } catch (error) { recordBridgeFailure(ex, 'binary:image_close', error); }
    }
  }
}

// ---------------------------------------------------------------------------
// ARM64 Decode API
// ---------------------------------------------------------------------------
function readArm64Decoded({ dv, bytes }, basePtr) {
  return {
    word: dv.getUint32(basePtr, true),
    kind: dv.getUint8(basePtr + 4),
    cap: dv.getUint8(basePtr + 5),
    rd: dv.getUint8(basePtr + 6),
    rn: dv.getUint8(basePtr + 7),
    rm: dv.getUint8(basePtr + 8),
    hasTarget: dv.getUint8(basePtr + 9) !== 0,
    hasPcRel: dv.getUint8(basePtr + 10) !== 0,
    hasMemory: dv.getUint8(basePtr + 11) !== 0,
    hasCompareWith: dv.getUint8(basePtr + 12) !== 0,
    hasPairedOffset: dv.getUint8(basePtr + 13) !== 0,
    isPrologue: dv.getUint8(basePtr + 14) !== 0,
    isEnd: dv.getUint8(basePtr + 15) !== 0,
    pc: dv.getBigUint64(basePtr + 24, true),
    target: dv.getBigUint64(basePtr + 32, true),
    compareWith: dv.getBigInt64(basePtr + 40, true),
    mn: readCString(bytes, basePtr + 128, 16),
    ops: readCString(bytes, basePtr + 144, 64),
  };
}

export function wasmDecodeArm64Word(word, pc = 0n) {
  if (getEngineMode() === 'js') return noteFallback('arm64_decode', 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_arm64_decode_word !== 'function') {
    return noteFallback('arm64_decode', 'wasm_unavailable');
  }
  try {
    resetScratch(ex);
    const outPtr = allocScratch(ex, SIZEOF_HEX_ARM64_DECODED);
    if (!outPtr) return noteFallback('arm64_decode', 'oom');
    const status = ex.hex_arm64_decode_word(word >>> 0, BigInt(pc), outPtr);
    if (status !== HEX_OK) return noteFallback('arm64_decode', `wasm_status_${status}`);
    const decoded = readArm64Decoded(memoryViews(ex), outPtr);
    recordWasmCall('arm64_decode');
    return decoded;
  } catch (err) {
    return noteWasmFailure('arm64_decode', ex, err);
  }
}

export function wasmDecodeArm64Batch(words, basePc = 0n) {
  if (getEngineMode() === 'js') return noteFallback('arm64_decode', 'wasm_disabled');
  if (!words || typeof words.length !== 'number') return noteFallback('arm64_decode', 'invalid_words');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_arm64_decode_batch !== 'function') {
    return noteFallback('arm64_decode', 'wasm_unavailable');
  }
  const count = words.length >>> 0;
  if (count === 0) {
    return [];
  }
  try {
    const CHUNK_WORDS = 4096;
    const basePcBig = BigInt(basePc);
    const out = new Array(count);
    for (let offset = 0; offset < count; offset += CHUNK_WORDS) {
      const chunkCount = Math.min(CHUNK_WORDS, count - offset);
      resetScratch(ex);
      const inPtr = allocScratch(ex, chunkCount * 4);
      const outPtr = allocScratch(ex, chunkCount * SIZEOF_HEX_ARM64_DECODED);
      if (!inPtr || !outPtr) return noteFallback('arm64_decode', 'oom');
      const inView = new Uint32Array(ex.memory.buffer, inPtr, chunkCount);
      for (let i = 0; i < chunkCount; i += 1) inView[i] = words[offset + i] >>> 0;
      const status = ex.hex_arm64_decode_batch(inPtr, chunkCount, basePcBig + BigInt(offset * 4), outPtr);
      if (status !== HEX_OK) return noteFallback('arm64_decode', `wasm_status_${status}`);
      const views = memoryViews(ex);
      for (let i = 0; i < chunkCount; i += 1) {
        out[offset + i] = readArm64Decoded(views, outPtr + i * SIZEOF_HEX_ARM64_DECODED);
      }
    }
    recordWasmCall('arm64_decode');
    return out;
  } catch (err) {
    return noteWasmFailure('arm64_decode', ex, err);
  }
}

export function wasmClassifyArm64Batch(words) {
  if (getEngineMode() === 'js') return noteFallback('arm64_decode', 'wasm_disabled');
  if (!words || typeof words.length !== 'number') return noteFallback('arm64_decode', 'invalid_words');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_arm64_classify_batch !== 'function') {
    return noteFallback('arm64_decode', 'wasm_unavailable');
  }
  const count = words.length >>> 0;
  if (count === 0) {
    return new Uint8Array(0);
  }
  try {
    const CHUNK_WORDS = 65536;
    const out = new Uint8Array(count);
    for (let offset = 0; offset < count; offset += CHUNK_WORDS) {
      const chunkCount = Math.min(CHUNK_WORDS, count - offset);
      resetEngineScratch(ex);
      const inPtr = allocEngineScratch(ex, chunkCount * 4);
      const outPtr = allocEngineScratch(ex, chunkCount);
      if (!inPtr || !outPtr) return noteFallback('arm64_decode', 'oom');
      const inView = new Uint32Array(ex.memory.buffer, inPtr, chunkCount);
      if (words instanceof Uint32Array) {
        inView.set(words.subarray(offset, offset + chunkCount));
      } else {
        for (let i = 0; i < chunkCount; i += 1) inView[i] = words[offset + i] >>> 0;
      }
      const status = ex.hex_arm64_classify_batch(inPtr, chunkCount, outPtr);
      if (status !== HEX_OK) return noteFallback('arm64_decode', `wasm_status_${status}`);
      out.set(new Uint8Array(ex.memory.buffer, outPtr, chunkCount), offset);
    }
    recordWasmCall('arm64_decode');
    return out;
  } catch (err) {
    return noteWasmFailure('arm64_decode', ex, err);
  }
}

// ---------------------------------------------------------------------------
// x86_64 Decode API
// ---------------------------------------------------------------------------
export function wasmDecodeX86_64Batch(bytes, basePc = 0n) {
  if (getEngineMode() === 'js') return noteFallback('x86_64_decode', 'wasm_disabled');
  if (!(bytes instanceof Uint8Array)) return noteFallback('x86_64_decode', 'invalid_bytes');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_x86_64_decode_batch !== 'function') {
    return noteFallback('x86_64_decode', 'wasm_unavailable');
  }
  if (bytes.length === 0) {
    return [];
  }
  try {
    const CHUNK_BYTES = 4096;
    const basePcBig = BigInt(basePc);
    const out = [];
    let offset = 0;
    while (offset < bytes.length) {
      const chunkLen = Math.min(CHUNK_BYTES, bytes.length - offset);
      resetScratch(ex);
      const maxInsns = chunkLen;
      const inPtr = allocScratch(ex, chunkLen);
      const outPtr = allocScratch(ex, maxInsns * SIZEOF_HEX_X86_DECODED);
      const countPtr = allocScratch(ex, 8);
      if (!inPtr || !outPtr || !countPtr) return noteFallback('x86_64_decode', 'oom');
      new Uint8Array(ex.memory.buffer, inPtr, chunkLen).set(bytes.subarray(offset, offset + chunkLen));
      const status = ex.hex_x86_64_decode_batch(inPtr, chunkLen, basePcBig + BigInt(offset), outPtr, maxInsns, countPtr);
      if (status !== HEX_OK) return noteFallback('x86_64_decode', `wasm_status_${status}`);
      const { dv, bytes: memBytes } = memoryViews(ex);
      const count = dv.getUint32(countPtr, true);
      let consumed = 0;
      let hitInvalid = false;
      for (let i = 0; i < count; i += 1) {
        const base = outPtr + i * SIZEOF_HEX_X86_DECODED;
        const ilen = dv.getUint8(base + 36);
        const valid = dv.getUint8(base + 51) !== 0;
        if (!valid && offset + chunkLen < bytes.length && consumed > 0 && chunkLen - consumed < 15) {
          break;
        }
        out.push({
          pc: dv.getBigUint64(base, true),
          target: dv.getBigUint64(base + 8, true),
          disp: dv.getBigInt64(base + 16, true),
          imm: dv.getBigInt64(base + 24, true),
          flags: dv.getUint32(base + 32, true),
          length: ilen,
          kind: dv.getUint8(base + 37),
          cap: dv.getUint8(base + 38),
          rex: dv.getUint8(base + 39),
          opcode: dv.getUint8(base + 40),
          opcode2: dv.getUint8(base + 41),
          modrm: dv.getUint8(base + 42),
          sib: dv.getUint8(base + 43),
          opSize: dv.getUint8(base + 44),
          reg: dv.getUint8(base + 45),
          rm: dv.getUint8(base + 46),
          indexReg: dv.getUint8(base + 47),
          scale: dv.getUint8(base + 48),
          dispSize: dv.getUint8(base + 49),
          immSize: dv.getUint8(base + 50),
          valid,
          mn: readCString(memBytes, base + 52, 16),
        });
        consumed += ilen;
        if (!valid || ilen === 0) {
          hitInvalid = true;
          break;
        }
      }
      if (consumed === 0 || hitInvalid) break;
      offset += consumed;
    }
    recordWasmCall('x86_64_decode');
    return out;
  } catch (err) {
    return noteWasmFailure('x86_64_decode', ex, err);
  }
}

// ---------------------------------------------------------------------------
// ARM64 Decompiler Capability Gate + WASM Pipeline Invocation
// ---------------------------------------------------------------------------
export const WASM_GENERAL_LIBC_SPECS = {
  malloc: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(uintptr_t)malloc((size_t)x0)', regs: ['x0'], needUintptr: true },
  calloc: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(uintptr_t)calloc((size_t)x0, (size_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  realloc: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(uintptr_t)realloc((void *)(uintptr_t)x0, (size_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  free: { hdr: '<stdlib.h>', ret: 'void', call: 'free((void *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  exit: { hdr: '<stdlib.h>', ret: 'void', call: 'exit((int)x0)', regs: ['x0'] },
  _exit: { hdr: '<unistd.h>', ret: 'void', call: '_exit((int)x0)', regs: ['x0'] },
  abort: { hdr: '<stdlib.h>', ret: 'void', call: 'abort()', regs: [] },
  strlen: { hdr: '<string.h>', ret: 'x0', call: '(uint64)strlen((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  strcpy: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strcpy((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strncpy: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strncpy((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  stpcpy: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)stpcpy((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strcat: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strcat((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strncat: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strncat((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  strcmp: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(int64_t)strcmp((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  strncmp: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(int64_t)strncmp((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  strchr: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strchr((const char *)(uintptr_t)x0, (int)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strrchr: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strrchr((const char *)(uintptr_t)x0, (int)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strstr: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strstr((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strdup: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strdup((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  memcpy: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)memcpy((void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  memmove: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)memmove((void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  memset: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)memset((void *)(uintptr_t)x0, (int)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  memcmp: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(int64_t)memcmp((const void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  strtol: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)strtol((const char *)(uintptr_t)x0, (char **)(uintptr_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  strtoll: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)strtoll((const char *)(uintptr_t)x0, (char **)(uintptr_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  strtoul: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)strtoul((const char *)(uintptr_t)x0, (char **)(uintptr_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  strtod: { hdr: '<stdlib.h>', ret: 'd0', call: 'strtod((const char *)(uintptr_t)x0, (char **)(uintptr_t)x1)', regs: ['x0', 'x1', 'd0'], needUintptr: true },
  atoi: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(int64_t)atoi((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  atol: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(int64_t)atol((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  atof: { hdr: '<stdlib.h>', ret: 'd0', call: 'atof((const char *)(uintptr_t)x0)', regs: ['x0', 'd0'], needUintptr: true },
  tolower: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)tolower((int)x0)', regs: ['x0'], needInt64: true },
  toupper: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)toupper((int)x0)', regs: ['x0'], needInt64: true },
  isalpha: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isalpha((int)x0)', regs: ['x0'], needInt64: true },
  isdigit: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isdigit((int)x0)', regs: ['x0'], needInt64: true },
  isalnum: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isalnum((int)x0)', regs: ['x0'], needInt64: true },
  isspace: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isspace((int)x0)', regs: ['x0'], needInt64: true },
  isupper: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isupper((int)x0)', regs: ['x0'], needInt64: true },
  islower: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)islower((int)x0)', regs: ['x0'], needInt64: true },
  abs: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(int64_t)abs((int)x0)', regs: ['x0'], needInt64: true },
  labs: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(int64_t)labs((long)x0)', regs: ['x0'], needInt64: true },
  qsort: { hdr: '<stdlib.h>', ret: 'void', call: 'qsort((void *)(uintptr_t)x0, (size_t)x1, (size_t)x2, (int (*)(const void *, const void *))(uintptr_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  bsearch: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(uintptr_t)bsearch((const void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2, (size_t)x3, (int (*)(const void *, const void *))(uintptr_t)x4)', regs: ['x0', 'x1', 'x2', 'x3', 'x4'], needUintptr: true },
  rand: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(int64_t)rand()', regs: ['x0'], needInt64: true },
  srand: { hdr: '<stdlib.h>', ret: 'void', call: 'srand((unsigned int)x0)', regs: ['x0'] },
  time: { hdr: '<time.h>', ret: 'x0', call: '(uint64)time((time_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  clock: { hdr: '<time.h>', ret: 'x0', call: '(uint64)clock()', regs: ['x0'] },
  printf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)printf((const char *)(uintptr_t)x0)',
    regs: ['x0'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 0, kind: 'printf', fn: 'printf', retCast: '(uint64)(int64_t)', fixedPrefix: '(const char *)(uintptr_t)x0', fixedRegs: ['x0'] },
  },
  fprintf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)fprintf((FILE *)(uintptr_t)x0, (const char *)(uintptr_t)x1)',
    regs: ['x0', 'x1'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 1, kind: 'printf', fn: 'fprintf', retCast: '(uint64)(int64_t)', fixedPrefix: '(FILE *)(uintptr_t)x0, (const char *)(uintptr_t)x1', fixedRegs: ['x0', 'x1'] },
  },
  sprintf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)sprintf((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)',
    regs: ['x0', 'x1'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 1, kind: 'printf', fn: 'sprintf', retCast: '(uint64)(int64_t)', fixedPrefix: '(char *)(uintptr_t)x0, (const char *)(uintptr_t)x1', fixedRegs: ['x0', 'x1'] },
  },
  snprintf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)snprintf((char *)(uintptr_t)x0, (size_t)x1, (const char *)(uintptr_t)x2)',
    regs: ['x0', 'x1', 'x2'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 2, kind: 'printf', fn: 'snprintf', retCast: '(uint64)(int64_t)', fixedPrefix: '(char *)(uintptr_t)x0, (size_t)x1, (const char *)(uintptr_t)x2', fixedRegs: ['x0', 'x1', 'x2'] },
  },
  vprintf: { hdr: '<stdio.h>', extraHdrs: ['<stdarg.h>'], ret: 'x0', call: '(uint64)(int64_t)vprintf((const char *)(uintptr_t)x0, *(va_list *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  puts: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)puts((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  fputs: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fputs((const char *)(uintptr_t)x0, (FILE *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  putchar: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)putchar((int)x0)', regs: ['x0'], needInt64: true },
  fputc: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fputc((int)x0, (FILE *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  getchar: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)getchar()', regs: ['x0'], needInt64: true },
  fgets: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(uintptr_t)fgets((char *)(uintptr_t)x0, (int)x1, (FILE *)(uintptr_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  fread: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)fread((void *)(uintptr_t)x0, (size_t)x1, (size_t)x2, (FILE *)(uintptr_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  fwrite: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)fwrite((const void *)(uintptr_t)x0, (size_t)x1, (size_t)x2, (FILE *)(uintptr_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  fopen: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(uintptr_t)fopen((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  fclose: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fclose((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  fflush: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fflush((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  fseek: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fseek((FILE *)(uintptr_t)x0, (long)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  ftell: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)ftell((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  scanf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)scanf((const char *)(uintptr_t)x0)',
    regs: ['x0'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 0, kind: 'scanf', fn: 'scanf', retCast: '(uint64)(int64_t)', fixedPrefix: '(const char *)(uintptr_t)x0', fixedRegs: ['x0'] },
  },
  sscanf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)sscanf((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)',
    regs: ['x0', 'x1'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 1, kind: 'scanf', fn: 'sscanf', retCast: '(uint64)(int64_t)', fixedPrefix: '(const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1', fixedRegs: ['x0', 'x1'] },
  },
  fscanf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)fscanf((FILE *)(uintptr_t)x0, (const char *)(uintptr_t)x1)',
    regs: ['x0', 'x1'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 1, kind: 'scanf', fn: 'fscanf', retCast: '(uint64)(int64_t)', fixedPrefix: '(FILE *)(uintptr_t)x0, (const char *)(uintptr_t)x1', fixedRegs: ['x0', 'x1'] },
  },
  perror: { hdr: '<stdio.h>', ret: 'void', call: 'perror((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  pthread_mutex_lock: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_mutex_lock((pthread_mutex_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  pthread_mutex_unlock: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_mutex_unlock((pthread_mutex_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  pthread_create: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_create((pthread_t *)(uintptr_t)x0, (const pthread_attr_t *)(uintptr_t)x1, (void *(*)(void *))(uintptr_t)x2, (void *)(uintptr_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true, needInt64: true },
  pthread_join: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_join((pthread_t)x0, (void **)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  objc_msgSend: { hdr: null, proto: 'extern uint64 objc_msgSend(uint64, uint64, ...);', ret: 'x0', call: 'objc_msgSend(x0, x1)', regs: ['x0', 'x1'] },
  objc_retain: { hdr: null, proto: 'extern uint64 objc_retain(uint64);', ret: 'x0', call: 'objc_retain(x0)', regs: ['x0'] },
  objc_release: { hdr: null, proto: 'extern void objc_release(uint64);', ret: 'void', call: 'objc_release(x0)', regs: ['x0'] },
  objc_storeStrong: { hdr: null, proto: 'extern void objc_storeStrong(uint64, uint64);', ret: 'void', call: 'objc_storeStrong(x0, x1)', regs: ['x0', 'x1'] },
  objc_storeWeak: { hdr: null, proto: 'extern uint64 objc_storeWeak(uint64, uint64);', ret: 'x0', call: 'objc_storeWeak(x0, x1)', regs: ['x0', 'x1'] },
  objc_loadWeakRetained: { hdr: null, proto: 'extern uint64 objc_loadWeakRetained(uint64);', ret: 'x0', call: 'objc_loadWeakRetained(x0)', regs: ['x0'] },
  objc_destroyWeak: { hdr: null, proto: 'extern void objc_destroyWeak(uint64);', ret: 'void', call: 'objc_destroyWeak(x0)', regs: ['x0'] },
  _ZdlPv: { hdr: null, proto: 'extern void _ZdlPv(uint64);', ret: 'void', call: '_ZdlPv(x0)', regs: ['x0'] },
  __ZdlPv: { hdr: null, proto: 'extern void __ZdlPv(uint64);', ret: 'void', call: '__ZdlPv(x0)', regs: ['x0'] },
  _ZdaPv: { hdr: null, proto: 'extern void _ZdaPv(uint64);', ret: 'void', call: '_ZdaPv(x0)', regs: ['x0'] },
  __ZdaPv: { hdr: null, proto: 'extern void __ZdaPv(uint64);', ret: 'void', call: '__ZdaPv(x0)', regs: ['x0'] },
  _Znwm: { hdr: null, proto: 'extern uint64 _Znwm(uint64);', ret: 'x0', call: '_Znwm(x0)', regs: ['x0'] },
  __Znwm: { hdr: null, proto: 'extern uint64 __Znwm(uint64);', ret: 'x0', call: '__Znwm(x0)', regs: ['x0'] },
  _Znam: { hdr: null, proto: 'extern uint64 _Znam(uint64);', ret: 'x0', call: '_Znam(x0)', regs: ['x0'] },
  __Znam: { hdr: null, proto: 'extern uint64 __Znam(uint64);', ret: 'x0', call: '__Znam(x0)', regs: ['x0'] },
  __ctype_b_loc: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(uintptr_t)__ctype_b_loc()', regs: ['x0'], needUintptr: true },
  __ctype_tolower_loc: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(uintptr_t)__ctype_tolower_loc()', regs: ['x0'], needUintptr: true },
  __ctype_toupper_loc: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(uintptr_t)__ctype_toupper_loc()', regs: ['x0'], needUintptr: true },
  __stack_chk_fail: { hdr: null, proto: 'extern void __stack_chk_fail(void);', ret: 'void', call: '__stack_chk_fail()', regs: [] },
  __strcpy_chk: { hdr: '<string.h>', proto: 'extern char *__strcpy_chk(char *, const char *, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__strcpy_chk((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  __stpcpy_chk: { hdr: '<string.h>', proto: 'extern char *__stpcpy_chk(char *, const char *, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__stpcpy_chk((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  __strncpy_chk: { hdr: '<string.h>', proto: 'extern char *__strncpy_chk(char *, const char *, size_t, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__strncpy_chk((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2, (size_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  __strcat_chk: { hdr: '<string.h>', proto: 'extern char *__strcat_chk(char *, const char *, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__strcat_chk((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  __strncat_chk: { hdr: '<string.h>', proto: 'extern char *__strncat_chk(char *, const char *, size_t, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__strncat_chk((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2, (size_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  __memcpy_chk: { hdr: '<string.h>', proto: 'extern void *__memcpy_chk(void *, const void *, size_t, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__memcpy_chk((void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2, (size_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  __memmove_chk: { hdr: '<string.h>', proto: 'extern void *__memmove_chk(void *, const void *, size_t, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__memmove_chk((void *)(uintptr_t)x0, (const void *)(uintptr_t)x1, (size_t)x2, (size_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  __memset_chk: { hdr: '<string.h>', proto: 'extern void *__memset_chk(void *, int, size_t, size_t);', ret: 'x0', call: '(uint64)(uintptr_t)__memset_chk((void *)(uintptr_t)x0, (int)x1, (size_t)x2, (size_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  __sprintf_chk: {
    hdr: '<stdio.h>',
    proto: 'extern int __sprintf_chk(char *, int, size_t, const char *, ...);',
    ret: 'x0',
    call: '(uint64)(int64_t)__sprintf_chk((char *)(uintptr_t)x0, (int)x1, (size_t)x2, (const char *)(uintptr_t)x3)',
    regs: ['x0', 'x1', 'x2', 'x3'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 3, kind: 'printf', fn: '__sprintf_chk', retCast: '(uint64)(int64_t)', fixedPrefix: '(char *)(uintptr_t)x0, (int)x1, (size_t)x2, (const char *)(uintptr_t)x3', fixedRegs: ['x0', 'x1', 'x2', 'x3'] },
  },
  __snprintf_chk: {
    hdr: '<stdio.h>',
    proto: 'extern int __snprintf_chk(char *, size_t, int, size_t, const char *, ...);',
    ret: 'x0',
    call: '(uint64)(int64_t)__snprintf_chk((char *)(uintptr_t)x0, (size_t)x1, (int)x2, (size_t)x3, (const char *)(uintptr_t)x4)',
    regs: ['x0', 'x1', 'x2', 'x3', 'x4'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 4, kind: 'printf', fn: '__snprintf_chk', retCast: '(uint64)(int64_t)', fixedPrefix: '(char *)(uintptr_t)x0, (size_t)x1, (int)x2, (size_t)x3, (const char *)(uintptr_t)x4', fixedRegs: ['x0', 'x1', 'x2', 'x3', 'x4'] },
  },
  __printf_chk: {
    hdr: '<stdio.h>',
    proto: 'extern int __printf_chk(int, const char *, ...);',
    ret: 'x0',
    call: '(uint64)(int64_t)__printf_chk((int)x0, (const char *)(uintptr_t)x1)',
    regs: ['x0', 'x1'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 1, kind: 'printf', fn: '__printf_chk', retCast: '(uint64)(int64_t)', fixedPrefix: '(int)x0, (const char *)(uintptr_t)x1', fixedRegs: ['x0', 'x1'] },
  },
  __fprintf_chk: {
    hdr: '<stdio.h>',
    proto: 'extern int __fprintf_chk(FILE *, int, const char *, ...);',
    ret: 'x0',
    call: '(uint64)(int64_t)__fprintf_chk((FILE *)(uintptr_t)x0, (int)x1, (const char *)(uintptr_t)x2)',
    regs: ['x0', 'x1', 'x2'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 2, kind: 'printf', fn: '__fprintf_chk', retCast: '(uint64)(int64_t)', fixedPrefix: '(FILE *)(uintptr_t)x0, (int)x1, (const char *)(uintptr_t)x2', fixedRegs: ['x0', 'x1', 'x2'] },
  },
  pow: { hdr: '<math.h>', ret: 'd0', call: 'pow(d0, d1)', regs: ['d0', 'd1'] },
  sqrt: { hdr: '<math.h>', ret: 'd0', call: 'sqrt(d0)', regs: ['d0'] },
  sqrtf: { hdr: '<math.h>', ret: 'd0', call: '(double)sqrtf((float)d0)', regs: ['d0'] },
  fabs: { hdr: '<math.h>', ret: 'd0', call: 'fabs(d0)', regs: ['d0'] },
  fabsf: { hdr: '<math.h>', ret: 'd0', call: '(double)fabsf((float)d0)', regs: ['d0'] },
  floor: { hdr: '<math.h>', ret: 'd0', call: 'floor(d0)', regs: ['d0'] },
  ceil: { hdr: '<math.h>', ret: 'd0', call: 'ceil(d0)', regs: ['d0'] },
  round: { hdr: '<math.h>', ret: 'd0', call: 'round(d0)', regs: ['d0'] },
  roundf: { hdr: '<math.h>', ret: 'd0', call: '(double)roundf((float)d0)', regs: ['d0'] },
  floorf: { hdr: '<math.h>', ret: 'd0', call: '(double)floorf((float)d0)', regs: ['d0'] },
  ceilf: { hdr: '<math.h>', ret: 'd0', call: '(double)ceilf((float)d0)', regs: ['d0'] },
  truncf: { hdr: '<math.h>', ret: 'd0', call: '(double)truncf((float)d0)', regs: ['d0'] },
  fmod: { hdr: '<math.h>', ret: 'd0', call: 'fmod(d0, d1)', regs: ['d0', 'd1'] },
  sin: { hdr: '<math.h>', ret: 'd0', call: 'sin(d0)', regs: ['d0'] },
  cos: { hdr: '<math.h>', ret: 'd0', call: 'cos(d0)', regs: ['d0'] },
  tan: { hdr: '<math.h>', ret: 'd0', call: 'tan(d0)', regs: ['d0'] },
  asin: { hdr: '<math.h>', ret: 'd0', call: 'asin(d0)', regs: ['d0'] },
  acos: { hdr: '<math.h>', ret: 'd0', call: 'acos(d0)', regs: ['d0'] },
  atan: { hdr: '<math.h>', ret: 'd0', call: 'atan(d0)', regs: ['d0'] },
  atan2: { hdr: '<math.h>', ret: 'd0', call: 'atan2(d0, d1)', regs: ['d0', 'd1'] },
  sinh: { hdr: '<math.h>', ret: 'd0', call: 'sinh(d0)', regs: ['d0'] },
  cosh: { hdr: '<math.h>', ret: 'd0', call: 'cosh(d0)', regs: ['d0'] },
  tanh: { hdr: '<math.h>', ret: 'd0', call: 'tanh(d0)', regs: ['d0'] },
  asinh: { hdr: '<math.h>', ret: 'd0', call: 'asinh(d0)', regs: ['d0'] },
  acosh: { hdr: '<math.h>', ret: 'd0', call: 'acosh(d0)', regs: ['d0'] },
  atanh: { hdr: '<math.h>', ret: 'd0', call: 'atanh(d0)', regs: ['d0'] },
  log: { hdr: '<math.h>', ret: 'd0', call: 'log(d0)', regs: ['d0'] },
  log2: { hdr: '<math.h>', ret: 'd0', call: 'log2(d0)', regs: ['d0'] },
  log10: { hdr: '<math.h>', ret: 'd0', call: 'log10(d0)', regs: ['d0'] },
  log1p: { hdr: '<math.h>', ret: 'd0', call: 'log1p(d0)', regs: ['d0'] },
  exp: { hdr: '<math.h>', ret: 'd0', call: 'exp(d0)', regs: ['d0'] },
  exp2: { hdr: '<math.h>', ret: 'd0', call: 'exp2(d0)', regs: ['d0'] },
  expm1: { hdr: '<math.h>', ret: 'd0', call: 'expm1(d0)', regs: ['d0'] },
  cbrt: { hdr: '<math.h>', ret: 'd0', call: 'cbrt(d0)', regs: ['d0'] },
  hypot: { hdr: '<math.h>', ret: 'd0', call: 'hypot(d0, d1)', regs: ['d0', 'd1'] },
  trunc: { hdr: '<math.h>', ret: 'd0', call: 'trunc(d0)', regs: ['d0'] },
  rint: { hdr: '<math.h>', ret: 'd0', call: 'rint(d0)', regs: ['d0'] },
  nearbyint: { hdr: '<math.h>', ret: 'd0', call: 'nearbyint(d0)', regs: ['d0'] },
  fmax: { hdr: '<math.h>', ret: 'd0', call: 'fmax(d0, d1)', regs: ['d0', 'd1'] },
  fmin: { hdr: '<math.h>', ret: 'd0', call: 'fmin(d0, d1)', regs: ['d0', 'd1'] },
  copysign: { hdr: '<math.h>', ret: 'd0', call: 'copysign(d0, d1)', regs: ['d0', 'd1'] },
  remainder: { hdr: '<math.h>', ret: 'd0', call: 'remainder(d0, d1)', regs: ['d0', 'd1'] },
  ldexp: { hdr: '<math.h>', ret: 'd0', call: 'ldexp(d0, (int)x0)', regs: ['d0', 'x0'] },
  fma: { hdr: '<math.h>', ret: 'd0', call: 'fma(d0, d1, d2)', regs: ['d0', 'd1', 'd2'] },
  erf: { hdr: '<math.h>', ret: 'd0', call: 'erf(d0)', regs: ['d0'] },
  erfc: { hdr: '<math.h>', ret: 'd0', call: 'erfc(d0)', regs: ['d0'] },
  tgamma: { hdr: '<math.h>', ret: 'd0', call: 'tgamma(d0)', regs: ['d0'] },
  lgamma: { hdr: '<math.h>', ret: 'd0', call: 'lgamma(d0)', regs: ['d0'] },
  lround: { hdr: '<math.h>', ret: 'x0', call: '(uint64)(int64_t)lround(d0)', regs: ['d0', 'x0'], needInt64: true },
  llround: { hdr: '<math.h>', ret: 'x0', call: '(uint64)(int64_t)llround(d0)', regs: ['d0', 'x0'], needInt64: true },
  sinf: { hdr: '<math.h>', ret: 'd0', call: '(double)sinf((float)d0)', regs: ['d0'] },
  cosf: { hdr: '<math.h>', ret: 'd0', call: '(double)cosf((float)d0)', regs: ['d0'] },
  tanf: { hdr: '<math.h>', ret: 'd0', call: '(double)tanf((float)d0)', regs: ['d0'] },
  asinf: { hdr: '<math.h>', ret: 'd0', call: '(double)asinf((float)d0)', regs: ['d0'] },
  acosf: { hdr: '<math.h>', ret: 'd0', call: '(double)acosf((float)d0)', regs: ['d0'] },
  atanf: { hdr: '<math.h>', ret: 'd0', call: '(double)atanf((float)d0)', regs: ['d0'] },
  atan2f: { hdr: '<math.h>', ret: 'd0', call: '(double)atan2f((float)d0, (float)d1)', regs: ['d0', 'd1'] },
  logf: { hdr: '<math.h>', ret: 'd0', call: '(double)logf((float)d0)', regs: ['d0'] },
  log2f: { hdr: '<math.h>', ret: 'd0', call: '(double)log2f((float)d0)', regs: ['d0'] },
  log10f: { hdr: '<math.h>', ret: 'd0', call: '(double)log10f((float)d0)', regs: ['d0'] },
  expf: { hdr: '<math.h>', ret: 'd0', call: '(double)expf((float)d0)', regs: ['d0'] },
  exp2f: { hdr: '<math.h>', ret: 'd0', call: '(double)exp2f((float)d0)', regs: ['d0'] },
  powf: { hdr: '<math.h>', ret: 'd0', call: '(double)powf((float)d0, (float)d1)', regs: ['d0', 'd1'] },
  fmodf: { hdr: '<math.h>', ret: 'd0', call: '(double)fmodf((float)d0, (float)d1)', regs: ['d0', 'd1'] },
  cbrtf: { hdr: '<math.h>', ret: 'd0', call: '(double)cbrtf((float)d0)', regs: ['d0'] },
  hypotf: { hdr: '<math.h>', ret: 'd0', call: '(double)hypotf((float)d0, (float)d1)', regs: ['d0', 'd1'] },
  fmaxf: { hdr: '<math.h>', ret: 'd0', call: '(double)fmaxf((float)d0, (float)d1)', regs: ['d0', 'd1'] },
  fminf: { hdr: '<math.h>', ret: 'd0', call: '(double)fminf((float)d0, (float)d1)', regs: ['d0', 'd1'] },
  copysignf: { hdr: '<math.h>', ret: 'd0', call: '(double)copysignf((float)d0, (float)d1)', regs: ['d0', 'd1'] },
  rintf: { hdr: '<math.h>', ret: 'd0', call: '(double)rintf((float)d0)', regs: ['d0'] },
  strndup: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strndup((const char *)(uintptr_t)x0, (size_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strnlen: { hdr: '<string.h>', ret: 'x0', call: '(uint64)strnlen((const char *)(uintptr_t)x0, (size_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strcspn: { hdr: '<string.h>', ret: 'x0', call: '(uint64)strcspn((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strspn: { hdr: '<string.h>', ret: 'x0', call: '(uint64)strspn((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strpbrk: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strpbrk((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strtok: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strtok((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  strtok_r: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)strtok_r((char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (char **)(uintptr_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  memchr: { hdr: '<string.h>', ret: 'x0', call: '(uint64)(uintptr_t)memchr((const void *)(uintptr_t)x0, (int)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  strcasecmp: { hdr: '<strings.h>', ret: 'x0', call: '(uint64)(int64_t)strcasecmp((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  strncasecmp: { hdr: '<strings.h>', ret: 'x0', call: '(uint64)(int64_t)strncasecmp((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  bzero: { hdr: '<strings.h>', ret: 'void', call: 'bzero((void *)(uintptr_t)x0, (size_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  regcomp: { hdr: '<regex.h>', ret: 'x0', call: '(uint64)(int64_t)regcomp((regex_t *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  regexec: { hdr: '<regex.h>', ret: 'x0', call: '(uint64)(int64_t)regexec((const regex_t *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (size_t)x2, (regmatch_t *)(uintptr_t)x3, (int)x4)', regs: ['x0', 'x1', 'x2', 'x3', 'x4'], needUintptr: true, needInt64: true },
  regfree: { hdr: '<regex.h>', ret: 'void', call: 'regfree((regex_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  regerror: { hdr: '<regex.h>', ret: 'x0', call: '(uint64)regerror((int)x0, (const regex_t *)(uintptr_t)x1, (char *)(uintptr_t)x2, (size_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true },
  strtoull: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)strtoull((const char *)(uintptr_t)x0, (char **)(uintptr_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  strtof: { hdr: '<stdlib.h>', ret: 'd0', call: '(double)strtof((const char *)(uintptr_t)x0, (char **)(uintptr_t)x1)', regs: ['x0', 'x1', 'd0'], needUintptr: true },
  atoll: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(int64_t)atoll((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  llabs: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(int64_t)llabs((long long)x0)', regs: ['x0'], needInt64: true },
  getenv: { hdr: '<stdlib.h>', ret: 'x0', call: '(uint64)(uintptr_t)getenv((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  isxdigit: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isxdigit((int)x0)', regs: ['x0'], needInt64: true },
  isprint: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isprint((int)x0)', regs: ['x0'], needInt64: true },
  isgraph: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isgraph((int)x0)', regs: ['x0'], needInt64: true },
  ispunct: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)ispunct((int)x0)', regs: ['x0'], needInt64: true },
  iscntrl: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)iscntrl((int)x0)', regs: ['x0'], needInt64: true },
  isblank: { hdr: '<ctype.h>', ret: 'x0', call: '(uint64)(int64_t)isblank((int)x0)', regs: ['x0'], needInt64: true },
  rewind: { hdr: '<stdio.h>', ret: 'void', call: 'rewind((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  clearerr: { hdr: '<stdio.h>', ret: 'void', call: 'clearerr((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true },
  feof: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)feof((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  ferror: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)ferror((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  fgetc: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fgetc((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  getc: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)getc((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  __uflow: { hdr: '<stdio.h>', proto: 'extern int __uflow(FILE *);', ret: 'x0', call: '(uint64)(int64_t)__uflow((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  ungetc: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)ungetc((int)x0, (FILE *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  remove: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)remove((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  rename: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)rename((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  unlink: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)unlink((const char *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  // Additional POSIX <stdio.h>
  fileno: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fileno((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  fdopen: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(uintptr_t)fdopen((int)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  popen: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(uintptr_t)popen((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  pclose: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)pclose((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  freopen: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(uintptr_t)freopen((const char *)(uintptr_t)x0, (const char *)(uintptr_t)x1, (FILE *)(uintptr_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  fseeko: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)fseeko((FILE *)(uintptr_t)x0, (off_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  ftello: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)ftello((FILE *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  tmpfile: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(uintptr_t)tmpfile()', regs: ['x0'], needUintptr: true },
  setbuf: { hdr: '<stdio.h>', ret: 'void', call: 'setbuf((FILE *)(uintptr_t)x0, (char *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  setvbuf: { hdr: '<stdio.h>', ret: 'x0', call: '(uint64)(int64_t)setvbuf((FILE *)(uintptr_t)x0, (char *)(uintptr_t)x1, (int)x2, (size_t)x3)', regs: ['x0', 'x1', 'x2', 'x3'], needUintptr: true, needInt64: true },
  // Additional POSIX <strings.h>, <unistd.h>, <sys/*>, <pthread.h>, <signal.h>, <errno.h>
  bcopy: { hdr: '<strings.h>', ret: 'void', call: 'bcopy((const void *)(uintptr_t)x0, (void *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  close: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)close((int)x0)', regs: ['x0'], needInt64: true },
  read: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)read((int)x0, (void *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  write: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)write((int)x0, (const void *)(uintptr_t)x1, (size_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  lseek: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)lseek((int)x0, (off_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needInt64: true },
  access: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)access((const char *)(uintptr_t)x0, (int)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  isatty: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)isatty((int)x0)', regs: ['x0'], needInt64: true },
  sleep: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)sleep((unsigned int)x0)', regs: ['x0'] },
  usleep: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)usleep((unsigned int)x0)', regs: ['x0'], needInt64: true },
  alarm: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)alarm((unsigned int)x0)', regs: ['x0'] },
  getpid: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)getpid()', regs: ['x0'], needInt64: true },
  fork: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)fork()', regs: ['x0'], needInt64: true },
  pipe: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)pipe((int *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  dup: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)dup((int)x0)', regs: ['x0'], needInt64: true },
  dup2: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)dup2((int)x0, (int)x1)', regs: ['x0', 'x1'], needInt64: true },
  sysconf: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)sysconf((int)x0)', regs: ['x0'], needInt64: true },
  execvp: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)execvp((const char *)(uintptr_t)x0, (char *const *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  wait: { hdr: '<sys/wait.h>', ret: 'x0', call: '(uint64)(int64_t)wait((int *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  waitpid: { hdr: '<sys/wait.h>', ret: 'x0', call: '(uint64)(int64_t)waitpid((pid_t)x0, (int *)(uintptr_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  mmap: { hdr: '<sys/mman.h>', ret: 'x0', call: '(uint64)(uintptr_t)mmap((void *)(uintptr_t)x0, (size_t)x1, (int)x2, (int)x3, (int)x4, (off_t)x5)', regs: ['x0', 'x1', 'x2', 'x3', 'x4', 'x5'], needUintptr: true },
  munmap: { hdr: '<sys/mman.h>', ret: 'x0', call: '(uint64)(int64_t)munmap((void *)(uintptr_t)x0, (size_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  mprotect: { hdr: '<sys/mman.h>', ret: 'x0', call: '(uint64)(int64_t)mprotect((void *)(uintptr_t)x0, (size_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  socket: { hdr: '<sys/socket.h>', ret: 'x0', call: '(uint64)(int64_t)socket((int)x0, (int)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needInt64: true },
  bind: { hdr: '<sys/socket.h>', ret: 'x0', call: '(uint64)(int64_t)bind((int)x0, (const struct sockaddr *)(uintptr_t)x1, (socklen_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  listen: { hdr: '<sys/socket.h>', ret: 'x0', call: '(uint64)(int64_t)listen((int)x0, (int)x1)', regs: ['x0', 'x1'], needInt64: true },
  setsockopt: { hdr: '<sys/socket.h>', ret: 'x0', call: '(uint64)(int64_t)setsockopt((int)x0, (int)x1, (int)x2, (const void *)(uintptr_t)x3, (socklen_t)x4)', regs: ['x0', 'x1', 'x2', 'x3', 'x4'], needUintptr: true, needInt64: true },
  htons: { hdr: '<arpa/inet.h>', ret: 'x0', call: '(uint64)htons((uint16_t)x0)', regs: ['x0'] },
  htonl: { hdr: '<arpa/inet.h>', ret: 'x0', call: '(uint64)htonl((uint32_t)x0)', regs: ['x0'] },
  ntohs: { hdr: '<arpa/inet.h>', ret: 'x0', call: '(uint64)ntohs((uint16_t)x0)', regs: ['x0'] },
  ntohl: { hdr: '<arpa/inet.h>', ret: 'x0', call: '(uint64)ntohl((uint32_t)x0)', regs: ['x0'] },
  pthread_cancel: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_cancel((pthread_t)x0)', regs: ['x0'], needInt64: true },
  pthread_cond_wait: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_cond_wait((pthread_cond_t *)(uintptr_t)x0, (pthread_mutex_t *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  pthread_cond_signal: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_cond_signal((pthread_cond_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  __errno_location: { hdr: '<errno.h>', ret: 'x0', call: '(uint64)(uintptr_t)__errno_location()', regs: ['x0'], needUintptr: true },
  raise: { hdr: '<signal.h>', ret: 'x0', call: '(uint64)(int64_t)raise((int)x0)', regs: ['x0'], needInt64: true },
  signal: { hdr: '<signal.h>', ret: 'x0', call: '(uint64)(uintptr_t)signal((int)x0, (void (*)(int))(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true },
  stat: { hdr: '<sys/stat.h>', ret: 'x0', call: '(uint64)(int64_t)stat((const char *)(uintptr_t)x0, (struct stat *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  fstat: { hdr: '<sys/stat.h>', ret: 'x0', call: '(uint64)(int64_t)fstat((int)x0, (struct stat *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  ftok: { hdr: '<sys/ipc.h>', ret: 'x0', call: '(uint64)(int64_t)ftok((const char *)(uintptr_t)x0, (int)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  shmget: { hdr: '<sys/shm.h>', ret: 'x0', call: '(uint64)(int64_t)shmget((key_t)x0, (size_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needInt64: true },
  shmat: { hdr: '<sys/shm.h>', ret: 'x0', call: '(uint64)(uintptr_t)shmat((int)x0, (const void *)(uintptr_t)x1, (int)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true },
  shmdt: { hdr: '<sys/shm.h>', ret: 'x0', call: '(uint64)(int64_t)shmdt((const void *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  shmctl: { hdr: '<sys/shm.h>', ret: 'x0', call: '(uint64)(int64_t)shmctl((int)x0, (int)x1, (struct shmid_ds *)(uintptr_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
  cabs: { hdr: '<complex.h>', ret: 'd0', call: 'cabs(d0 + d1 * _Complex_I)', regs: ['d0', 'd1'] },
  cabsf: { hdr: '<complex.h>', ret: 'd0', call: '(double)cabsf((float)d0 + (float)d1 * _Complex_I)', regs: ['d0', 'd1'] },
  carg: { hdr: '<complex.h>', ret: 'd0', call: 'carg(d0 + d1 * _Complex_I)', regs: ['d0', 'd1'] },
  cargf: { hdr: '<complex.h>', ret: 'd0', call: '(double)cargf((float)d0 + (float)d1 * _Complex_I)', regs: ['d0', 'd1'] },
  creal: { hdr: '<complex.h>', ret: 'd0', call: 'creal(d0 + d1 * _Complex_I)', regs: ['d0', 'd1'] },
  crealf: { hdr: '<complex.h>', ret: 'd0', call: '(double)crealf((float)d0 + (float)d1 * _Complex_I)', regs: ['d0', 'd1'] },
  cimag: { hdr: '<complex.h>', ret: 'd0', call: 'cimag(d0 + d1 * _Complex_I)', regs: ['d0', 'd1'] },
  cimagf: { hdr: '<complex.h>', ret: 'd0', call: '(double)cimagf((float)d0 + (float)d1 * _Complex_I)', regs: ['d0', 'd1'] },
  dprintf: {
    hdr: '<stdio.h>',
    ret: 'x0',
    call: '(uint64)(int64_t)dprintf((int)x0, (const char *)(uintptr_t)x1)',
    regs: ['x0', 'x1'],
    needUintptr: true,
    needInt64: true,
    varargs: { fmtRegIndex: 1, kind: 'printf', fn: 'dprintf', retCast: '(uint64)(int64_t)', fixedPrefix: '(int)x0, (const char *)(uintptr_t)x1', fixedRegs: ['x0', 'x1'] },
  },
  pthread_mutex_init: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_mutex_init((pthread_mutex_t *)(uintptr_t)x0, (const pthread_mutexattr_t *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  pthread_mutex_destroy: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_mutex_destroy((pthread_mutex_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  pthread_cond_init: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_cond_init((pthread_cond_t *)(uintptr_t)x0, (const pthread_condattr_t *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  pthread_cond_broadcast: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_cond_broadcast((pthread_cond_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  pthread_cond_destroy: { hdr: '<pthread.h>', ret: 'x0', call: '(uint64)(int64_t)pthread_cond_destroy((pthread_cond_t *)(uintptr_t)x0)', regs: ['x0'], needUintptr: true, needInt64: true },
  getppid: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)getppid()', regs: ['x0'], needInt64: true },
  getuid: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)getuid()', regs: ['x0'], needInt64: true },
  geteuid: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)geteuid()', regs: ['x0'], needInt64: true },
  getgid: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)getgid()', regs: ['x0'], needInt64: true },
  getegid: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)getegid()', regs: ['x0'], needInt64: true },
  execv: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)execv((const char *)(uintptr_t)x0, (char * const *)(uintptr_t)x1)', regs: ['x0', 'x1'], needUintptr: true, needInt64: true },
  execve: { hdr: '<unistd.h>', ret: 'x0', call: '(uint64)(int64_t)execve((const char *)(uintptr_t)x0, (char * const *)(uintptr_t)x1, (char * const *)(uintptr_t)x2)', regs: ['x0', 'x1', 'x2'], needUintptr: true, needInt64: true },
};

const WASM_LIBC_ALIASES = {
  __isoc99_scanf: 'scanf',
  __isoc99_sscanf: 'sscanf',
  __isoc99_fscanf: 'fscanf',
  __isoc23_scanf: 'scanf',
  __isoc23_sscanf: 'sscanf',
  __isoc23_fscanf: 'fscanf',
  __isoc23_strtol: 'strtol',
  __isoc23_strtoul: 'strtoul',
  __isoc23_strtoll: 'strtoll',
  __isoc23_strtoull: 'strtoull',
};

function normalizeLibcSymbolName(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let name = raw.trim();
  const at = name.indexOf('@');
  if (at > 0) name = name.slice(0, at);
  if (WASM_LIBC_ALIASES[name]) name = WASM_LIBC_ALIASES[name];
  if (WASM_GENERAL_LIBC_SPECS[name]) return name;
  if (name.startsWith('_') && WASM_GENERAL_LIBC_SPECS[name.slice(1)]) {
    return name.slice(1);
  }
  return null;
}

const C_RESERVED_IDENTIFIERS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while', '_Alignas',
  '_Alignof', '_Atomic', '_Bool', '_Complex', '_Generic', '_Imaginary', '_Noreturn',
  '_Static_assert', '_Thread_local', 'bool', 'true', 'false', 'NULL',
  'uint64', 'int64', 'uint32', 'int32', 'uint16', 'int16', 'uint8', 'int8',
  'uint64_t', 'int64_t', 'uint32_t', 'int32_t', 'uint16_t', 'int16_t', 'uint8_t', 'int8_t',
  'uintptr_t', 'intptr_t', 'size_t', 'ssize_t', 'uint128', 'vector128', 'id', 'sp',
]);

export const STANDARD_C_POSIX_DECLARED = new Set([
  ...STANDARD_C_LIBRARY_HEADERS.keys(),
  ...STANDARD_POSIX_LIBRARY_HEADERS.keys(),
  ...Object.entries(WASM_GENERAL_LIBC_SPECS)
    .filter(([, spec]) => spec && spec.hdr && !spec.proto)
    .map(([name]) => name),
  'memchr', 'memrchr', 'strtok', 'strtok_r', 'strndup', 'strdup', 'strnlen', 'strcspn', 'strspn', 'strpbrk',
  'strcasecmp', 'strncasecmp', 'bzero', 'strerror', 'stpncpy',
  'open', 'read', 'write', 'close', 'lseek', 'stat', 'fstat', 'unlink', 'sleep', 'usleep', 'getpid',
  'tan', 'sin', 'cos', 'log', 'log2', 'log10', 'log1p', 'exp', 'exp2', 'expm1',
  'atan', 'atan2', 'asin', 'acos', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh',
  'pow', 'sqrt', 'cbrt', 'hypot', 'fabs', 'floor', 'ceil', 'round', 'trunc', 'rint', 'nearbyint',
  'fmod', 'fmax', 'fmin', 'copysign', 'remainder', 'ldexp', 'frexp', 'modf', 'fma', 'erf', 'erfc', 'tgamma', 'lgamma',
  'lround', 'llround', 'scalbn',
  'regcomp', 'regexec', 'regfree', 'regerror',
  'qsort', 'qsort_r', 'bsearch', 'exit', '_exit', '_Exit', 'quick_exit', 'abort', 'system', 'getenv', 'setenv', 'unsetenv',
  'signal', 'raise', 'setjmp', 'longjmp', 'siglongjmp',
  'isalpha', 'isdigit', 'isspace', 'isalnum', 'isupper', 'islower', 'isxdigit', 'isprint', 'isgraph', 'ispunct', 'iscntrl', 'isblank',
  'toupper', 'tolower',
  'atoi', 'atol', 'atoll', 'atof', 'strtol', 'strtoul', 'strtoll', 'strtoull', 'strtod', 'strtof', 'strtold',
  'abs', 'labs', 'llabs', 'div', 'ldiv', 'lldiv', 'rand', 'srand',
  'malloc', 'free', 'calloc', 'realloc', 'aligned_alloc', 'posix_memalign',
  'memcpy', 'memmove', 'memset', 'memcmp',
  'strlen', 'strcmp', 'strncmp', 'strcpy', 'strncpy', 'stpcpy', 'strcat', 'strncat', 'strchr', 'strrchr', 'strstr',
  'printf', 'fprintf', 'sprintf', 'snprintf', 'vprintf', 'vfprintf', 'vsprintf', 'vsnprintf',
  'scanf', 'fscanf', 'sscanf', 'puts', 'putchar', 'fputs', 'fputc', 'fgets', 'fgetc', 'getc', 'putc', 'getchar', 'ungetc',
  'fopen', 'fclose', 'fflush', 'fseek', 'ftell', 'rewind', 'clearerr', 'feof', 'ferror', 'fread', 'fwrite', 'perror', 'setbuf', 'setvbuf',
  'remove', 'rename', 'tmpfile', 'getline', 'getdelim',
  'time', 'clock', 'difftime', 'mktime', 'strftime', 'localtime', 'gmtime',
  'pthread_create', 'pthread_join', 'pthread_mutex_lock', 'pthread_mutex_unlock', 'pthread_mutex_init', 'pthread_mutex_destroy',
  // <complex.h>
  'cabs', 'cabsf', 'cabsl', 'carg', 'cargf', 'cargl',
  'creal', 'crealf', 'creall', 'cimag', 'cimagf', 'cimagl',
  'conj', 'conjf', 'conjl', 'cproj', 'cprojf', 'cprojl',
  'csqrt', 'csqrtf', 'csqrtl', 'cexp', 'cexpf', 'cexpl',
  'clog', 'clogf', 'clogl', 'cpow', 'cpowf', 'cpowl',
  'csin', 'csinf', 'csinl', 'ccos', 'ccosf', 'ccosl', 'ctan', 'ctanf', 'ctanl',
  'cacos', 'cacosh', 'casin', 'casinh', 'catan', 'catanh', 'ccosh', 'csinh', 'ctanh',
  'cacosf', 'cacoshf', 'casinf', 'casinhf', 'catanf', 'catanhf', 'ccoshf', 'csinhf', 'ctanhf',
  'cacosl', 'cacoshl', 'casinl', 'casinhl', 'catanl', 'catanhl', 'ccoshl', 'csinhl', 'ctanhl',
  // <netdb.h>
  'gethostbyname', 'gethostbyaddr', 'getaddrinfo', 'freeaddrinfo',
  'gai_strerror', 'getservbyname', 'getprotobyname',
  // <arpa/inet.h>
  'inet_addr', 'inet_ntoa', 'inet_pton', 'inet_ntop',
  'htons', 'htonl', 'ntohs', 'ntohl',
  // <sys/socket.h>
  'socket', 'bind', 'listen', 'accept', 'connect',
  'send', 'recv', 'sendto', 'recvfrom',
  'setsockopt', 'getsockopt', 'shutdown',
  // <unistd.h> (additional POSIX functions)
  'access', 'isatty', 'getopt', 'fork', 'execvp', 'pipe', 'dup', 'dup2',
]);

export const STANDARD_C_VOID_RETURN_FUNCS = new Set([
  ...Object.entries(WASM_GENERAL_LIBC_SPECS)
    .filter(([, spec]) => spec && spec.ret === 'void')
    .map(([name]) => name),
  '_Exit', 'quick_exit', 'qsort_r', 'srandom', 'setbuf', 'longjmp', 'siglongjmp',
  'tzset', 'openlog', 'closelog', 'syslog', 'assert', '__assert_fail', '__stack_chk_fail',
  'freeaddrinfo',
]);

function sanitizeCallSymbolName(raw, hex, usedNames) {
  if (typeof raw !== 'string') return null;
  let name = raw.trim();
  if (!name) return null;
  const at = name.indexOf('@');
  if (at > 0) name = name.slice(0, at);
  // Strip C++ parameter signature suffix if demangled name was provided
  const paren = name.indexOf('(');
  if (paren > 0) name = name.slice(0, paren).trim();
  name = name.replace(/[^A-Za-z0-9_]/g, '_');
  if (!name || /^_+$/.test(name)) return null;
  if (/^[0-9]/.test(name)) name = `fn_${name}`;
  if (C_RESERVED_IDENTIFIERS.has(name) || usedNames.has(name)) {
    const candidate = `${name}_fn`;
    name = (C_RESERVED_IDENTIFIERS.has(candidate) || usedNames.has(candidate))
      ? `${name}_${hex}`
      : candidate;
  }
  usedNames.add(name);
  return name;
}

const ELF64_SYMBOL_CACHE = new WeakMap();
const MAX_INLINE_HELPER_WORDS = 64;
const MAX_INLINE_HELPER_LINES_PER_CALLER = 120;
const MAX_CACHED_HELPERS_PER_BINARY = 512;
const MAX_CACHED_ARGREGS_PER_BINARY = 2048;
const CALLEE_HELPER_CACHE = new WeakMap();
const CALLEE_ARGREG_CACHE = new WeakMap();
const NO_SYMBOL_FOR_CACHE_KEY = Object.freeze({});

function getCalleeHelperCache(fileBytes, symbolFor) {
  if (!(fileBytes instanceof Uint8Array)) return null;
  let bySym = CALLEE_HELPER_CACHE.get(fileBytes);
  if (!bySym) {
    bySym = new WeakMap();
    CALLEE_HELPER_CACHE.set(fileBytes, bySym);
  }
  const symKey = typeof symbolFor === 'function' ? symbolFor : NO_SYMBOL_FOR_CACHE_KEY;
  let map = bySym.get(symKey);
  if (!map) {
    map = new Map();
    bySym.set(symKey, map);
  }
  return map;
}

function getCalleeArgRegCache(fileBytes) {
  if (!(fileBytes instanceof Uint8Array)) return null;
  let map = CALLEE_ARGREG_CACHE.get(fileBytes);
  if (!map) {
    map = new Map();
    CALLEE_ARGREG_CACHE.set(fileBytes, map);
  }
  return map;
}

function setBoundedCacheEntry(map, key, value, maxSize) {
  if (!map) return;
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function usableElfSymbolName(name) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
    !/^sub_[0-9A-Fa-f]+$/.test(name) && !/^global_[0-9A-Fa-f]+$/.test(name) &&
    !name.startsWith('__') && !name.startsWith('_GLOBAL_') && !C_RESERVED_IDENTIFIERS.has(name);
}

// REG-ELF-LOADER-TABLES (wasm-ir-v2-unk-globals.test.mjs). The loader can
// still overwrite a word after the section headers are stripped. Resolve
// every dynamic pointer through one file-backed LOAD, including PT_DYNAMIC
// itself. A null result means the set of writes cannot be bounded.
function elf64DynamicRelocations(fileBytes, dv) {
  const count = dv.getUint16(56, true);
  if (count === 0xffff) return null; // PN_XNUM extended program-header count
  if (!count) return [];
  const u64 = p => dv.getBigUint64(p, true);
  const ph = Number(u64(32)), stride = dv.getUint16(54, true);
  if (ph < 64 || stride !== 56 || ph + count * stride > fileBytes.length) return null;
  let dynamic = 0;
  for (let i = 0; i < count; i++) {
    const p = ph + i * stride;
    if (dv.getUint32(p, true) !== 2) continue;
    if (dynamic) return null;
    dynamic = p;
  }
  if (!dynamic) return [];

  const loads = parseElf64LoadSegments(fileBytes);
  const limit = 1n << 64n;
  const fileSize = BigInt(fileBytes.length);
  for (const s of loads) {
    if (s.filesz > s.memsz || s.offset + s.filesz > fileSize || s.vaddr + s.memsz > limit ||
        (s.align > 1n && ((s.align & (s.align - 1n)) || s.vaddr % s.align !== s.offset % s.align))) return null;
  }
  function mapped(addr, size) {
    if (addr === undefined || !size || addr + size > limit) return null;
    let offset = null;
    for (const s of loads) {
      if (s.vaddr >= addr + size || s.vaddr + s.memsz <= addr) continue;
      if (offset !== null || addr < s.vaddr || addr + size > s.vaddr + s.filesz) return null;
      offset = s.offset + addr - s.vaddr;
    }
    return offset;
  }
  const offset = u64(dynamic + 8), addr = u64(dynamic + 16), size = u64(dynamic + 32), mem = u64(dynamic + 40);
  if (size % 16n || size > mem || addr + mem > limit || mapped(addr, size) !== offset) return null;
  const tags = new Map();
  let ended = false;
  for (let p = Number(offset); p < Number(offset + size); p += 16) {
    const tag = Number(u64(p));
    if (!tag) { ended = true; break; }
    // Android packed REL/RELA and old RELR, AUTH_RELR, GNU conflict
    // records and move tables have no ordinary ELF64 relocation stride.
    if ((tag >= 0x6000000f && tag <= 0x60000012) || (tag >= 0x6fffe000 && tag <= 0x6fffe003) ||
        (tag >= 0x70000011 && tag <= 0x70000013) ||
        [0x6ffffdf6, 0x6ffffef8, 0x6ffffdfa, 0x6ffffdfb, 0x6ffffefe].includes(tag)) return null;
    if (![2,4,5,6,7,8,9,10,11,17,18,19,20,23,35,36,37,39,0x6ffffff9,0x6ffffffa].includes(tag)) continue;
    if (tags.has(tag)) return null;
    tags.set(tag, u64(p + 8));
  }
  if (!ended) return null;
  const tables = [];
  const tableSpans = [[addr, size]];
  // Only look up the symbols actually used by relocation entries.
  const sym = tags.get(6), str = tags.get(5), strSize = tags.get(10);
  const strOff = mapped(str, strSize);
  if ((tags.has(11) && tags.get(11) !== 24n) ||
      (tags.has(6) && mapped(sym, 24n) === null) ||
      ((tags.has(5) || tags.has(10)) && strOff === null)) return null;
  if (str !== undefined && strSize) tableSpans.push([str, strSize]);
  // Bound sectionless DT_SYMTAB symbol lookups via DT_SYMTABSZ and/or DT_HASH.
  let symSizeCount = null, hashCount = null;
  const symtabsz = tags.get(39);
  if (symtabsz !== undefined) {
    if (sym === undefined || !symtabsz || symtabsz % 24n || mapped(sym, symtabsz) === null) return null;
    symSizeCount = symtabsz / 24n;
  }
  const hash = tags.get(4);
  if (hash !== undefined) {
    const hashHdr = mapped(hash, 8n);
    if (hashHdr === null) return null;
    const nbucket = BigInt(dv.getUint32(Number(hashHdr), true));
    const nchain = BigInt(dv.getUint32(Number(hashHdr) + 4, true));
    const hashSize = 8n + (nbucket + nchain) * 4n;
    if (mapped(hash, hashSize) === null) return null;
    if (sym !== undefined && (!nchain || mapped(sym, nchain * 24n) === null)) return null;
    tableSpans.push([hash, hashSize]);
    hashCount = nchain;
  }
  if (symSizeCount !== null && hashCount !== null && symSizeCount !== hashCount) return null;
  const symCount = sym === undefined ? null : (symSizeCount ?? hashCount);
  const hasSymOverlap = count => {
    const symEnd = sym + count * 24n;
    return symEnd > limit || tableSpans.some(([s, n]) => n && sym < s + n && s < symEnd);
  };
  const makeSymbolAt = bound => index => {
    if (sym === undefined || bound === null || !index || tags.get(11) !== 24n ||
        BigInt(index) >= bound) return null;
    const end = BigInt(index + 1) * 24n;
    const base = mapped(sym, end);
    return base === null ? null : Number(base) + index * 24;
  };
  const symbolAt = makeSymbolAt(symCount);
  const sectionSymAt = (sym === undefined || symCount !== null || tags.get(11) !== 24n) ? null : symSec => {
    const bound = symSec.size / 24n;
    if (!bound || mapped(sym, symSec.size) !== symSec.offset || hasSymOverlap(bound)) return null;
    return makeSymbolAt(bound);
  };
  function addTable(type, addressTag, sizeTag, width, relativeCount = 0n) {
    const addr = tags.get(addressTag), bytes = tags.get(sizeTag);
    if (addr === undefined || bytes === undefined || bytes % width || relativeCount > bytes / width) return false;
    if (!bytes) return true;
    const base = mapped(addr, bytes);
    if (base === null || base < 64n) return false;
    tableSpans.push([addr, bytes]);
    tables.push({type, offset:base, size:bytes, entsize:Number(width), symbolAt, sectionSymAt,
      relativeCount:Number(relativeCount), strOff:Number(strOff), strSize:Number(strSize ?? 0n)});
    return true;
  }
  // DT_RELA, DT_REL and DT_RELR. A PLT-only image can also advertise
  // REL(A)ENT without a non-PLT table.
  for (const [type, addr, bytes, ent, width, countTag] of [
    [4,7,8,9,24n,0x6ffffff9], [9,17,18,19,16n,0x6ffffffa], [19,36,35,37,8n,0],
  ]) {
    if (tags.has(ent) && tags.get(ent) !== width) return null;
    if (!tags.has(addr) && !tags.has(bytes) && !tags.has(countTag)) {
      if (tags.has(ent) && tags.get(20) !== BigInt(addr)) return null;
      continue;
    }
    if (!tags.has(ent) || !addTable(type, addr, bytes, width, tags.get(countTag))) return null;
  }
  if (tags.has(23) || tags.has(2) || tags.has(20)) {
    const kind = tags.get(20);
    if (kind !== 7n && kind !== 17n) return null;
    if (!addTable(kind === 7n ? 4 : 9, 23, 2, kind === 7n ? 24n : 16n)) return null;
  }
  if (sym !== undefined && symCount !== null && hasSymOverlap(symCount)) return null;
  return tables;
}

// REG-ELF-WRITE-SPAN / REG-ELF-FOREIGN-RELOC (ir-v2-elf-relocation.test.mjs).
// Even a relocation without a usable name has a loader write footprint.
// Only the original section-only fixture format lacks an ELF machine ID.
function readElf64Relocations(fileBytes, dv, secs, readElfStr, x86Filter, options) {
  const type = dv.getUint16(16, true), machine = dv.getUint16(18, true);
  const linked = type === 2 || type === 3;
  const targetMachine = !type && !machine && !dv.getUint16(56, true) ? 183 : machine;
  const dynamic = elf64DynamicRelocations(fileBytes, dv);
  const fileSize = BigInt(fileBytes.length);
  const shoff = dv.getBigUint64(40, true), shentsize = dv.getUint16(58, true), shnum = dv.getUint16(60, true);
  // ELF64 gABI SHN_XINDEX: when e_shnum == 0 and e_shoff > 0, fail closed on
  // invalid e_shentsize, truncated/past-EOF shdr[0] (except shoff == fileSize
  // with valid shentsize), or non-zero shdr[0].sh_size (extended section count).
  const extendedSections = !shnum && shoff > 0n && (
    shentsize < 64 ||
    (shoff !== fileSize && shoff + BigInt(shentsize) > fileSize) ||
    (shoff + BigInt(shentsize) <= fileSize && dv.getBigUint64(Number(shoff) + 32, true) > 0n)
  );
  if (!dynamic || secs.length !== shnum || extendedSections) return null;
  const tables = [...dynamic];
  for (const sec of secs) {
    if ([0x60000001,0x60000002,0x6fffff00,0x70000004].includes(sec.type)) return null;
    if (![4,9,19].includes(sec.type)) continue;
    // REG-ELF-EMIT-RELOCS (wasm-ir-v2-unk-globals.test.mjs). PREL32 in
    // --emit-relocs .rela.rodata was resolved by the linker. PT_DYNAMIC
    // independently selects runtime bytes even if section flags disagree.
    if (linked && !(sec.flags & 2n)) continue;
    const width = sec.type === 4 ? 24 : sec.type === 9 ? 16 : 8;
    if (sec.entsize !== width || sec.size % BigInt(width) || sec.offset + sec.size > fileSize ||
        (sec.size && sec.offset < 64n)) return null;
    // Usually both views describe the same bytes. The loader's symbol
    // table takes precedence and each RELATIVE gets just one constructor.
    // If a section-backed ELF has no DT_HASH/DT_SYMTABSZ bound, accept the
    // matching SHT_DYNSYM only when it maps identically to DT_SYMTAB.
    let matchedDynamic = false;
    for (const t of dynamic) {
      if (t.offset !== sec.offset || t.size !== sec.size || t.type !== sec.type) continue;
      matchedDynamic = true;
      if (t.sectionSymAt) {
        const sym = secs[sec.link];
        if (sym?.type === 11 && sym.entsize === 24 && sym.size && sym.size % 24n === 0n &&
            sym.offset + sym.size <= fileSize) {
          const bounded = t.sectionSymAt(sym);
          if (bounded) t.symbolAt = bounded;
        }
      }
    }
    if (matchedDynamic) continue;
    const sym = secs[sec.link], str = secs[sym?.link];
    const symbolAt = index => {
      if (!index || !sym || ![2,11].includes(sym.type) || sym.entsize !== 24 || sym.size % 24n ||
          sym.offset + sym.size > fileSize || BigInt(index + 1) * 24n > sym.size) return null;
      return Number(sym.offset) + index * 24;
    };
    const strings = str?.type === 3 && str.offset + str.size <= fileSize;
    tables.push({...sec, symbolAt, strOff:strings ? Number(str.offset) : 0, strSize:strings ? Number(str.size) : 0});
  }

  return scanElf64Relocations(dv, tables, targetMachine, readElfStr, x86Filter, options);
}

function scanElf64Relocations(dv, tables, targetMachine, readElfStr, x86Filter, options) {
  const relativeRelocs = [], symbolRelocs = new Map(), relocationConflicts = [];
  if (!tables.some(t => t.size)) return {relativeRelocs, symbolRelocs, relocationConflicts};
  // #10321: gathering only referenced records keeps a 50k-entry .symtab
  // outside scratch (REG-ELF-RELOC-REFRESH). The engine owns all relocation
  // decisions, including RELR expansion, prefix validation and COPY widths.
  // REG-ELF-GOT-LOADER: explicit JS mode has disabled the entire extent
  // request. Leave it to irV2UnkExtents to report that public failure.
  if (getEngineMode(options) === 'js') return null;
  const domain = 'elf_relocation_spans';
  const ex = getHexEngineExportsSafe();
  const chunkSize = 1024;
  let bytes = 0;
  for (const t of tables) {
    // An alternating 63-bit RELR bitmap yields at most 32 disjoint runs.
    const capacity = Math.min(chunkSize, Number(t.size) / t.entsize);
    bytes = Math.max(bytes, 24 + capacity * (32 + 16 * (t.type === 19 ? 32 : 1)));
  }
  function scan(ptr) {
    if (!ptr) return null;
    const packet = new DataView(ex.memory.buffer, ptr, bytes);
    for (const table of tables) {
      const {type, offset, size, entsize, symbolAt, strOff, strSize} = table;
      const total = Number(size) / entsize;
      packet.setUint32(0, type, true);
      packet.setUint32(8, 0, true);
      packet.setUint32(12, 0, true);
      packet.setBigUint64(16, 0n, true);
      for (let first = 0; first < total; first += chunkSize) {
        const n = Math.min(chunkSize, total - first);
        const prefix = Math.min(n, Math.max(0, (table.relativeCount ?? 0) - first));
        packet.setUint32(4, prefix, true);
        const base = Number(offset) + first * entsize;
        for (let i = 0; i < n; ++i) {
          const p = base + i * entsize, row = 24 + i * 32;
          const start = dv.getBigUint64(p, true);
          const skip = type !== 19 && x86Filter && !x86Filter.ripTargets.has(start);
          const info = type === 19 ? 0n : dv.getBigUint64(p + 8, true);
          const entry = skip || info < 0x100000000n ? null : symbolAt(Number(info >> 32n));
          packet.setBigUint64(row, start, true);
          packet.setBigUint64(row + 8, info, true);
          packet.setBigUint64(row + 16, entry === null ? 0n : dv.getBigUint64(entry + 16, true), true);
          packet.setUint32(row + 24, skip ? 1 : 0, true);
          packet.setUint32(row + 28, 0xffffffff, true);
        }
        const count = ex.hex_ida_cleanup(ptr, bytes, n, targetMachine, 27);
        if (count === -2) return false; // invalid or unbounded relocation evidence
        const spans = 24 + 32 * n;
        if (!Number.isInteger(count) || count < 0 || spans + count * 16 > bytes) return null;
        for (let i = 0; i < count; ++i) {
          const start = packet.getBigUint64(spans + 16 * i, true);
          const end = packet.getBigUint64(spans + 16 * i + 8, true) || (1n << 64n);
          if (start >= end) return null;
          relocationConflicts.push({start, end});
        }
        for (let i = 0; i < n; ++i) {
          const row = 24 + i * 32, verdict = packet.getUint32(row + 28, true);
          if (verdict === 0) continue;
          if (type !== 4 || verdict > 2) return null;
          const start = packet.getBigUint64(row, true);
          const addend = dv.getBigInt64(base + i * entsize + 16, true);
          if (verdict === 1) {
            relativeRelocs.push({offset:start, addend});
            continue;
          }
          const entry = symbolAt(packet.getUint32(row + 12, true));
          if (entry !== null && strSize) {
            const name = readElfStr(strOff, strSize, dv.getUint32(entry, true)).split('@')[0];
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
              symbolRelocs.set(start, {name, type:packet.getUint32(row + 8, true), addend});
            }
          }
        }
      }
    }
    return true;
  }
  let result = null;
  if (typeof ex?.hex_ida_cleanup === 'function' && resetScratchSafe(ex, domain)) {
    try {
      result = scan(allocEngineScratch(ex, bytes));
    } catch (error) {
      noteWasmFailure(domain, ex, error);
    } finally {
      if (!resetScratchSafe(ex, domain)) result = null;
    }
  }
  if (result === null) {
    recordFallback(domain + ':unavailable');
    if (options.autoWasm || options.engineOnly) autoWasmRequired(domain, 'hex_ida_cleanup');
    return null;
  }
  recordWasmCall(domain);
  return result ? {relativeRelocs, symbolRelocs, relocationConflicts} : null;
}

// REG-ELF-RELOC-REFRESH (ir-v2-elf-relocation.test.mjs). In-place edits
// can change a NONE to a loader write or vice versa. Cache only the large
// name indexes. Relocation decisions use current headers and symbol bytes.
function parseElf64SectionsAndSyms(fileBytes, refresh = false) {
  const cached = !refresh && ELF64_SYMBOL_CACHE.get(fileBytes);
  const info = parseElf64SectionsAndRelocs(fileBytes, { allSymbols: !cached });
  if (!info) return null;
  if (cached) return Object.assign(info, cached);
  const {syms, globalFuncSyms, localFuncSyms, dataSyms, dynsymExportedAddrs, dynsymAddrToName} = info;
  ELF64_SYMBOL_CACHE.set(fileBytes, {syms, globalFuncSyms, localFuncSyms, dataSyms, dynsymExportedAddrs, dynsymAddrToName});
  return info;
}

// REG-ELF-GUARD-READER (ir-v2-elf-relocation.test.mjs). Checking one GOT
// slot in an editable image must not index 50,000 unrelated functions.
// Share the ELF framing and indexed string lookups with the full reader.
function parseElf64SectionsAndRelocs(fileBytes, { allSymbols = false, x86 = null, options = {} } = {}) {
  const guardOnly = !allSymbols && !x86;
  if (!(fileBytes instanceof Uint8Array) || fileBytes.length < 64) return null;
  if (fileBytes[0] !== 0x7f || fileBytes[1] !== 0x45 || fileBytes[2] !== 0x4c || fileBytes[3] !== 0x46) return null;
  if (fileBytes[4] !== 2 || fileBytes[5] !== 1) return null; // 64-bit little-endian
  const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  if (x86 && dv.getUint16(18, true) !== 62) return null;
  const shoff = Number(dv.getBigUint64(40, true));
  const shentsize = dv.getUint16(58, true);
  const shnum = dv.getUint16(60, true);
  const shstrndx = dv.getUint16(62, true);
  const secs = [];
  const syms = new Map();
  const globalFuncSyms = new Map();
  const localFuncSyms = new Map();
  const dataSyms = new Map();
  const readElfStr = (off, sz, idx) => {
    if (off + idx >= fileBytes.length || idx >= sz) return '';
    let end = off + idx;
    const lim = Math.min(fileBytes.length, off + sz);
    while (end < lim && fileBytes[end] !== 0) end++;
    let s = '';
    for (let k = off + idx; k < end; k++) s += String.fromCharCode(fileBytes[k]);
    return s;
  };
  if (shoff > 0 && shentsize >= 64 && shoff + shnum * shentsize <= fileBytes.length) {
    let strOff = 0, strSize = 0;
    if (shstrndx < shnum) {
      const sp = shoff + shstrndx * shentsize;
      strOff = Number(dv.getBigUint64(sp + 24, true));
      strSize = Number(dv.getBigUint64(sp + 32, true));
    }
    for (let i = 0; i < shnum; i++) {
      const p = shoff + i * shentsize;
      const shName = dv.getUint32(p, true);
      const shType = dv.getUint32(p + 4, true);
      const shFlags = dv.getBigUint64(p + 8, true);
      const shAddr = dv.getBigUint64(p + 16, true);
      const shOffset = dv.getBigUint64(p + 24, true);
      const shSize = dv.getBigUint64(p + 32, true);
      const shLink = dv.getUint32(p + 40, true);
      const shEntSize = Number(dv.getBigUint64(p + 56, true));
      const name = readElfStr(strOff, strSize, shName);
      secs.push({ name, type: shType, flags: shFlags, addr: shAddr, offset: shOffset, size: shSize, link: shLink, entsize: shEntSize });
    }
    if (allSymbols) for (const sec of secs) {
      if ((sec.type === 2 || sec.type === 11) && sec.entsize >= 24 && sec.link < secs.length) {
        const strSec = secs[sec.link];
        const symStrOff = strSec ? Number(strSec.offset) : 0;
        const symStrSize = strSec ? Number(strSec.size) : 0;
        const count = Math.floor(Number(sec.size) / sec.entsize);
        const base = Number(sec.offset);
        for (let i = 0; i < count; i++) {
          const ep = base + i * sec.entsize;
          if (ep + 24 > fileBytes.length) break;
          const stName = dv.getUint32(ep, true);
          const stInfo = fileBytes[ep + 4];
          const stBind = stInfo >> 4;
          const stType = stInfo & 0xf;
          const stShndx = dv.getUint16(ep + 6, true);
          const stValue = dv.getBigUint64(ep + 8, true);
          const stSize = Number(dv.getBigUint64(ep + 16, true));
          if (stType === 2 && stValue > 0n && stSize >= 4) {
            syms.set(stValue, stSize);
          }
          if ((stType === 2 || stType === 1) && stShndx !== 0 && stValue > 0n && symStrSize > 0) {
            const rawSymName = readElfStr(symStrOff, symStrSize, stName);
            const cleanSymName = rawSymName.split('@')[0];
            if (usableElfSymbolName(cleanSymName)) {
              if (stType === 2) {
                if (stBind === 1 || stBind === 2) {
                  if (stBind === 1 || !globalFuncSyms.has(stValue)) {
                    globalFuncSyms.set(stValue, cleanSymName);
                  }
                } else if (stBind === 0 && !localFuncSyms.has(stValue)) {
                  localFuncSyms.set(stValue, cleanSymName);
                }
              } else if (stType === 1) {
                if (stBind === 1 || !dataSyms.has(stValue)) {
                  dataSyms.set(stValue, cleanSymName);
                }
              }
            }
          }
        }
      }
    }
  }
  const dynsymExportedAddrs = new Set();
  const dynsymAddrToName = new Map();
  if (!guardOnly) for (const sec of secs) {
    if (sec.type === 11 && sec.entsize >= 24) { // SHT_DYNSYM
      const strSec = sec.link < secs.length ? secs[sec.link] : null;
      const count = Math.floor(Number(sec.size) / sec.entsize);
      const base = Number(sec.offset);
      for (let i = 0; i < count; i += 1) {
        const ep = base + i * sec.entsize;
        if (ep + 24 > fileBytes.length) break;
        const stName = dv.getUint32(ep, true);
        const stInfo = fileBytes[ep + 4];
        const stBind = stInfo >> 4;
        const stShndx = dv.getUint16(ep + 6, true);
        const stValue = dv.getBigUint64(ep + 8, true);
        if (x86 && stValue !== x86.base && !x86.ripTargets.has(stValue)) continue;
        if (stShndx !== 0 && stValue > 0n && (stBind === 1 || stBind === 2)) {
          dynsymExportedAddrs.add(stValue);
          if (strSec && stName > 0 && stName < Number(strSec.size)) {
            const nm = readElfStr(Number(strSec.offset), Number(strSec.size), stName);
            if (nm && !dynsymAddrToName.has(stValue)) dynsymAddrToName.set(stValue, nm);
          }
        }
      }
    }
  }
  const relocs = readElf64Relocations(fileBytes, dv, secs, readElfStr, x86, options);
  return {secs, syms, globalFuncSyms, localFuncSyms, dataSyms, dynsymExportedAddrs, dynsymAddrToName,
    invalidRelocations: !relocs, relativeRelocs: relocs?.relativeRelocs ?? [],
    symbolRelocs: relocs?.symbolRelocs ?? new Map(), relocationConflicts: relocs?.relocationConflicts ?? []};
}

// Self-contained AArch64 ELF64 PLT import verifier kept inside js/core/ so
// portable closure and startup module graphs never pull in js/binary/elf.js.
// Inspects only ELF64 headers, PT_LOAD/PT_DYNAMIC, DT_JMPREL (R_AARCH64_JUMP_SLOT),
// PLT0/thunk instruction structure, and O(1) .dynsym/.dynstr lookups for PLT
// entries (never scans .symtab/.eh_frame or sorts symbols). Revalidates the
// current byte view on every call so in-place patches are detected immediately.
// REG-ELF-FP-PARSE: a bare symbol spelling cannot certify the input
// pointers or the FP return register. Require the same GLIBC jump slot.
// REG-SPLIT-SAVE (arm64-signature-recovery). The backend uses strtol
// and memset for bounded frame effects. Both require versioned libc.
// REG-ELF-GLIBC-PROTO. Ctype and string calls require the same provider proof.
const ELF_GLIBC_IMPORT = /^(?:tolower|toupper|is(?:alpha|digit|alnum|space|lower|upper|xdigit|punct|print)|stpncpy|strncat|atof|strtod|strtof|strtol|memset|strdup|strndup|strchr|strrchr|strstr|strcat|stpcpy|memchr|sprintf|snprintf|__ctype_(?:b|tolower|toupper)_loc)$/;

// REG-ELF-LIFTED-POINTERS (wasm-ir-v2-unk-globals.test.mjs). Only these
// versioned libc imports have the bounded frame effects used by the manual
// view. A local function or a renamed PLT stub is not that evidence.
const ELF_POINTER_IMPORT = /^(?:strto(?:u?ll?|d|f|ld)|__ctype_(?:b|tolower|toupper)_loc|__stack_chk_fail)$/;
export function verifiedElfPointerImports(bytes) {
  return verifiedElfPltImports(bytes, false, true);
}

function verifiedElfPltImports(bytes, verifyStackFailure = false, pointerOnly = false) {
  const imports = new Map();
  if (!(bytes instanceof Uint8Array) || bytes.length < 64 ||
      bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46 ||
      bytes[4] !== 2 || bytes[5] !== 1 || bytes[18] !== 183 || bytes[19] !== 0) return imports;
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // REG-ELF-STACK-FAIL-RELA (arm64-signature-recovery.test.mjs).
    // ET_REL has no linked PLT, even with copied dynamic headers.
    const type = dv.getUint16(16, true);
    if (type !== 2 && type !== 3) return imports; // ET_EXEC or ET_DYN
    const len = bytes.length;
    const lenBig = BigInt(len);
    const U64_LIMIT = 1n << 64n;
    const MAX_PT_LOAD = 4096;
    const MAX_DYNAMIC_TAGS = 65536;
    const MAX_RELA_ENTRIES = 65536n;
    const MAX_RESOLVER_CANDIDATES = 1024;

    const ePhoff = dv.getBigUint64(32, true);
    const ePhentsize = dv.getUint16(54, true);
    const ePhnum = dv.getUint16(56, true);
    if (ePhentsize < 56 || ePhnum === 0 ||
        ePhoff + BigInt(ePhentsize) * BigInt(ePhnum) > lenBig) {
      return imports;
    }

    const PT_LOAD = 1;
    const PT_DYNAMIC = 2;
    const DT_NULL = 0n;
    const DT_PLTRELSZ = 2n;
    const DT_PLTGOT = 3n;
    const DT_HASH = 4n;
    const DT_STRTAB = 5n;
    const DT_SYMTAB = 6n;
    const DT_RELA = 7n;
    const DT_RELAENT = 9n;
    const DT_STRSZ = 10n;
    const DT_SYMENT = 11n;
    const DT_PLTREL = 20n;
    const DT_JMPREL = 23n;
    const DT_SYMTABSZ = 39n;
    const R_AARCH64_JUMP_SLOT = 1026;
    const R_AARCH64_TLSDESC = 1031;
    const AAELF64_PLT_RESOLVER_BYTES = 32n;
    const AAELF64_PLT_THUNK_BYTES = 16n;
    const AAELF64_PLT_RELA_BYTES = 24n;
    const AAELF64_PLT_RESOLVER_SCAN_LIMIT_BYTES = 1n << 20n;
    const AARCH64_STP_X16_X30_PRE = 0xa9bf7bf0;
    const AARCH64_NOP = 0xd503201f;
    const AARCH64_ADRP_MASK = 0x9f000000;
    const AARCH64_ADRP = 0x90000000;
    const AARCH64_LDR_X_UNSIGNED_MASK = 0xffc00000;
    const AARCH64_LDR_X_UNSIGNED = 0xf9400000;
    const AARCH64_ADD_X_IMM_MASK = 0xff800000;
    const AARCH64_ADD_X_IMM = 0x91000000;
    const AARCH64_BR_MASK = 0xfffffc1f;
    const AARCH64_BR = 0xd61f0000;

    const loads = [];
    let dynPhdr = null;
    for (let i = 0; i < ePhnum; i++) {
      const p = Number(ePhoff) + i * ePhentsize;
      const pType = dv.getUint32(p, true);
      const pFlags = dv.getUint32(p + 4, true);
      const pOffset = dv.getBigUint64(p + 8, true);
      const pVaddr = dv.getBigUint64(p + 16, true);
      const pFilesz = dv.getBigUint64(p + 32, true);
      const pMemsz = dv.getBigUint64(p + 40, true);
      if (pType === PT_LOAD) {
        if (loads.length >= MAX_PT_LOAD) return imports;
        if (pFilesz > pMemsz) return imports;
        if (pVaddr + pFilesz > U64_LIMIT || pVaddr + pMemsz > U64_LIMIT || pOffset + pFilesz > U64_LIMIT) {
          return imports;
        }
        loads.push({
          offset: pOffset,
          vaddr: pVaddr,
          filesz: pFilesz,
          memsz: pMemsz,
          execute: (pFlags & 1) !== 0,
        });
      } else if (pType === PT_DYNAMIC) {
        if (dynPhdr) return imports;
        if (pOffset + pFilesz > U64_LIMIT) return imports;
        dynPhdr = { offset: pOffset, filesz: pFilesz };
      }
    }
    if (!dynPhdr || dynPhdr.filesz <= 0n || loads.length === 0) return imports;
    if (dynPhdr.offset + dynPhdr.filesz > lenBig) return imports;

    const mappedFileSpan = (va, size) => {
      if (size <= 0n || va >= U64_LIMIT || va + size > U64_LIMIT) return null;
      const endVa = va + size;
      // REG-ELF-PARTIAL-LOAD: even one byte of a Vernaux record can
      // select a different provider. Every intersecting PT_LOAD must
      // agree on the file translation, including shorter aliases before
      // the covering segment. A zero-filled suffix has no file identity.
      let translation = null;
      let match = null;
      for (const seg of loads) {
        if (!seg.memsz || seg.vaddr >= endVa || seg.vaddr + seg.memsz <= va) continue;
        const fileEndVa = seg.vaddr + seg.filesz;
        if (seg.memsz > seg.filesz && fileEndVa < endVa) return null;
        const delta = seg.offset - seg.vaddr;
        if (translation !== null && translation !== delta) return null;
        translation = delta;
        if (match || va < seg.vaddr || endVa > fileEndVa) continue;
        const start = va + delta;
        if (start + size > lenBig) return null;
        match = { start: Number(start), end: Number(start + size), seg };
      }
      return match;
    };

    const executableRange = (va, size) => {
      if (size <= 0n || va >= U64_LIMIT || va + size > U64_LIMIT) return false;
      const endVa = va + size;
      for (let i = 0; i < loads.length; i++) {
        const seg = loads[i];
        if (!seg.execute || seg.filesz <= 0n) continue;
        if (va >= seg.vaddr && endVa <= seg.vaddr + seg.filesz) return true;
      }
      return false;
    };

    const dynStart = Number(dynPhdr.offset);
    const dynEnd = Number(dynPhdr.offset + dynPhdr.filesz);
    const tags = new Map();
    const tagValues = new Map();
    let guard = 0;
    for (let p = dynStart; p + 16 <= dynEnd; p += 16) {
      if (guard >= MAX_DYNAMIC_TAGS) return imports;
      guard++;
      const tag = dv.getBigInt64(p, true);
      const val = dv.getBigUint64(p + 8, true);
      if (tag === DT_NULL) break;
      const prev = tags.get(tag);
      if (prev === undefined) tags.set(tag, val);
      else tags.set(tag, null); // non-singleton tag fails closed
      let list = tagValues.get(tag);
      if (!list) {
        list = [];
        tagValues.set(tag, list);
      }
      list.push(val);
    }

    const singleton = (tag) => {
      const v = tags.get(tag);
      return typeof v === 'bigint' ? v : null;
    };

    const dtPltgot = singleton(DT_PLTGOT);
    const dtJmprel = singleton(DT_JMPREL);
    const dtPltrelsz = singleton(DT_PLTRELSZ);
    const dtPltrel = singleton(DT_PLTREL);
    const dtRelaent = singleton(DT_RELAENT);
    const dtSymtab = singleton(DT_SYMTAB);
    const dtSyment = singleton(DT_SYMENT);
    const dtStrtab = singleton(DT_STRTAB);
    const dtStrsz = singleton(DT_STRSZ);
    if (dtPltgot == null || dtJmprel == null || dtPltrelsz == null || dtPltrel !== DT_RELA) return imports;
    if (dtRelaent != null && dtRelaent !== AAELF64_PLT_RELA_BYTES) return imports;
    if (dtSyment != null && dtSyment !== 24n) return imports;
    if (dtSymtab == null || dtStrtab == null) return imports;
    if (dtStrsz == null || dtStrsz <= 0n || dtStrsz > BigInt(Number.MAX_SAFE_INTEGER)) return imports;
    if (dtPltrelsz <= 0n || dtPltrelsz % AAELF64_PLT_RELA_BYTES !== 0n) return imports;

    const jmprelSpan = mappedFileSpan(dtJmprel, dtPltrelsz);
    if (!jmprelSpan) return imports;

    const relaCountBig = dtPltrelsz / AAELF64_PLT_RELA_BYTES;
    if (relaCountBig <= 0n || relaCountBig > MAX_RELA_ENTRIES) return imports;
    const relaCount = Number(relaCountBig);

    const jumpSlots = [];
    const jumpEntries = [];
    const jumpSlotSet = new Set();
    for (let i = 0; i < relaCount; i++) {
      const p = jmprelSpan.start + i * 24;
      const rOffset = dv.getBigUint64(p, true);
      const rInfo = dv.getBigUint64(p + 8, true);
      const rType = Number(rInfo & 0xffffffffn);
      if (rType === R_AARCH64_TLSDESC) continue;
      // A slot for __stack_chk_fail + 8 does not prove the function entry.
      if (rType !== R_AARCH64_JUMP_SLOT || dv.getBigInt64(p + 16, true) !== 0n) return imports;
      if (jumpSlotSet.has(rOffset)) return imports;
      jumpSlotSet.add(rOffset);
      jumpSlots.push(rOffset);
      jumpEntries.push({ gotSlot: rOffset, symIndex: Number(rInfo >> 32n) });
    }
    if (jumpSlots.length === 0) return imports;

    const decodeAdrpDelta = (word) => {
      const immlo = BigInt((word >>> 29) & 0x3);
      const immhi = BigInt((word >>> 5) & 0x7ffff);
      let imm = (immhi << 2n) | immlo;
      if ((imm & 0x100000n) !== 0n) imm -= 0x200000n;
      return imm << 12n;
    };

    const decodePltTail = (address) => {
      if (!executableRange(address, AAELF64_PLT_THUNK_BYTES)) return null;
      const span = mappedFileSpan(address, AAELF64_PLT_THUNK_BYTES);
      if (!span) return null;
      const w0 = dv.getUint32(span.start, true);
      const w1 = dv.getUint32(span.start + 4, true);
      const w2 = dv.getUint32(span.start + 8, true);
      const w3 = dv.getUint32(span.start + 12, true);
      if (((w0 & AARCH64_ADRP_MASK) >>> 0) !== AARCH64_ADRP || (w0 & 0x1f) !== 16) return null;
      if (((w1 & AARCH64_LDR_X_UNSIGNED_MASK) >>> 0) !== AARCH64_LDR_X_UNSIGNED ||
          ((w1 >>> 5) & 0x1f) !== 16 || (w1 & 0x1f) !== 17) return null;
      if (((w2 & AARCH64_ADD_X_IMM_MASK) >>> 0) !== AARCH64_ADD_X_IMM ||
          ((w2 >>> 5) & 0x1f) !== 16 || (w2 & 0x1f) !== 16) return null;
      if (((w3 & AARCH64_BR_MASK) >>> 0) !== AARCH64_BR || ((w3 >>> 5) & 0x1f) !== 17) return null;
      const page = BigInt.asUintN(64, (address & ~0xfffn) + decodeAdrpDelta(w0));
      const ldrOffset = BigInt((w1 >>> 10) & 0xfff) * 8n;
      const shift = ((w2 >>> 22) & 1) === 1 ? 12n : 0n;
      const addOffset = BigInt((w2 >>> 10) & 0xfff) << shift;
      return {
        gotSlot: BigInt.asUintN(64, page + ldrOffset),
        addTarget: BigInt.asUintN(64, page + addOffset),
      };
    };

    const decodePltResolver = (address) => {
      if (!executableRange(address, AAELF64_PLT_RESOLVER_BYTES)) return null;
      const span = mappedFileSpan(address, AAELF64_PLT_RESOLVER_BYTES);
      if (!span || dv.getUint32(span.start, true) !== AARCH64_STP_X16_X30_PRE) return null;
      if (dv.getUint32(span.start + 20, true) !== AARCH64_NOP ||
          dv.getUint32(span.start + 24, true) !== AARCH64_NOP ||
          dv.getUint32(span.start + 28, true) !== AARCH64_NOP) return null;
      return decodePltTail(address + 4n);
    };

    const expectedBytes = AAELF64_PLT_RESOLVER_BYTES + AAELF64_PLT_THUNK_BYTES * BigInt(jumpSlots.length);
    const structurallyMatches = (address) => {
      if (!executableRange(address, expectedBytes) || !mappedFileSpan(address, expectedBytes)) return false;
      const resolver = decodePltResolver(address);
      if (!resolver || resolver.gotSlot !== dtPltgot + 16n ||
          resolver.addTarget !== resolver.gotSlot || jumpSlotSet.has(resolver.gotSlot)) return false;
      for (let i = 0; i < jumpSlots.length; i++) {
        const thunkAddr = address + AAELF64_PLT_RESOLVER_BYTES + AAELF64_PLT_THUNK_BYTES * BigInt(i);
        const thunk = decodePltTail(thunkAddr);
        if (!thunk || thunk.gotSlot !== thunk.addTarget || thunk.gotSlot !== jumpSlots[i]) return false;
      }
      return true;
    };

    const execSegments = [];
    let execFileBytes = 0n;
    for (let i = 0; i < loads.length; i++) {
      const seg = loads[i];
      if (!seg.execute || seg.filesz < expectedBytes || seg.filesz > BigInt(Number.MAX_SAFE_INTEGER)) continue;
      if (seg.offset > BigInt(Number.MAX_SAFE_INTEGER) || seg.offset + seg.filesz > lenBig) continue;
      execSegments.push(seg);
      execFileBytes += seg.filesz;
    }

    let resolverAddr = null;
    if (execFileBytes > AAELF64_PLT_RESOLVER_SCAN_LIMIT_BYTES) {
      let anchor = null;
      for (let i = 0; i < jumpSlots.length; i++) {
        const span = mappedFileSpan(jumpSlots[i], 8n);
        if (!span) return imports;
        const val = dv.getBigUint64(span.start, true);
        if (anchor == null) anchor = val;
        else if (val !== anchor) return imports;
      }
      if (anchor == null || anchor === 0n || (anchor & 3n) !== 0n) return imports;
      if (structurallyMatches(anchor)) resolverAddr = anchor;
    } else {
      const needed = Number(expectedBytes);
      let matched = null;
      let candidates = 0;
      for (let s = 0; s < execSegments.length; s++) {
        const seg = execSegments[s];
        const firstDelta = (4n - (seg.vaddr & 3n)) & 3n;
        const first = Number(seg.offset + firstDelta);
        const fileEnd = Number(seg.offset + seg.filesz);
        for (let p = first; p + needed <= fileEnd; p += 4) {
          if (dv.getUint32(p, true) !== AARCH64_STP_X16_X30_PRE) continue;
          if (++candidates > MAX_RESOLVER_CANDIDATES) return imports;
          const addr = seg.vaddr + BigInt(p - Number(seg.offset));
          if (!structurallyMatches(addr)) continue;
          if (matched != null && matched !== addr) return imports;
          matched = addr;
        }
      }
      resolverAddr = matched;
    }
    if (resolverAddr == null) return imports;

    // Resolve .dynsym / .dynstr bounds without scanning all symbols.
    const symHead = mappedFileSpan(dtSymtab, 24n);
    if (!symHead) return imports;
    const symSegEnd = Math.min(len, Number(symHead.seg.offset + symHead.seg.filesz));
    // Match elf-dynamic-original.js dynamicSymbolFileCapacity: cap .dynsym at the
    // earliest subsequent dynamic table mapped into the same PT_LOAD segment.
    let symEnd = symSegEnd;
    const symBoundPointerTags = [
      3n, 4n, 5n, 7n, 17n, 23n, 25n, 26n, 34n, 36n,
      0x6000000fn, 0x60000011n, 0x6ffffef5n, 0x6ffffff0n, 0x6ffffffcn, 0x6ffffffen,
    ];
    for (let t = 0; t < symBoundPointerTags.length; t++) {
      const vals = tagValues.get(symBoundPointerTags[t]);
      if (!vals) continue;
      for (let v = 0; v < vals.length; v++) {
        const va = vals[v];
        if (va === dtSymtab) continue;
        const cand = mappedFileSpan(va, 1n);
        if (cand && cand.seg === symHead.seg && cand.start > symHead.start && cand.start < symEnd) {
          symEnd = cand.start;
        }
      }
    }
    let maxSyms = Math.floor((symEnd - symHead.start) / 24);

    const dtSymtabsz = singleton(DT_SYMTABSZ);
    if (dtSymtabsz != null) {
      if (dtSymtabsz <= 0n || dtSymtabsz > BigInt(Number.MAX_SAFE_INTEGER) || dtSymtabsz % 24n !== 0n) {
        return imports;
      }
      maxSyms = Math.min(maxSyms, Math.floor(Number(dtSymtabsz) / 24));
    }
    const dtHash = singleton(DT_HASH);
    if (dtHash != null) {
      const hashSpan = mappedFileSpan(dtHash, 8n);
      if (hashSpan) {
        const nchain = dv.getUint32(hashSpan.start + 4, true);
        if (nchain > 0) maxSyms = Math.min(maxSyms, nchain);
      }
    }

    const strSpan = mappedFileSpan(dtStrtab, dtStrsz);
    if (!strSpan) return imports;

    const readDynStr = (strOff) => {
      if (strOff === 0) return '';
      const start = strSpan.start + strOff;
      if (start < strSpan.start || start >= strSpan.end) return '';
      let end = start;
      const limit = Math.min(strSpan.end, start + 4096);
      // REG-ELF-LIBC-SIGNATURES: ELF names have byte identity. A
      // leading EF BB BF belongs to the SONAME, version or symbol,
      // even though TextDecoder would strip it as a UTF-8 BOM.
      while (end < limit && bytes[end] !== 0) {
        if (bytes[end] > 0x7f) return '';
        ++end;
      }
      if (end === start || end >= limit || bytes[end] !== 0) return '';
      return textDecoder.decode(bytes.subarray(start, end));
    };

    // REG-ELF-LIBC-SIGNATURES (arm64-signature-recovery.test.mjs).
    // REG-ELF-MATH-PROVIDER. libc, libm and the AArch64 loader may
    // each require GLIBC_2.17 with distinct Vernaux indices.
    // Only the index owned by libc
    // may establish a hosted prototype. Require one contiguous Verneed
    // record per dependency and reject other providers or definitions.
    const glibcVersion = () => {
      const needed = tagValues.get(1n);
      let need = singleton(0x6ffffffen);
      if (!needed?.length || needed.length > 3 || need == null ||
          singleton(0x6fffffffn) !== BigInt(needed.length) ||
          tags.has(0x6ffffffcn) || tags.has(0x6ffffffdn)) return null;
      const providers = new Map();
      for (const offset of needed) {
        if (offset > 0xffffffffn) return null;
        const name = readDynStr(Number(offset));
        if ((name !== 'libc.so.6' && name !== 'libm.so.6' && name !== 'ld-linux-aarch64.so.1') ||
            providers.has(name)) return null;
        providers.set(name, Number(offset));
      }
      if (!providers.has('libc.so.6')) return null;

      let version = null;
      const seen = new Set();
      for (let p = 0; p < needed.length; ++p) {
        const header = mappedFileSpan(need, 16n);
        if (!header || dv.getUint16(header.start, true) !== 1 ||
            dv.getUint32(header.start + 8, true) !== 16) return null;
        const file = dv.getUint32(header.start + 4, true);
        const provider = readDynStr(file);
        if (providers.get(provider) !== file) return null;
        providers.delete(provider);
        const count = dv.getUint16(header.start + 2, true);
        const size = 16 * (count + 1);
        if (!count || count > 64 || !mappedFileSpan(need, BigInt(size)) ||
            dv.getUint32(header.start + 12, true) !== (p + 1 === needed.length ? 0 : size)) return null;
        const names = new Set();
        for (let i = 1; i <= count; ++i) {
          const off = header.start + 16 * i;
          const index = dv.getUint16(off + 6, true);
          const name = readDynStr(dv.getUint32(off + 8, true));
          if (index < 2 || index >= 0x8000 || seen.has(index) || !name || names.has(name) ||
              dv.getUint16(off + 4, true) !== 0 ||
              dv.getUint32(off + 12, true) !== (i === count ? 0 : 16)) return null;
          seen.add(index);
          names.add(name);
          if (name === 'GLIBC_2.17') {
            if (dv.getUint32(off, true) !== 0x06969197) return null; // ELF hash of GLIBC_2.17
            if (provider === 'libc.so.6') version = index;
          }
        }
        need += BigInt(size);
      }
      return version;
    };
    let glibcIndex;
    for (let i = 0; i < jumpEntries.length; i++) {
      const entry = jumpEntries[i];
      if (!Number.isSafeInteger(entry.symIndex) || entry.symIndex <= 0 || entry.symIndex >= maxSyms) continue;
      const symPos = symHead.start + entry.symIndex * 24;
      if (symPos + 24 > symEnd ||
          mappedFileSpan(dtSymtab + BigInt(entry.symIndex) * 24n, 24n)?.start !== symPos) continue;
      const stShndx = dv.getUint16(symPos + 6, true);
      if (stShndx !== 0) continue; // Only SHN_UNDEF external imports
      const stName = dv.getUint32(symPos, true);
      if (stName === 0) continue;
      const rawName = readDynStr(stName);
      if (!rawName) continue;
      const name = rawName.split('@')[0];
      if (!name) continue;
      if (pointerOnly && !ELF_POINTER_IMPORT.test(name)) continue;
      if (pointerOnly || ELF_GLIBC_IMPORT.test(name) || (verifyStackFailure && name === '__stack_chk_fail')) {
        if (glibcIndex === undefined) glibcIndex = glibcVersion();
        const versions = singleton(0x6ffffff0n);
        if (glibcIndex == null || versions == null || rawName !== name ||
            dv.getUint8(symPos + 4) !== 0x12 || dv.getUint8(symPos + 5) !== 0 ||
            dv.getBigUint64(symPos + 8, true) !== 0n) continue; // undefined, default-visible GLOBAL FUNC
        const slot = mappedFileSpan(versions + BigInt(entry.symIndex) * 2n, 2n);
        if (!slot || dv.getUint16(slot.start, true) !== glibcIndex) continue;
      }
      const thunkAddr = resolverAddr + AAELF64_PLT_RESOLVER_BYTES + AAELF64_PLT_THUNK_BYTES * BigInt(i);
      if (imports.has(thunkAddr) && imports.get(thunkAddr) !== name) imports.set(thunkAddr, null);
      else imports.set(thunkAddr, name);
    }
  } catch {
    recordFallback('decompile:elf_import_evidence_unavailable');
    imports.clear();
  }
  return imports;
}

// REG-ELF-NORETURN-DECL. Manual C closure and automatic registration
// require the same PLT symbol, provider and GLIBC version evidence.
export function verifiedElfStackFailure(bytes, target) {
  return typeof target === 'bigint' && verifiedElfPltImports(bytes, true).get(target) === '__stack_chk_fail';
}

// Return true only when caller-local inference is allowed. Name registration
// failure and verified import registration (including a rejected prototype)
// must never fall through to speculative target-wide inference.
// Call-prototype ABI constants matching known_call_sigs_table.hpp & arm64_ir_pipeline.cpp:
// - HEX_KNOWN_SIG_RET_UINT64 (9): fallback return kind (overridden by known library table)
// - HEX_CALL_PROTO_FLAG_CALLER_INFERRED (2): allow known-library table to override
// - HEX_CALL_PROTO_FLAG_VERIFIED_IMPORT (4): enable hosted C declarations and verified POSIX/GNU math signatures
const HEX_KNOWN_SIG_RET_UINT64 = 9;
const HEX_CALL_PROTO_FLAG_CALLER_INFERRED = 2;
const HEX_CALL_PROTO_FLAG_VERIFIED_IMPORT = 4;

export function registerDecompileTarget(ex, target, symBuf, isVerifiedImport) {
  if (!ex || isRetiredEngine(ex) || !symBuf || ex.hex_engine_user_ctx_add_name(target, symBuf.ptr, symBuf.len) !== HEX_OK) {
    recordFallback('decompile:symbol_registration_failed');
    return false;
  }
  if (typeof ex.hex_engine_user_ctx_add_call_proto !== 'function') return false;
  if (isVerifiedImport()) {
    // REG-WASM-OWNER (tests/wasm-trap-recovery.test.mjs): returning
    // true after a nested trap must register zero call prototypes.
    if (isRetiredEngine(ex)) return false;
    const protoFlags = HEX_CALL_PROTO_FLAG_CALLER_INFERRED | HEX_CALL_PROTO_FLAG_VERIFIED_IMPORT;
    const st = ex.hex_engine_user_ctx_add_call_proto(
      target,
      0, // arg_count: no inline args; resolved from verified known-library table
      HEX_KNOWN_SIG_RET_UINT64,
      protoFlags,
      0, // arg_kinds ptr
      0, // arg_kinds_len
    );
    if (st !== HEX_OK) recordFallback('decompile:import_proto_registration_failed');
    return false;
  }
  return true;
}

const NORMALIZED_SECTIONS_CACHE = new WeakMap();
const HEX_BYTE_LUT = Array.from({ length: 256 }, (_, b) => `0x${b.toString(16).padStart(2, '0')}`);

// Phase 1 WASM Bridge helpers (call ABI lookup & unified ELF/Mach-O section classifier)
const HEX_SEC_HINT_NOBITS = 1 << 0;
const HEX_SEC_HINT_ZEROFILL = 1 << 1;
const HEX_SEC_HINT_HAS_FILE_SIZE = 1 << 2;
const HEX_SEC_HINT_HAS_ELF_META = 1 << 3;
const HEX_SEC_HINT_WRITABLE_TRUE = 1 << 4;
const HEX_SEC_HINT_WRITABLE_FALSE = 1 << 5;
const HEX_SEC_HINT_EXECUTABLE = 1 << 6;
const HEX_SEC_HINT_READONLY = 1 << 7;

export const HEX_SEC_CLASS_ZEROFILL = 1 << 0;
export const HEX_SEC_CLASS_RODATA = 1 << 1;
export const HEX_SEC_CLASS_WRITABLE_DATA = 1 << 2;
export const HEX_SEC_CLASS_STRING_DATA = 1 << 3;

export function classifySectionWasm(sec, hasElfMeta = false) {
  if (!sec) return 0;
  const name = String(sec.name ?? sec.sectname ?? sec.region ?? '');
  const isElfLike = hasElfMeta || typeof sec.type === 'number' || typeof sec.flags === 'bigint';
  const elfType = typeof sec.type === 'number' ? (sec.type >>> 0) : 0;
  const elfFlags = typeof sec.flags === 'bigint'
    ? sec.flags
    : (isElfLike && typeof sec.flags === 'number' ? BigInt(sec.flags >>> 0) : 0n);
  const machoFlags = !isElfLike && typeof sec.flags === 'number' ? (sec.flags >>> 0) : 0;
  const hasInlineBytes = (sec.bytes && sec.bytes.length > 0) || (sec.data && sec.data.length > 0);
  let hasEmptySize = false;
  if (sec.size != null) {
    try { hasEmptySize = BigInt(sec.size) <= 0n; } catch { recordFallback('hex-engine-bridge:section_size'); }
  }
  let hasFileSize = false;
  let fileSize = 0n;
  if (sec.fileSize != null && !hasInlineBytes && !hasEmptySize) {
    try {
      const parsedFs = BigInt(sec.fileSize);
      const MAX_U64 = 0xffffffffffffffffn;
      fileSize = parsedFs > MAX_U64 ? MAX_U64 : (parsedFs < 0n ? 1n : parsedFs);
      hasFileSize = true;
    } catch {
      hasFileSize = false;
    }
  }
  let hints = 0;
  if (sec.nobits || sec.type === 'SHT_NOBITS') hints |= HEX_SEC_HINT_NOBITS;
  if (sec.zerofill) hints |= HEX_SEC_HINT_ZEROFILL;
  if (hasFileSize) hints |= HEX_SEC_HINT_HAS_FILE_SIZE;
  if (hasElfMeta) hints |= HEX_SEC_HINT_HAS_ELF_META;
  const permsStr = typeof sec.permissions === 'string' ? sec.permissions : (typeof sec.perm === 'string' ? sec.perm : '');
  const permsObj = sec.perms && typeof sec.perms === 'object' ? sec.perms : null;
  const isReadOnly = sec.readOnly === true || sec.readonly === true || permsStr === 'r--'
    || (sec.readable === true && sec.writable === false && sec.executable === false)
    || (permsObj?.read === true && permsObj.write === false && permsObj.execute === false);
  if (sec.writable === true || sec.isWritable === true || permsStr.includes('w') || permsObj?.write === true) {
    hints |= HEX_SEC_HINT_WRITABLE_TRUE;
  }
  if (sec.writable === false || sec.isWritable === false || permsObj?.write === false || isReadOnly) {
    hints |= HEX_SEC_HINT_WRITABLE_FALSE;
  }
  if (sec.executable === true || sec.isCode === true || permsStr.includes('x') || permsObj?.execute === true) {
    hints |= HEX_SEC_HINT_EXECUTABLE;
  }
  if (isReadOnly) hints |= HEX_SEC_HINT_READONLY;

  // REG-SECTION-WASM (tests/wasm-phase1-bridge-parity.test.mjs): even
  // HEX_ENGINE=js uses the shared classifier. Returning 0 on failure would
  // let readBinaryBytesAt treat .bss as file-backed data.
  if (isWasmBulkMemorySupported()) {
    const ex = getHexEngineExportsSafe({ _engine: 'wasm' });
    if (ex && typeof ex.hex_classify_section === 'function') {
      try {
        const nameBytes = textEncoder.encode(name);
        resetEngineScratch(ex);
        const namePtr = nameBytes.length > 0 ? allocEngineScratch(ex, nameBytes.length) : 0;
        if (nameBytes.length === 0 || namePtr) {
          if (nameBytes.length > 0) {
            new Uint8Array(ex.memory.buffer, namePtr, nameBytes.length).set(nameBytes);
          }
          const cls = ex.hex_classify_section(
            namePtr,
            nameBytes.length,
            elfType,
            machoFlags,
            elfFlags,
            fileSize,
            hints,
          ) >>> 0;
          recordWasmCall('analysis');
          return cls;
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        noteWasmFailure('analysis', ex, err);
      }
    }
  }
  autoWasmRequired('analysis', 'hex_classify_section');
}

// #10201: a keyword selector ends with a colon. The generated ABI table
// recognizes the prefix alone, so validate its flag before omitting x1.
const OBJC_MSGSEND_STUB_RE = /^_?objc_msgSend(?:Super2?)?\$(?:[\p{ID_Start}_][\p{ID_Continue}]*|(?:(?:[\p{ID_Start}_][\p{ID_Continue}]*)?:)+)$/u;

export function isObjcMsgSendStubName(name) {
  return typeof name === 'string' && OBJC_MSGSEND_STUB_RE.test(name.trim().replace(/^imp___stubs__/, ''));
}

export function lookupCallAbiWasm(rawName) {
  return lookupCallAbi(rawName, false) ?? null;
}

// REG-CALL-ABI-UNAVAILABLE (wasm-phase1-bridge-parity.test.mjs): a
// 513-byte malloc@... did not run. Only a completed miss may proceed
// to register inference, otherwise a selector stub could pass x1 twice.
function lookupCallAbi(rawName, autoWasm) {
  if (typeof rawName !== 'string' || !rawName) return null;
  if (getEngineMode() !== 'js' && isWasmBulkMemorySupported()) {
    const ex = getHexEngineExportsSafe();
    if (ex && typeof ex.hex_lookup_call_abi === 'function') {
      try {
        // #10201 (part3-c2.test.mjs): a nonbreaking space in "fo\u00a0o:"
        // must reject the selector. Normalize JS whitespace
        // for the ASCII tokenizer before the ABI lookup.
        const nameBytes = textEncoder.encode(rawName.replace(/\s/g, ' '));
        if (nameBytes.length > 0 && nameBytes.length <= 512) {
          resetEngineScratch(ex);
          const namePtr = allocEngineScratch(ex, nameBytes.length);
          const outPtr = allocEngineScratch(ex, 8);
          if (namePtr && outPtr) {
            new Uint8Array(ex.memory.buffer, namePtr, nameBytes.length).set(nameBytes);
            const rc = ex.hex_lookup_call_abi(namePtr, nameBytes.length, outPtr);
            recordWasmCall('analysis');
            if (rc === 0) return null;
            if (rc !== 1) throw new Error('hex_lookup_call_abi failed');
            const dv = new DataView(ex.memory.buffer, outPtr, 8);
            const flags = dv.getUint8(6);
            if ((flags & 64) && !isObjcMsgSendStubName(rawName)) return null;
            return {
              retKind: dv.getUint8(3),
              fixedIntArgs: dv.getUint8(4),
              fixedFpArgs: dv.getUint8(5),
              flags,
              formatArgIdx: dv.getInt8(7),
              isVariadic: (flags & 1) !== 0,
              isStdDeclared: (flags & 8) !== 0,
              isVoidReturn: (flags & 16) !== 0,
              isInLibcSpecs: (flags & 32) !== 0,
              isObjcMsgSendStub: (flags & 64) !== 0,
            };
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        noteWasmFailure('analysis', ex, err);
      }
    }
  }
  if (autoWasm || getEngineMode() === 'auto') autoWasmRequired('analysis', 'hex_lookup_call_abi');
  noteFallback('analysis', 'call_abi_unavailable');
  return undefined;
}

function readBinaryBytesAt(addr, len, { readBytes, fileBytes, sections, elfInfo = parseElf64SectionsAndSyms(fileBytes) }) {
  if (elfInfo && elfInfo.secs.length > 0) {
    for (const sec of elfInfo.secs) {
      if (sec.size <= 0n || sec.addr <= 0n) continue;
      if (addr >= sec.addr && addr < sec.addr + sec.size) {
        if ((classifySectionWasm(sec, true) & HEX_SEC_CLASS_ZEROFILL) !== 0) return null;
        const delta = addr - sec.addr;
        if (sec.fsize != null && delta >= sec.fsize) return null;
        const effSize = (sec.fsize != null && sec.fsize < sec.size) ? sec.fsize : sec.size;
        const avail = Number(effSize - delta);
        const take = Math.min(len, avail);
        const offNum = Number(sec.offset + delta);
        if (offNum >= 0 && offNum + take <= fileBytes.length && take > 0) {
          return fileBytes.subarray(offNum, offNum + take);
        }
      }
    }
    return null;
  }
  if (fileBytes instanceof Uint8Array && Array.isArray(sections)) {
    let norm = NORMALIZED_SECTIONS_CACHE.get(sections);
    if (!norm) {
      norm = [];
      for (const sec of sections) {
        if (!sec) continue;
        let start, size, foff;
        try {
          start = BigInt(sec.address ?? sec.vmAddr ?? sec.addr ?? 0);
          size = BigInt(sec.size ?? 0);
          foff = sec.fileOffset != null ? BigInt(sec.fileOffset) : (sec.offset != null ? BigInt(sec.offset) : null);
        } catch {
          continue;
        }
        if (size <= 0n) continue;
        const nobits = (classifySectionWasm(sec, false) & HEX_SEC_CLASS_ZEROFILL) !== 0;
        let fsize = null; if (sec.fileSize != null) { try { fsize = BigInt(sec.fileSize); } catch { recordFallback('hex-engine-bridge:section_file_size'); } }
        norm.push({ start, end: start + size, size, foff, fsize, nobits, source: sec });
      }
      NORMALIZED_SECTIONS_CACHE.set(sections, norm);
    }
    for (let i = 0; i < norm.length; i += 1) {
      const sec = norm[i];
      if (addr >= sec.start && addr < sec.end) {
        if (sec.nobits) return null;
        if (sec.foff == null) continue;
        const delta = addr - sec.start;
        const backed = sec.fsize != null && sec.fsize < sec.size ? sec.fsize : sec.size;
        if (delta >= backed) return null;
        const take = Math.min(len, Number(backed - delta));
        const offNum = Number(sec.foff + delta);
        if (offNum >= 0 && offNum + take <= fileBytes.length && take > 0) {
          return fileBytes.subarray(offNum, offNum + take);
        }
      }
    }
  }
  if (typeof readBytes === 'function') {
    try {
      const b = readBytes(addr, len);
      if (b && b.length > 0) return b instanceof Uint8Array ? b : new Uint8Array(b);
    } catch { recordFallback('hex-engine-bridge:read_bytes'); }
  }
  return null;
}

function formatCStringBytes(bytes, startOff, maxEnd, escape = true) {
  let end = startOff;
  let hasUtf8 = false;
  while (end < maxEnd && bytes[end] !== 0) {
    const ch = bytes[end];
    if (ch === 0x09 || ch === 0x0a || ch === 0x0d || (ch >= 0x20 && ch <= 0x7e)) {
      end++;
      continue;
    }
    // Validate strict UTF-8 multi-byte sequences (2..4 bytes, no overlongs/surrogates)
    if (ch >= 0xC2 && ch <= 0xDF && end + 1 < maxEnd && (bytes[end + 1] & 0xC0) === 0x80) {
      hasUtf8 = true; end += 2; continue;
    }
    if (ch >= 0xE0 && ch <= 0xEF && end + 2 < maxEnd && (bytes[end + 1] & 0xC0) === 0x80 && (bytes[end + 2] & 0xC0) === 0x80) {
      const b1 = bytes[end + 1];
      if ((ch === 0xE0 && b1 < 0xA0) || (ch === 0xED && b1 >= 0xA0)) return null;
      hasUtf8 = true; end += 3; continue;
    }
    if (ch >= 0xF0 && ch <= 0xF4 && end + 3 < maxEnd && (bytes[end + 1] & 0xC0) === 0x80 && (bytes[end + 2] & 0xC0) === 0x80 && (bytes[end + 3] & 0xC0) === 0x80) {
      const b1 = bytes[end + 1];
      if ((ch === 0xF0 && b1 < 0x90) || (ch === 0xF4 && b1 >= 0x90)) return null;
      hasUtf8 = true; end += 4; continue;
    }
    return null;
  }
  if (end >= maxEnd || bytes[end] !== 0) return null;
  if (hasUtf8 && (end - startOff) < 4) return null;
  if (hasUtf8) {
    let decoded;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(startOff, end));
    } catch { return null; }
    if (!escape) return decoded;
    let s = '';
    for (let k = 0; k < decoded.length; k++) {
      const c = decoded[k];
      if (c === '\\') s += '\\\\';
      else if (c === '"') s += '\\"';
      else if (c === '\n') s += '\\n';
      else if (c === '\r') s += '\\r';
      else if (c === '\t') s += '\\t';
      else s += c;
    }
    return s;
  }
  let s = '';
  for (let k = startOff; k < end; k++) {
    const ch = bytes[k];
    if (!escape) {
      s += String.fromCharCode(ch);
    } else if (ch === 0x5c) s += '\\\\';
    else if (ch === 0x22) s += '\\"';
    else if (ch === 0x0a) s += '\\n';
    else if (ch === 0x0d) s += '\\r';
    else if (ch === 0x09) s += '\\t';
    else s += String.fromCharCode(ch);
  }
  return s;
}

function isStringDataSectionName(name) {
  if (typeof name !== 'string' || !name) return false;
  const bare = name.includes(',') ? name.slice(name.indexOf(',') + 1) : name;
  return (
    bare === '.rodata'
    || bare.startsWith('.rodata.')
    || bare === '__cstring'
    || bare === '__const'
    || bare === '__data'
    || bare === '__cfstring'
    || bare === '__ustring'
    || bare === '__oslog'
    || bare === '.rdata'
  );
}

/**
 * @param {bigint} addr
 * @param {{ fileBytes?: any, elfInfo?: any, sections?: any, readBytes?: any, escape?: boolean }} [opts]
 */
function readCStringFromBinary(addr, { fileBytes, elfInfo, sections, readBytes, escape = true } = {}) {
  if (addr <= 0n) return null;
  if (elfInfo && elfInfo.secs.length > 0 && fileBytes instanceof Uint8Array) {
    for (const sec of elfInfo.secs) {
      if (sec.type === 8 || sec.size <= 0n || sec.addr <= 0n) continue;
      if (!isStringDataSectionName(sec.name)) continue;
      if (addr >= sec.addr && addr < sec.addr + sec.size) {
        const off = Number(sec.offset + (addr - sec.addr));
        const maxEnd = Math.min(fileBytes.length, Number(sec.offset + sec.size), off + 256);
        if (off >= 0 && off < maxEnd) {
          return formatCStringBytes(fileBytes, off, maxEnd, escape);
        }
      }
    }
    return null;
  }
  if (fileBytes instanceof Uint8Array && Array.isArray(sections)) {
    for (let i = 0; i < sections.length; i += 1) {
      const sec = sections[i];
      if (!sec || !isStringDataSectionName(sec.name ?? sec.sectname)) continue;
      let start, size, foff;
      try {
        start = BigInt(sec.address ?? sec.vmAddr ?? sec.addr ?? 0);
        size = BigInt(sec.size ?? 0);
        foff = sec.fileOffset != null ? BigInt(sec.fileOffset) : (sec.offset != null ? BigInt(sec.offset) : null);
      } catch {
        continue;
      }
      if (size <= 0n || foff == null || addr < start || addr >= start + size) continue;
      const off = Number(foff + (addr - start));
      const maxEnd = Math.min(fileBytes.length, Number(foff + size), off + 256);
      if (off >= 0 && off < maxEnd) {
        return formatCStringBytes(fileBytes, off, maxEnd, escape);
      }
    }
  }
  if (typeof readBytes === 'function') {
    try {
      const raw = readBytes(addr, 256);
      if (raw && raw.length > 0) {
        const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        return formatCStringBytes(u8, 0, u8.length, escape);
      }
    } catch { recordFallback('hex-engine-bridge:read_cstring'); }
  }
  return null;
}

function unescapeCStringLiteral(lit) {
  let out = '';
  for (let i = 0; i < lit.length; i += 1) {
    if (lit[i] === '\\' && i + 1 < lit.length) {
      const nxt = lit[i + 1];
      i += 1;
      if (nxt === 'n') out += '\n';
      else if (nxt === 'r') out += '\r';
      else if (nxt === 't') out += '\t';
      else if (nxt === '\\') out += '\\';
      else if (nxt === '"') out += '"';
      else out += nxt;
    } else {
      out += lit[i];
    }
  }
  return out;
}

export function parseFormatSpecifiers(fmt, kind, fmtRegIndex) {
  if (typeof fmt === 'string' && fmt.length <= 4096 && getEngineMode() !== 'js' && isWasmBulkMemorySupported()) {
    const ex = getHexEngineExportsSafe();
    if (ex && typeof ex.hex_parse_format_specifiers === 'function') {
      try {
        const fmtBytes = textEncoder.encode(fmt);
        if (fmtBytes.length <= 4096) {
          resetEngineScratch(ex);
          // REG-CALL-REWRITE (wasm-phase1-bridge-parity.test.mjs): a %f
          // after 65 %d still uses d0. Each sequential kind consumes at
          // least one byte. Positional formats may address up to 64 slots.
          const capacity = Math.max(64, fmtBytes.length);
          const inPtr = allocEngineScratch(ex, Math.max(1, fmtBytes.length));
          const outKindsPtr = allocEngineScratch(ex, capacity);
          const outTotalPtr = allocEngineScratch(ex, 4);
          const outStatusPtr = allocEngineScratch(ex, 4);
          if (inPtr && outKindsPtr && outTotalPtr && outStatusPtr) {
            new Uint8Array(ex.memory.buffer, inPtr, fmtBytes.length).set(fmtBytes);
            const flags = kind === 'scanf' ? 1 : 0;
            const count = ex.hex_parse_format_specifiers(inPtr, fmtBytes.length, flags, outKindsPtr, capacity, outTotalPtr, outStatusPtr);
            const statusFlags = new DataView(ex.memory.buffer, outStatusPtr, 4).getUint32(0, true);
            const total = new DataView(ex.memory.buffer, outTotalPtr, 4).getUint32(0, true);
            // REG-CALL-REWRITE: %65$d overflows, %3$d has holes. Neither
            // proves the register types. Preserve the parser's truncated prefix.
            const invalid = 2 /* MALFORMED */ | 4 /* OVERFLOW_CAP */ | 16 /* POSITIONAL_HOLE */;
            if (count === total && count <= capacity && !(statusFlags & invalid)) {
              const kinds = new Uint8Array(ex.memory.buffer, outKindsPtr, count);
              const args = [];
              const regs = [];
              let needUintptr = false;
              let gi = fmtRegIndex + 1;
              let fi = 0;
              for (let k = 0; k < count; k += 1) {
                const ak = kinds[k];
                if (ak === 3) { // FP64
                  if (fi <= 7) { args.push(`d${fi}`); regs.push(`d${fi}`); fi += 1; }
                } else if (ak === 4) { // PTR_CSTR
                  if (gi <= 7) { args.push(`(const char *)(uintptr_t)x${gi}`); regs.push(`x${gi}`); needUintptr = true; gi += 1; }
                } else if (ak === 5) { // PTR_VOID
                  if (gi <= 7) {
                    if (kind === 'scanf') { args.push(`(void *)(uintptr_t)x${gi}`); needUintptr = true; }
                    else { args.push(`x${gi}`); }
                    regs.push(`x${gi}`);
                    gi += 1;
                  }
                } else if (ak === 6) { // PTR_INT
                  if (gi <= 7) { args.push(`(int *)(uintptr_t)x${gi}`); regs.push(`x${gi}`); needUintptr = true; gi += 1; }
                } else if (ak === 2) { // INT64
                  if (gi <= 7) { args.push(`x${gi}`); regs.push(`x${gi}`); gi += 1; }
                } else if (ak === 1) { // INT32
                  if (gi <= 7) { args.push(`(int)x${gi}`); regs.push(`x${gi}`); gi += 1; }
                } else {
                  autoWasmRequired('analysis', 'hex_parse_format_specifiers');
                }
              }
              recordWasmCall('analysis');
              return { args, regs, needUintptr };
            }
          }
        }
      } catch (err) {
        noteWasmFailure('analysis', ex, err);
      }
    }
  }
  // The caller consumes args immediately. An empty result would claim
  // the variadic call needs no additional arguments.
  autoWasmRequired('analysis', 'hex_parse_format_specifiers');
}

function extractInlinePrefixStmts(line, callMarker) {
  if (!callMarker || typeof line !== 'string') return [];
  const pos = line.indexOf(callMarker);
  if (pos <= 0) return [];
  return splitCallerPrefix(line, pos);
}

function splitCallerPrefix(line, pos) {
  // C2-008: x0 = "{"; is a single statement, as in the WASM scanner
  // (tests/decompiler/part3-c2.test.mjs).
  const stmts = [];
  let start = 0, quote = '';
  for (let i = 0; i < pos; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = '';
      else if (ch === '\\') i += 1;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '/' && line[i + 1] === '/') {
      break;
    } else if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end < 0 || end + 2 > pos) break;
      if (!line.slice(start, i).trim()) start = end + 2;
      i = end + 1;
    } else if (ch === '{' || ch === '}' ||
      (ch === ':' && line[i + 1] !== ':' && /^(?:case\b[^:]*|[A-Za-z_]\w*)$/.test(line.slice(start, i).trim()))) {
      // #10201: match the WASM barrier at control-flow joins, even if
      // the next write or call follows the label or brace on this line.
      stmts.length = 0;
      stmts.push('{');
      start = i + 1;
    } else if (ch === ';') {
      const stmt = line.slice(start, i).trim();
      if (stmt) stmts.push(stmt + ';');
      start = i + 1;
    }
  }
  const last = line.slice(start, pos).trim();
  // #10201: the last fragment in x0 = foo() is not a finished write.
  // Ignore comments between x0 and '=' too. Keep control barriers
  // such as if (ready()) before foo() (part3-c2.test.mjs).
  if (last && !/^[xd][0-7]\s*=(?!=)/.test(maskCCodeForUnkScan(last).trimStart())) stmts.push(last + ';');
  return stmts;
}

function resolveFormatStringBeforeLine(lines, lineIdx, fmtRegIndex, binaryCtx, callMarker = null) {
  const regName = `x${fmtRegIndex}`;
  const assignRe = new RegExp(`^\\s*${regName}\\s*=\\s*(.+);\\s*$`);
  const inspectStmt = (trimmed) => {
    if (!trimmed) return { done: false };
    if (trimmed === '{' || trimmed === '}' || trimmed.startsWith('return ') || trimmed.startsWith('goto ')) return { done: true, value: null };
    const m = trimmed.match(assignRe);
    if (!m) {
      if (trimmed.includes('sub_') && trimmed.includes('(')) return { done: true, value: null };
      return { done: false };
    }
    const rhs = m[1].trim();
    const litM = rhs.match(/"((?:\\.|[^"\\])*)"/);
    if (litM) return { done: true, value: unescapeCStringLiteral(litM[1]) };
    const globM = rhs.match(/(?:__hex_)?global_([0-9A-Fa-f]+)(?:_buf)?\b/);
    if (globM) {
      const s = readCStringFromBinary(BigInt(`0x${globM[1]}`), { ...binaryCtx, escape: false });
      if (s != null) return { done: true, value: s };
    }
    const hexM = rhs.match(/\b0x([0-9A-Fa-f]+)(?:ULL|UL|LL|U|L)?\b/);
    if (hexM) {
      const s = readCStringFromBinary(BigInt(`0x${hexM[1]}`), { ...binaryCtx, escape: false });
      if (s != null) return { done: true, value: s };
    }
    return { done: true, value: null };
  };
  const inlineStmts = extractInlinePrefixStmts(lines[lineIdx], callMarker);
  for (let k = inlineStmts.length - 1; k >= 0; k -= 1) {
    const res = inspectStmt(inlineStmts[k]);
    if (res.done) return res.value;
  }
  const stopLine = Math.max(0, lineIdx - 16);
  for (let i = lineIdx - 1; i >= stopLine; i -= 1) {
    const res = inspectStmt(lines[i].trim());
    if (res.done) return res.value;
  }
  return null;
}

// REG-ARG-SCAN-UNAVAILABLE (tests/wasm-phase1-bridge-parity.test.mjs):
// a skipped scan (e.g. 16 KiB of spaces before foo()) cannot establish
// zero writes. Keep it distinct from the engine's { found: false }.
export function inferCallerDefinedArgRegs(lines, lineIdx, callMarker = null, selector = false, autoWasm = false) {
  if (Array.isArray(lines) && lineIdx >= 0 && lineIdx < lines.length && getEngineMode() !== 'js' && isWasmBulkMemorySupported()) {
    const ex = getHexEngineExportsSafe();
    if (ex && typeof ex.hex_infer_caller_arg_regs === 'function') {
      try {
        const startLine = Math.max(0, lineIdx - 16);
        const sliceLines = lines.slice(startLine, lineIdx + 1);
        const curLine = sliceLines[sliceLines.length - 1] || '';
        const markerPos = callMarker ? curLine.indexOf(callMarker) : -1;
        const prefixText = sliceLines.slice(0, -1).join('\n') + (sliceLines.length > 1 ? '\n' : '');
        const prefixBytes = textEncoder.encode(prefixText);
        const curLinePrefix = markerPos > 0 ? curLine.slice(0, markerPos) : '';
        const curLinePrefixBytes = textEncoder.encode(curLinePrefix);
        const curLineBytes = textEncoder.encode(curLine);
        // #10201: supply bounded lexical context for comments crossing
        // the 16-line inference window. Never displace a line of evidence.
        const context = startLine > 0
          ? textEncoder.encode(lines.slice(Math.max(0, startLine - 16), startLine).join('\n') + '\n')
          : null;
        const size = prefixBytes.length + curLineBytes.length;
        const contextLen = context && context.length + size <= 16384 ? context.length : 0;
        const totalLen = contextLen + size;
        const callOffset = contextLen + prefixBytes.length + curLinePrefixBytes.length;
        if (totalLen > 0 && totalLen <= 16384) {
          resetEngineScratch(ex);
          const ptr = allocEngineScratch(ex, totalLen);
          if (ptr) {
            const mem = new Uint8Array(ex.memory.buffer, ptr, totalLen);
            if (contextLen) mem.set(context, 0);
            mem.set(prefixBytes, contextLen);
            mem.set(curLineBytes, contextLen + prefixBytes.length);
            const packed = ex.hex_infer_caller_arg_regs(ptr, totalLen, callOffset) >>> 0;
            recordWasmCall('analysis');
            // #10201 (wasm-phase1-bridge-parity.test.mjs): old engines
            // report only counts. An x3-only write on a current engine
            // explicitly disproves both flags, unlike missing evidence.
            // Honor positive flags from builds predating the marker too.
            const evidence = Boolean(packed & (1 << 19));
            return {
              intCount: packed & 0xff,
              fpCount: (packed >>> 8) & 0xff,
              found: ((packed >>> 16) & 1) !== 0,
              ...(selector && {
                contiguous: packed & (1 << 17) ? true : evidence ? false : null,
                receiverWritten: packed & (1 << 18) ? true : evidence ? false : null,
              }),
            };
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        noteWasmFailure('analysis', ex, err);
      }
    }
  }
  if (autoWasm || getEngineMode() === 'auto') autoWasmRequired('analysis', 'hex_infer_caller_arg_regs');
  return noteFallback('analysis', 'caller_arg_regs_unavailable');
}

function hasCallerX8WriteBeforeCall(lines, lineIdx, callMarker = null) {
  let sawX8 = false;
  const inspectStmt = (trimmed) => {
    if (!trimmed) return false;
    if (
      trimmed === '{'
      || trimmed === '}'
      || trimmed.startsWith('return ')
      || trimmed.startsWith('goto ')
      || /^[A-Za-z_][A-Za-z0-9_]*:\s*$/.test(trimmed)
    ) {
      return true;
    }
    if (/\b(?:sub_[0-9A-Fa-f]+|[A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*;$/.test(trimmed) && !trimmed.includes('__hex_')) {
      return true;
    }
    if (/^x8\s*=/.test(trimmed)) {
      sawX8 = true;
      return true;
    }
    return false;
  };
  const inlineStmts = extractInlinePrefixStmts(lines[lineIdx], callMarker);
  let stopped = false;
  for (let k = inlineStmts.length - 1; k >= 0; k -= 1) {
    if (inspectStmt(inlineStmts[k])) { stopped = true; break; }
  }
  if (!stopped) {
    const stopLine = Math.max(0, lineIdx - 16);
    for (let i = lineIdx - 1; i >= stopLine; i -= 1) {
      if (inspectStmt(lines[i].trim())) break;
    }
  }
  return sawX8;
}

export function scanArm64EntryArgRegs(bytes) {
  return scanArm64EntryArgRegsWasm(bytes, false, false) ?? null;
}

function isImmediateArm64Return(w) {
  return w === 0xD65F03C0 || w === 0xD65F0BFF || w === 0xD65F0FFF;
}

// Null allows separate caller/wrapper evidence. Undefined keeps the call
// unresolved when a scan failed or its bounded result cannot prove arity.
function scanArm64EntryArgRegsWasm(bytes, autoWasm, requireArity = true) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
  if (getEngineMode() !== 'js' && isWasmBulkMemorySupported()) {
    const ex = getHexEngineExportsSafe();
    if (ex && typeof ex.hex_scan_arm64_entry_arg_regs === 'function') {
      try {
        const copyLen = Math.min(256, bytes.length);
        resetEngineScratch(ex);
        const ptr = allocEngineScratch(ex, copyLen);
        if (ptr) {
          new Uint8Array(ex.memory.buffer, ptr, copyLen).set(bytes.subarray(0, copyLen));
          const packed = ex.hex_scan_arm64_entry_arg_regs(ptr, copyLen) >>> 0;
          recordWasmCall('analysis');
          if ((packed & 0x80000000) === 0) return null;
          const readInt = packed & 0xff;
          const readFp = (packed >>> 8) & 0xff;
          // REG-ARG-SCAN-WINDOW (scale-entry-arg-and-thunk.test.mjs):
          // 64 NOPs then ADD X0,X2,#1 and MOV X0,#0 then BL both report
          // zero reads. The ABI has no completion bit. Only an immediate
          // return establishes that the empty window ends the function.
          if (requireArity && !readInt && !readFp &&
              !isImmediateArm64Return(new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true))) {
            return undefined;
          }
          return {
            intCount: readInt ? (32 - Math.clz32(readInt)) : 0,
            fpCount: readFp ? (32 - Math.clz32(readFp)) : 0,
            isTailThunk: ((packed >>> 17) & 1) !== 0,
          };
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        noteWasmFailure('analysis', ex, err);
      }
    }
  }
  if (autoWasm || getEngineMode() === 'auto') autoWasmRequired('analysis', 'hex_scan_arm64_entry_arg_regs');
  noteFallback('analysis', 'entry_arg_regs_unavailable');
  return undefined;
}

function extractThinWrapperBranchTarget(bytes, baseAddr) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
  let baseBig;
  try {
    baseBig = BigInt(baseAddr ?? 0n);
  } catch {
    return null;
  }
  const limit = Math.min(16, Math.floor(bytes.length / 4));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < limit; i += 1) {
    const w = dv.getUint32(i * 4, true) >>> 0;
    if (w === 0 || w === 0xFFFFFFFF) return null;
    if (isImmediateArm64Return(w)) return null;
    // Disqualify indirect branches/calls and conditional branches
    if (
      ((w & 0xFFFFFC1F) >>> 0) === 0xD61F0000
      || ((w & 0xFFFFF81F) >>> 0) === 0xD61F081F
      || ((w & 0xFFFFF800) >>> 0) === 0xD71F0800
      || ((w & 0xFFFFFC1F) >>> 0) === 0xD63F0000
      || ((w & 0xFFFFF81F) >>> 0) === 0xD63F081F
      || ((w & 0xFFFFF800) >>> 0) === 0xD73F0800
      || ((w & 0xFF000010) >>> 0) === 0x54000000
      || ((w & 0x7E000000) >>> 0) === 0x34000000
      || ((w & 0x7E000000) >>> 0) === 0x36000000
    ) {
      return null;
    }
    // Unconditional B #imm26
    if (((w & 0xFC000000) >>> 0) === 0x14000000) {
      const imm = ((w & 0x03FFFFFF) << 6) >> 6;
      if (imm > 0 && imm < limit - i) {
        i = i + imm - 1;
        continue;
      }
      const target = baseBig + BigInt(i * 4) + BigInt(imm * 4);
      if (target === baseBig) return null;
      return { target, kind: 'b' };
    }
    // Direct BL #imm26: allow only if no subsequent calls or non-epilogue branches follow
    if (((w & 0xFC000000) >>> 0) === 0x94000000) {
      const imm = ((w & 0x03FFFFFF) << 6) >> 6;
      const target = baseBig + BigInt(i * 4) + BigInt(imm * 4);
      if (target === baseBig) return null;
      for (let j = i + 1; j < limit; j += 1) {
        const nw = dv.getUint32(j * 4, true) >>> 0;
        if (nw === 0 || nw === 0xFFFFFFFF) break;
        if (isImmediateArm64Return(nw)) break;
        if (((nw & 0xFFE0001F) >>> 0) === 0xD4200000) break; // BRK
        if (
          ((nw & 0xFC000000) >>> 0) === 0x94000000
          || ((nw & 0xFC000000) >>> 0) === 0x14000000
          || ((nw & 0xFFFFFC1F) >>> 0) === 0xD61F0000
          || ((nw & 0xFFFFF81F) >>> 0) === 0xD61F081F
          || ((nw & 0xFFFFF800) >>> 0) === 0xD71F0800
          || ((nw & 0xFFFFFC1F) >>> 0) === 0xD63F0000
          || ((nw & 0xFFFFF81F) >>> 0) === 0xD63F081F
          || ((nw & 0xFFFFF800) >>> 0) === 0xD73F0800
          || ((nw & 0xFF000010) >>> 0) === 0x54000000
          || ((nw & 0x7E000000) >>> 0) === 0x34000000
          || ((nw & 0x7E000000) >>> 0) === 0x36000000
        ) {
          return null;
        }
      }
      return { target, kind: 'bl' };
    }
  }
  return null;
}

function resolveThinWrapperArgSpec(startAddr, initialBytes, { symbolFor, readBytes, fileBytes, sections, argRegCache, autoWasm }) {
  const visited = new Set([startAddr]);
  let curAddr = startAddr;
  let curBytes = initialBytes;
  let resolvedTargetSym = null;
  for (let hop = 0; hop < 2; hop += 1) {
    if (!(curBytes instanceof Uint8Array) || curBytes.length < 4) break;
    const next = extractThinWrapperBranchTarget(curBytes, curAddr);
    if (!next || visited.has(next.target)) break;
    visited.add(next.target);
    let nextSym = null;
    if (typeof symbolFor === 'function') {
      try { nextSym = symbolFor(next.target) || null; } catch { recordFallback('hex-engine-bridge:next_symbol'); }
    }
    if (nextSym && !resolvedTargetSym) resolvedTargetSym = nextSym;
    if (nextSym) {
      const abi = lookupCallAbi(nextSym, autoWasm);
      if (abi === undefined) return { unavailable: true };
      if (
        abi
        && !abi.isVariadic
        && !abi.isObjcMsgSendStub
        && abi.fixedFpArgs === 0
        && (abi.fixedIntArgs > 0 || abi.isVoidReturn || abi.isInLibcSpecs || abi.isStdDeclared)
      ) {
        return {
          intCount: abi.fixedIntArgs,
          fpCount: 0,
          proven: true,
          isTailThunk: false,
          retVoid: abi.isVoidReturn,
          resolvedTargetSym: nextSym,
        };
      }
    }
    const nextKey = next.target.toString(16);
    let nextScanned = argRegCache && argRegCache.has(nextKey) ? argRegCache.get(nextKey) : undefined;
    let nextBytes = null;
    if (nextScanned === undefined) {
      nextBytes = readBinaryBytesAt(next.target, 256, { readBytes, fileBytes, sections });
      nextScanned = scanArm64EntryArgRegsWasm(nextBytes, autoWasm);
      if (nextScanned === undefined) return { unavailable: true };
      // REG-ARG-SCAN-CACHE: a later read may supply the missing target.
      if (nextScanned) setBoundedCacheEntry(argRegCache, nextKey, nextScanned, MAX_CACHED_ARGREGS_PER_BINARY);
    }
    if (nextScanned && !nextScanned.isTailThunk) {
      return {
        intCount: nextScanned.intCount,
        fpCount: nextScanned.fpCount,
        proven: true,
        isTailThunk: false,
        resolvedTargetSym,
      };
    }
    if (!nextBytes) {
      nextBytes = readBinaryBytesAt(next.target, 256, { readBytes, fileBytes, sections });
    }
    curAddr = next.target;
    curBytes = nextBytes;
  }
  return resolvedTargetSym ? { resolvedTargetSym } : null;
}

function extractIndirectBranchTableVas(words, baseAddr) {
  if (!words || typeof words.length !== 'number' || words.length === 0) return [];
  let baseAddrBig;
  try {
    baseAddrBig = BigInt(baseAddr ?? 0n);
  } catch {
    return [];
  }
  const prioritized = [];
  const candidates = [];
  const count = words.length >>> 0;
  for (let i = 0; i < count; i += 1) {
    const w = words[i] >>> 0;
    const isBr = ((w & 0xFFFFFC1F) >>> 0) === 0xD61F0000
      || ((w & 0xFFFFF81F) >>> 0) === 0xD61F081F
      || ((w & 0xFFFFF800) >>> 0) === 0xD71F0800;
    if (!isBr) continue;
    const start = Math.max(0, i - 24);
    const adrpPage = new Map();
    const regVa = new Map();
    for (let k = start; k < i; k += 1) {
      const iw = words[k] >>> 0;
      const ipc = baseAddrBig + BigInt(k * 4);
      if (((iw & 0x9F000000) >>> 0) === 0x90000000) {
        const rd = iw & 31;
        const immhi = (iw >>> 5) & 0x7FFFF;
        const immlo = (iw >>> 29) & 3;
        const imm21 = (immhi << 2) | immlo;
        const s21 = (imm21 & 0x100000) !== 0 ? (imm21 - 0x200000) : imm21;
        const page = (ipc & ~0xFFFn) + (BigInt(s21) << 12n);
        adrpPage.set(rd, page);
        regVa.set(rd, page);
      } else if (((iw & 0x9F000000) >>> 0) === 0x10000000) {
        const rd = iw & 31;
        const immhi = (iw >>> 5) & 0x7FFFF;
        const immlo = (iw >>> 29) & 3;
        const imm21 = (immhi << 2) | immlo;
        const s21 = (imm21 & 0x100000) !== 0 ? (imm21 - 0x200000) : imm21;
        const va = ipc + BigInt(s21);
        regVa.set(rd, va);
        candidates.push(va);
      } else if (
        ((iw & 0x1F800000) >>> 0) === 0x11000000
        && ((iw >>> 30) & 1) === 0
        && ((iw >>> 29) & 1) === 0
      ) {
        const rd = iw & 31;
        const rn = (iw >>> 5) & 31;
        const sh = (iw >>> 22) & 1;
        const imm = BigInt(((iw >>> 10) & 0xFFF) << (sh ? 12 : 0));
        if (adrpPage.has(rn)) {
          const va = adrpPage.get(rn) + imm;
          regVa.set(rd, va);
          candidates.push(va);
        }
      } else if (((iw & 0x3B200C00) >>> 0) === 0x38200800 && ((iw >>> 26) & 1) === 0) {
        const rn = (iw >>> 5) & 31;
        if (regVa.has(rn)) {
          prioritized.push(regVa.get(rn));
        }
      }
    }
    for (const va of adrpPage.values()) candidates.push(va);
  }
  const seen = new Set();
  const out = [];
  for (const va of [...prioritized, ...candidates]) {
    const key = va.toString(16);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(va);
    }
  }
  return out;
}

// REG-IR-RODATA (test_arm64_general_emit_native, wave3-wasm-engine-bridge):
// a pointer array in writable data can change before BR. A relocatable
// table becomes read-only only when PT_GNU_RELRO covers the same file bytes.
function elfTableIsReadOnly(file, sec) {
  if (sec.type !== 1 || (sec.flags & 0xc06n) !== 2n) return false; // allocated PROGBITS, no TLS/code/compression
  if (!(sec.flags & 1n)) return true;
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const off = Number(dv.getBigUint64(32, true));
  const stride = dv.getUint16(54, true);
  const count = dv.getUint16(56, true);
  if (off < 64 || stride < 56 || off + stride * count > file.length) return false;
  for (let i = 0; i < count; i++) {
    const p = off + i * stride;
    if (dv.getUint32(p, true) !== 0x6474e552) continue;
    const delta = sec.addr - dv.getBigUint64(p + 16, true);
    if (delta >= 0n && dv.getBigUint64(p + 8, true) + delta === sec.offset &&
        delta + sec.size <= dv.getBigUint64(p + 32, true) &&
        delta + sec.size <= dv.getBigUint64(p + 40, true)) return true;
  }
  return false;
}

function findRodataSlice({ fileBytes, sections, readBytes, words, baseAddr }) {
  const MAX_RODATA_BYTES = 256 * 1024;
  const targetVas = extractIndirectBranchTableVas(words, baseAddr);
  const elfInfo = parseElf64SectionsAndSyms(fileBytes);
  if (elfInfo && fileBytes instanceof Uint8Array) {
    /** @param {any} sec @param {bigint | null | undefined} focusVa */
    const buildElfSlice = (sec, focusVa) => {
      if (!sec || sec.size <= 0n || sec.addr <= 0n || !elfTableIsReadOnly(fileBytes, sec)) return null;
      let baseDelta = 0n;
      if (focusVa != null && Number(sec.size) > MAX_RODATA_BYTES && focusVa > sec.addr) {
        const delta = focusVa - sec.addr;
        baseDelta = delta > 4096n ? ((delta - 4096n) & ~0xFFFn) : 0n;
      }
      const sliceVaLo = sec.addr + baseDelta;
      const off = Number(sec.offset + baseDelta);
      const avail = Number(sec.size - baseDelta);
      const len = Math.min(MAX_RODATA_BYTES, avail, Math.max(0, fileBytes.length - off));
      if (off < 0 || len <= 0) return null;
      const sliceVaHi = sliceVaLo + BigInt(len);
      let sliceBytes = fileBytes.subarray(off, off + len);
      const relocs = elfInfo.relativeRelocs;
      if (Array.isArray(relocs) && relocs.length > 0) {
        let writable = null;
        let sdv = null;
        for (const rel of relocs) {
          if (rel.offset >= sliceVaLo && rel.offset + 8n <= sliceVaHi) {
            if (!writable) {
              writable = new Uint8Array(len);
              writable.set(sliceBytes);
              sdv = new DataView(writable.buffer, writable.byteOffset, writable.byteLength);
            }
            const relOff = Number(rel.offset - sliceVaLo);
            if (relOff >= 0 && relOff + 8 <= len) {
              sdv.setBigUint64(relOff, BigInt.asUintN(64, rel.addend), true);
            }
          }
        }
        if (writable) sliceBytes = writable;
      }
      return { vaLo: sliceVaLo, vaHi: sliceVaHi, bytes: sliceBytes };
    };

    for (const tva of targetVas) {
      const matched = elfInfo.secs.find((s) => s.type !== 8 && s.size > 0n && s.addr > 0n && tva >= s.addr && tva < s.addr + s.size);
      if (matched) {
        const res = buildElfSlice(matched, tva);
        if (res) return res;
      }
    }

    const exact = elfInfo.secs.find((s) => s.name === '.rodata' && s.type !== 8 && s.size > 0n && s.addr > 0n);
    const sec = exact || elfInfo.secs.find((s) => s.name.startsWith('.rodata') && s.type !== 8 && s.size > 0n && s.addr > 0n);
    // Authoritative ELF flags take precedence over generic section hints.
    return sec ? buildElfSlice(sec, null) : null;
  }
  if (Array.isArray(sections)) {
    /** @param {any} sec @param {bigint | null | undefined} focusVa */
    const readGenericSec = (sec, focusVa) => {
      if (!sec || sec.zerofill || sec.nobits || sec.writable === true || sec.isWritable === true ||
          sec.perms?.write === true || String(sec.permissions ?? sec.perm ?? '').includes('w')) return null;
      const readOnly = sec.readOnly === true || sec.readonly === true || sec.writable === false ||
        sec.isWritable === false || sec.perms?.write === false || sec.permissions === 'r--' || sec.perm === 'r--';
      if (!readOnly) return null;
      let start, size, foff;
      try {
        start = BigInt(sec.address ?? sec.vmAddr ?? sec.addr ?? 0);
        size = BigInt(sec.size ?? 0);
        foff = sec.fileOffset != null ? BigInt(sec.fileOffset) : (sec.offset != null ? BigInt(sec.offset) : null);
      } catch {
        return null;
      }
      if (size <= 0n || start <= 0n) return null;
      let baseDelta = 0n;
      if (focusVa != null && Number(size) > MAX_RODATA_BYTES && focusVa > start) {
        const delta = focusVa - start;
        baseDelta = delta > 4096n ? ((delta - 4096n) & ~0xFFFn) : 0n;
      }
      const sliceStart = start + baseDelta;
      const take = Math.min(MAX_RODATA_BYTES, Number(size - baseDelta));
      if (fileBytes instanceof Uint8Array && foff != null) {
        const off = Number(foff + baseDelta);
        const len = Math.min(take, Math.max(0, fileBytes.length - off));
        if (off >= 0 && len > 0) {
          return { vaLo: sliceStart, vaHi: sliceStart + BigInt(len), bytes: fileBytes.subarray(off, off + len) };
        }
      }
      if (typeof readBytes === 'function') {
        try {
          const raw = readBytes(sliceStart, take);
          if (raw && raw.length > 0) {
            const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
            return { vaLo: sliceStart, vaHi: sliceStart + BigInt(u8.length), bytes: u8 };
          }
        } catch { recordFallback('hex-engine-bridge:read_slice'); }
      }
      return null;
    };

    for (const tva of targetVas) {
      const matched = sections.find((s) => {
        if (!s) return false;
        try {
          const start = BigInt(s.address ?? s.vmAddr ?? s.addr ?? 0);
          const size = BigInt(s.size ?? 0);
          return size > 0n && start > 0n && tva >= start && tva < start + size;
        } catch {
          return false;
        }
      });
      if (matched) {
        const res = readGenericSec(matched, tva);
        if (res) return res;
      }
    }

    const priorityNames = ['.rodata', '.data.rel.ro', '__cstring', '__const', '__text'];
    for (const targetName of priorityNames) {
      const sec = sections.find((s) => {
        if (!s) return false;
        const raw = String(s.name ?? s.sectname ?? '');
        const bare = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
        return bare === targetName || (targetName === '.rodata' && bare.startsWith('.rodata.'));
      });
      const res = readGenericSec(sec, null);
      if (res) return res;
    }
  }
  return null;
}

function extractObjcIvarLabel(rawSym) {
  if (typeof rawSym !== 'string' || !rawSym) return null;
  const idx = rawSym.indexOf('OBJC_IVAR_$_');
  if (idx < 0) return null;
  return rawSym.slice(idx);
}

function resolveObjcIvarGlobals(text, symbolFor) {
  if (typeof symbolFor !== 'function' || !text.includes('global_')) return text;
  const replacements = new Map();
  const re = /\bglobal_([0-9A-Fa-f]+)\b/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const hex = m[1];
    if (replacements.has(hex)) continue;
    let rawSym = null;
    try { rawSym = symbolFor(BigInt(`0x${hex}`)); } catch { recordFallback('hex-engine-bridge:address_symbol'); }
    const ivar = extractObjcIvarLabel(rawSym);
    if (ivar) replacements.set(hex, ivar);
  }
  if (replacements.size === 0) return text;
  let out = text;
  for (const [hex, ivar] of replacements.entries()) {
    const declRe = new RegExp(`^static\\s+(?:const\\s+)?uint64\\s+global_${hex}\\s*=\\s*0;\\n?`, 'gm');
    out = out.replace(declRe, `/* ${ivar} @ 0x${hex} */\n`);
    out = out.replace(new RegExp(`\\bglobal_${hex}\\b`, 'g'), ivar);
  }
  return out;
}

const OUTER_FN_SIG_LINE_RE = /^([A-Za-z_][A-Za-z0-9_\s*]*?(?:\s+|\*))\s*([A-Za-z_][A-Za-z0-9_]*|[-+]\[[^\]]+\])\((.*)\)((?:\s*(?:\/\/.*|\/\*.*\*\/\s*))?)$/;
const OUTER_FN_SIG_LINE_KR_RE = /^([A-Za-z_][A-Za-z0-9_\s*]*?(?:\s+|\*))\s*([A-Za-z_][A-Za-z0-9_]*|[-+]\[[^\]]+\])\((.*)\)\s*\{((?:\s*(?:\/\/.*|\/\*.*\*\/\s*))?)$/;
const ALLMAN_OPEN_BRACE_LINE_RE = /^\s*\{(?:\s*(?:\/\/.*|\/\*.*\*\/\s*))?$/;
const OUTER_FN_NON_SIG_NAMES = new Set(['if', 'for', 'while', 'switch', 'return', 'sizeof', 'else', 'do']);

function findOuterFunctionSigInfo(lines, preferredName = '') {
  const pref = typeof preferredName === 'string' ? preferredName.trim() : '';
  let fallback = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || /^\s*(?:static|extern|typedef)\b/.test(line)) continue;
    let match = null;
    let isKR = false;
    if (i + 1 < lines.length && ALLMAN_OPEN_BRACE_LINE_RE.test(lines[i + 1])) {
      match = line.match(OUTER_FN_SIG_LINE_RE);
    }
    if (!match) {
      match = line.match(OUTER_FN_SIG_LINE_KR_RE);
      if (match) isKR = true;
    }
    if (!match || OUTER_FN_NON_SIG_NAMES.has(match[2].trim())) continue;
    const info = {
      sigIdx: i,
      bodyStartIdx: isKR ? i + 1 : i + 2,
      openBraceIdx: isKR ? i : i + 1,
      isKR,
      match,
    };
    if (pref && match[2].trim() === pref) return info;
    fallback = info;
  }
  return fallback;
}

function findFunctionCloseLineIndex(lines, openBraceIdx) {
  if (!Array.isArray(lines) || openBraceIdx < 0 || openBraceIdx >= lines.length) return -1;
  let depth = 0;
  let inBlockComment = false;
  for (let i = openBraceIdx; i < lines.length; i += 1) {
    const line = lines[i];
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (inBlockComment) {
        if (ch === '*' && line[j + 1] === '/') { inBlockComment = false; j += 1; }
        continue;
      }
      if (ch === '/' && line[j + 1] === '*') { inBlockComment = true; j += 1; continue; }
      if (ch === '/' && line[j + 1] === '/') break;
      if (ch === '"' || ch === "'") {
        const q = ch;
        j += 1;
        while (j < line.length) {
          if (line[j] === '\\' && j + 1 < line.length) { j += 2; continue; }
          if (line[j] === q) break;
          j += 1;
        }
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}' && depth > 0) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function formatGeneralObjcOutput(text, rawName, preserveCustomName = false) {
  if (!rawName || (!rawName.startsWith('-[') && !rawName.startsWith('+['))) return text;
  const lines = text.split('\n');
  const sigInfo = findOuterFunctionSigInfo(lines, rawName);
  if (!sigInfo) return text;
  const { sigIdx, bodyStartIdx, isKR, match: sigMatch } = sigInfo;
  const retType = sigMatch[1].trim();
  const existingName = sigMatch[2].trim();
  const existingParams = sigMatch[3].trim();
  const trailingComment = sigMatch[4] || '';
  if (existingParams.startsWith('id self, SEL _cmd')) return text;

  const extraParams = [];
  if (existingParams && existingParams !== 'void') {
    const parts = existingParams.split(',').map((s) => s.trim()).filter(Boolean);
    for (let i = 2; i < parts.length; i += 1) {
      extraParams.push(parts[i]);
    }
  }
  const objcParams = ['id self', 'SEL _cmd', ...extraParams].join(', ');
  const outName = preserveCustomName ? existingName : rawName;
  lines[sigIdx] = isKR
    ? `${retType} ${outName}(${objcParams}) {${trailingComment}`
    : `${retType} ${outName}(${objcParams})${trailingComment}`;

  let inBlockComment = false;
  const isIdentChar = (c) => /[A-Za-z0-9_$]/.test(c);
  const splitLineComment = (ln) => {
    let j = 0;
    let blk = inBlockComment;
    while (j < ln.length) {
      const ch = ln[j];
      if (blk) {
        if (ch === '*' && ln[j + 1] === '/') { blk = false; j += 2; continue; }
        j += 1;
        continue;
      }
      if (ch === '/' && ln[j + 1] === '*') { blk = true; j += 2; continue; }
      if (ch === '/' && ln[j + 1] === '/') {
        return [ln.slice(0, j), ln.slice(j)];
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        j += 1;
        while (j < ln.length) {
          if (ln[j] === '\\' && j + 1 < ln.length) { j += 2; continue; }
          if (ln[j] === q) { j += 1; break; }
          j += 1;
        }
        continue;
      }
      j += 1;
    }
    return [ln, ''];
  };
  const replaceObjcArgIdents = (code) => {
    let out = '';
    let j = 0;
    while (j < code.length) {
      const ch = code[j];
      if (inBlockComment) {
        const end = code.indexOf('*/', j);
        if (end < 0) {
          out += code.slice(j);
          return out;
        }
        out += code.slice(j, end + 2);
        j = end + 2;
        inBlockComment = false;
        continue;
      }
      if (ch === '/' && code[j + 1] === '*') {
        inBlockComment = true;
        out += '/*';
        j += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        let k = j + 1;
        while (k < code.length) {
          if (code[k] === '\\' && k + 1 < code.length) { k += 2; continue; }
          if (code[k] === q) { k += 1; break; }
          k += 1;
        }
        out += code.slice(j, k);
        j = k;
        continue;
      }
      if (ch === 'a' && (code[j + 1] === '1' || code[j + 1] === '2')) {
        const prev = j > 0 ? code[j - 1] : '';
        const next = j + 2 < code.length ? code[j + 2] : '';
        if (!isIdentChar(prev) && !isIdentChar(next)) {
          out += code[j + 1] === '1' ? 'self' : '_cmd';
          j += 2;
          continue;
        }
      }
      out += ch;
      j += 1;
    }
    return out;
  };
  for (let i = bodyStartIdx; i < lines.length; i += 1) {
    const [codePart, commentSuffix] = splitLineComment(lines[i]);
    let nextCode;
    if (!inBlockComment && /^\s*uint64\s+x0\s*=\s*a1;\s*$/.test(codePart)) {
      nextCode = codePart.replace(/\ba1\b/, '(uint64)(uintptr_t)self');
    } else if (!inBlockComment && /^\s*uint64\s+x1\s*=\s*a2;\s*$/.test(codePart)) {
      nextCode = codePart.replace(/\ba2\b/, '(uint64)(uintptr_t)_cmd');
    } else {
      nextCode = replaceObjcArgIdents(codePart);
    }
    lines[i] = `${nextCode}${commentSuffix}`;
  }

  const preludeAdds = [];
  if (!text.includes('typedef __UINTPTR_TYPE__ uintptr_t;') && lines.some((l) => l.includes('uintptr_t'))) {
    preludeAdds.push('typedef __UINTPTR_TYPE__ uintptr_t;');
  }
  if (!text.includes('typedef void * id;')) preludeAdds.push('typedef void * id;');
  if (!text.includes('typedef void * SEL;')) preludeAdds.push('typedef void * SEL;');
  if (preludeAdds.length > 0) {
    lines.splice(sigIdx, 0, ...preludeAdds);
  }
  return lines.join('\n');
}

function isSafeCIdent(name) {
  return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !/^(?:void|int|char|short|long|float|double|return|if|else|for|while|do|switch|case|default|break|continue|goto|sizeof|typedef|struct|union|enum|const|volatile|static|extern|register|auto|signed|unsigned)$/.test(name);
}

const C_TYPE_IDENT_SET = new Set([
  'void', 'int', 'char', 'short', 'long', 'float', 'double', 'signed', 'unsigned', 'bool', '_Bool',
  'uint8_t', 'int8_t', 'uint16_t', 'int16_t', 'uint32_t', 'int32_t', 'uint64_t', 'int64_t',
  'uintptr_t', 'intptr_t', 'size_t', 'ssize_t', 'ptrdiff_t',
  'uint8', 'int8', 'uint16', 'int16', 'uint32', 'int32', 'uint64', 'int64', 'id', 'SEL',
]);

const PROTO_STD_TYPEDEFS = [
  ['uint64_t', 'typedef __UINT64_TYPE__ uint64_t;', '<stdint.h>'],
  ['int64_t', 'typedef __INT64_TYPE__ int64_t;', '<stdint.h>'],
  ['uint32_t', 'typedef __UINT32_TYPE__ uint32_t;', '<stdint.h>'],
  ['int32_t', 'typedef __INT32_TYPE__ int32_t;', '<stdint.h>'],
  ['uint16_t', 'typedef __UINT16_TYPE__ uint16_t;', '<stdint.h>'],
  ['int16_t', 'typedef __INT16_TYPE__ int16_t;', '<stdint.h>'],
  ['uint8_t', 'typedef __UINT8_TYPE__ uint8_t;', '<stdint.h>'],
  ['int8_t', 'typedef __INT8_TYPE__ int8_t;', '<stdint.h>'],
  ['uintptr_t', 'typedef __UINTPTR_TYPE__ uintptr_t;', '<stdint.h>'],
  ['intptr_t', 'typedef __INTPTR_TYPE__ intptr_t;', '<stdint.h>'],
  ['size_t', 'typedef __SIZE_TYPE__ size_t;', '<stddef.h>'],
  ['ptrdiff_t', 'typedef __PTRDIFF_TYPE__ ptrdiff_t;', '<stddef.h>'],
  ['ssize_t', 'typedef __INTPTR_TYPE__ ssize_t;', '<sys/types.h>'],
  ['uint64', 'typedef __UINT64_TYPE__ uint64;', null],
  ['int64', 'typedef __INT64_TYPE__ int64;', null],
  ['uint32', 'typedef __UINT32_TYPE__ uint32;', null],
  ['int32', 'typedef __INT32_TYPE__ int32;', null],
  ['uint16', 'typedef __UINT16_TYPE__ uint16;', null],
  ['int16', 'typedef __INT16_TYPE__ int16;', null],
  ['uint8', 'typedef __UINT8_TYPE__ uint8;', null],
  ['int8', 'typedef __INT8_TYPE__ int8;', null],
  ['bool', 'typedef _Bool bool;', '<stdbool.h>'],
  ['id', 'typedef void * id;', null],
  ['SEL', 'typedef void * SEL;', null],
];

function extractCParamName(paramDecl) {
  const s = String(paramDecl || '').replace(/\[[^\]]*\]/g, '').trim();
  if (!s || s === 'void' || s === '...') return null;
  const m = s.match(/^(?:.+?[\s*])([A-Za-z_][A-Za-z0-9_]*)$/);
  if (!m) return null;
  const name = m[1];
  if (!isSafeCIdent(name) || C_TYPE_IDENT_SET.has(name)) return null;
  return name;
}

function collectDeclaredLocalIdents(bodyLines) {
  const declared = new Set();
  const declRe = /^\s*(?:(?:const|volatile|static|register|unsigned|signed|struct\s+[A-Za-z_][A-Za-z0-9_]*|union\s+[A-Za-z_][A-Za-z0-9_]*|enum\s+[A-Za-z_][A-Za-z0-9_]*)\s+)*([A-Za-z_][A-Za-z0-9_]*)[\s*]+([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|;|\[|,)/;
  const nonDeclKw = new Set(['return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'goto', 'break', 'continue', 'typedef']);
  for (const line of bodyLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
    const m = trimmed.match(declRe);
    if (!m) continue;
    if (nonDeclKw.has(m[1])) continue;
    if (isSafeCIdent(m[2])) declared.add(m[2]);
  }
  return declared;
}

function replaceCIdentifiersSafely(code, renameMap) {
  if (!renameMap || renameMap.size === 0) return code;
  let out = '';
  let i = 0;
  const n = code.length;
  let prevNonWs = '';
  let prevWasArrow = false;
  let prevIdent = '';
  const isIdentStart = (ch) => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
  const isIdentPart = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9');

  while (i < n) {
    const ch = code[i];
    // Line comment
    if (ch === '/' && i + 1 < n && code[i + 1] === '/') {
      const end = code.indexOf('\n', i + 2);
      const next = end < 0 ? n : end + 1;
      out += code.slice(i, next);
      i = next;
      continue;
    }
    // Block comment
    if (ch === '/' && i + 1 < n && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      const next = end < 0 ? n : end + 2;
      out += code.slice(i, next);
      i = next;
      continue;
    }
    // String or char literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === '\\' && j + 1 < n) {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += code.slice(i, j);
      i = j;
      prevNonWs = quote;
      prevWasArrow = false;
      prevIdent = '';
      continue;
    }
    // Identifier
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(code[j])) j += 1;
      const ident = code.slice(i, j);
      const isMemberAccess = prevNonWs === '.' || prevWasArrow;
      const isGotoTarget = prevIdent === 'goto';
      if (!isMemberAccess && !isGotoTarget && renameMap.has(ident)) {
        out += renameMap.get(ident);
      } else {
        out += ident;
      }
      i = j;
      prevNonWs = 'I';
      prevWasArrow = false;
      prevIdent = ident;
      continue;
    }
    // Arrow operator ->
    if (ch === '-' && i + 1 < n && code[i + 1] === '>') {
      out += '->';
      i += 2;
      prevNonWs = '>';
      prevWasArrow = true;
      prevIdent = '';
      continue;
    }
    out += ch;
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      prevNonWs = ch;
      prevWasArrow = false;
      prevIdent = '';
    }
    i += 1;
  }
  return out;
}

const C_TYPE_QUALIFIERS = new Set(['const', 'volatile', 'restrict']);

function sanitizeCPrototypeType(rawType, { allowVoid = false } = {}) {
  const trimmed = typeof rawType === 'string' ? rawType.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) return allowVoid ? 'void' : 'uint64';
  const isPointerLike = /\*/.test(trimmed);
  if (/[^A-Za-z0-9_*\s]/.test(trimmed)) {
    return isPointerLike ? 'void *' : 'uint64';
  }
  const tokens = trimmed.replace(/\*/g, ' * ').trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return allowVoid ? 'void' : 'uint64';
  let sawBase = false;
  let sawStar = false;
  let hasVoid = false;
  for (const tok of tokens) {
    if (tok === '*') {
      if (!sawBase) return 'void *';
      sawStar = true;
      continue;
    }
    if (C_TYPE_QUALIFIERS.has(tok)) continue;
    if (!sawStar && C_TYPE_IDENT_SET.has(tok)) {
      sawBase = true;
      if (tok === 'void') hasVoid = true;
      continue;
    }
    return isPointerLike ? 'void *' : 'uint64';
  }
  if (!sawBase) return isPointerLike ? 'void *' : 'uint64';
  if (!sawStar && hasVoid) {
    return allowVoid ? 'void' : 'uint64';
  }
  return trimmed;
}

function applyFunctionPrototypeToC(text, proto) {
  if (!proto || typeof proto !== 'object') return text;
  const params = Array.isArray(proto.params) ? proto.params : [];
  const rawProtoName = typeof proto.name === 'string' ? proto.name.trim() : '';
  let retType = sanitizeCPrototypeType(proto.returnType, { allowVoid: true });
  // Incomplete DWARF concrete DIE (missing DW_AT_name / DW_AT_abstract_origin) defaults
  // to `{ name: null, returnType: 'void', params: [] }`; never clobber a real signature with it.
  if (!rawProtoName && params.length === 0 && retType === 'void') return text;
  const lines = text.split('\n');
  const sigInfo = findOuterFunctionSigInfo(lines, rawProtoName);
  if (!sigInfo) return text;
  const { sigIdx, bodyStartIdx, openBraceIdx, isKR, match: sigMatch } = sigInfo;
  const origRetType = sigMatch[1].trim();
  if (!rawProtoName && retType === 'void' && origRetType && origRetType !== 'void') {
    retType = origRetType;
  }
  const isPtrRet = /\*/.test(retType);
  const fnName = (rawProtoName && isSafeCIdent(rawProtoName) && sigMatch[2].startsWith('sub_'))
    ? rawProtoName
    : sigMatch[2];

  const origParamsRaw = sigMatch[3].trim();
  const origParamDecls = (origParamsRaw && origParamsRaw !== 'void')
    ? origParamsRaw.split(',').map((part) => part.trim()).filter(Boolean)
    : [];
  const origParamNames = origParamDecls.map((part) => extractCParamName(part));

  let closeIdx = findFunctionCloseLineIndex(lines, openBraceIdx);
  const declaredLocals = closeIdx > bodyStartIdx
    ? collectDeclaredLocalIdents(lines.slice(bodyStartIdx, closeIdx))
    : new Set();

  // Pre-collect trailing original parameter names still referenced in body so
  // partial DWARF params cannot collide with them and silently drop them.
  const trailingPreserved = [];
  const reservedTrailingNames = new Set();
  if (origParamDecls.length > params.length && closeIdx > bodyStartIdx) {
    const rawBodyStr = lines.slice(bodyStartIdx, closeIdx).join('\n');
    for (let idx = params.length; idx < origParamDecls.length; idx += 1) {
      const origName = origParamNames[idx];
      if (!origName || declaredLocals.has(origName)) continue;
      if (new RegExp(`\\b${origName}\\b`).test(rawBodyStr)) {
        reservedTrailingNames.add(origName);
        trailingPreserved.push({ decl: origParamDecls[idx], type: null, name: origName, origName });
      }
    }
  }

  const usedParamNames = new Set();
  const paramEntries = params.map((p, idx) => {
    const pType = sanitizeCPrototypeType(p?.type, { allowVoid: false });
    const origName = origParamNames[idx] || null;
    let pName = isSafeCIdent(p?.name) ? p.name : (origName || `a${idx + 1}`);
    if ((declaredLocals.has(pName) && pName !== origName) || usedParamNames.has(pName) || reservedTrailingNames.has(pName)) {
      let cand = `${pName}_arg`;
      while (declaredLocals.has(cand) || usedParamNames.has(cand) || reservedTrailingNames.has(cand)) cand = `${cand}_`;
      pName = cand;
    }
    usedParamNames.add(pName);
    return { type: pType, name: pName, origName };
  });
  for (const tp of trailingPreserved) {
    if (!usedParamNames.has(tp.name)) {
      usedParamNames.add(tp.name);
      paramEntries.push(tp);
    }
  }
  const paramListStr = paramEntries.length > 0
    ? paramEntries.map((p) => (p.decl ? p.decl : `${p.type} ${p.name}`)).join(', ')
    : 'void';
  lines[sigIdx] = isKR
    ? `${retType} ${fnName}(${paramListStr}) {${sigMatch[4] || ''}`
    : `${retType} ${fnName}(${paramListStr})${sigMatch[4] || ''}`;

  let needsUintptr = false;
  if (closeIdx > bodyStartIdx) {
    const rawBodyForRename = lines.slice(bodyStartIdx, closeIdx).join('\n');
    const renameMap = new Map();
    const ptrShadowDecls = [];
    const ptrParamNames = paramEntries
      .filter((p) => typeof p.type === 'string' && /\*/.test(p.type))
      .map((p) => p.name);

    for (let idx = 0; idx < paramEntries.length; idx += 1) {
      const { type: pType, name: newName, origName } = paramEntries[idx];
      if (!origName || declaredLocals.has(origName)) continue;
      const origDecl = origParamDecls[idx] || '';
      const origWasPtr = /\*/.test(origDecl);
      const newIsPtr = typeof pType === 'string' && /\*/.test(pType);
      const usedInBody = new RegExp(`\\b${origName}\\b`).test(rawBodyForRename);
      if (newIsPtr && !origWasPtr && usedInBody) {
        // Original WASM body treats this parameter as an integer (uint64);
        // cast via uintptr_t so arithmetic, assignments, and returns pass -Werror=int-conversion.
        const isAssigned = new RegExp(`\\b${origName}\\s*(?:[+*/%&|^-]|<<|>>)?=(?!=)`).test(rawBodyForRename);
        if (isAssigned) {
          let shadow = `${newName}_val`;
          while (declaredLocals.has(shadow) || usedParamNames.has(shadow)) shadow = `${shadow}_`;
          ptrShadowDecls.push(`    uint64 ${shadow} = (uint64)(uintptr_t)${newName};`);
          renameMap.set(origName, shadow);
        } else {
          renameMap.set(origName, `((uint64)(uintptr_t)${newName})`);
        }
        needsUintptr = true;
      } else if (origName !== newName) {
        renameMap.set(origName, newName);
      }
    }
    if (renameMap.size > 0) {
      let replacedBody = replaceCIdentifiersSafely(rawBodyForRename, renameMap);
      // Simplify *(T *)((uint64)(uintptr_t)p) -> *(T *)p and ((uint64)(uintptr_t)p) -> (uint64)p
      replacedBody = replacedBody.replace(/\*\s*\(([^()]+\*)\)\s*\(\(uint64\)\(uintptr_t\)([A-Za-z_][A-Za-z0-9_]*)\)/g, '*($1)$2');
      replacedBody = replacedBody.replace(/\(\(uint64\)\(uintptr_t\)([A-Za-z_][A-Za-z0-9_]*)\)\s*(==|!=)\s*0\b/g, '$1 $2 0');
      const replacedLines = replacedBody.split('\n');
      if (ptrShadowDecls.length > 0) replacedLines.unshift(...ptrShadowDecls);
      lines.splice(bodyStartIdx, closeIdx - bodyStartIdx, ...replacedLines);
      closeIdx = bodyStartIdx + replacedLines.length;
    }

    const bodyLines = lines.slice(bodyStartIdx, closeIdx);
    const substantive = bodyLines
      .map((l, idx) => ({ idx, trimmed: l.trim() }))
      .filter(({ trimmed }) => trimmed.length > 0 && !trimmed.startsWith('//') && !trimmed.startsWith('/*'));
    // Bug #5: `ret`-only function with non-void return type
    if (
      retType !== 'void'
      && substantive.length === 1
      && substantive[0].trimmed === 'return;'
    ) {
      const targetLineIdx = bodyStartIdx + substantive[0].idx;
      const indent = lines[targetLineIdx].match(/^\s*/)?.[0] || '    ';
      if (paramEntries.length >= 1) {
        const p0 = paramEntries[0];
        const p0IsPtr = typeof p0.type === 'string' && /\*/.test(p0.type);
        if (isPtrRet !== p0IsPtr) {
          lines[targetLineIdx] = `${indent}return (${retType})(uintptr_t)(${p0.name});`;
          needsUintptr = true;
        } else {
          lines[targetLineIdx] = `${indent}return ${p0.name};`;
        }
      } else {
        lines[targetLineIdx] = `${indent}return ${isPtrRet ? `(${retType})0` : '0'};`;
      }
    } else if (retType === 'void') {
      // Void DWARF return type: rewrite `return <expr>;` so `-Werror=return-type` passes
      for (let i = closeIdx - 1; i >= bodyStartIdx; i -= 1) {
        const rm = lines[i].match(/^(\s*)return\s+([^;]+);\s*$/);
        if (rm) {
          lines.splice(i, 1, `${rm[1]}(void)(${rm[2]});`, `${rm[1]}return;`);
          closeIdx += 1;
        }
      }
    } else if (isPtrRet) {
      // Pointer DWARF return type: cast integer return expressions via uintptr_t
      const ptrNameSet = new Set(ptrParamNames);
      for (let i = bodyStartIdx; i < closeIdx; i += 1) {
        const rm = lines[i].match(/^(\s*)return\s+([^;]+);\s*$/);
        if (rm) {
          const expr = rm[2].trim();
          if (expr === '0' || expr === 'NULL' || ptrNameSet.has(expr) || expr.startsWith(`(${retType})`)) continue;
          lines[i] = `${rm[1]}return (${retType})(uintptr_t)(${expr});`;
          needsUintptr = true;
        }
      }
    }
  }

  // Ensure standard-width integer/helper typedefs referenced by the prototype are defined
  const protoTypeText = [retType, ...paramEntries.map((p) => p.decl || p.type || ''), needsUintptr ? 'uintptr_t' : ''].join(' ');
  const preludeAdds = [];
  for (const [typeName, typedefLine, headerName] of PROTO_STD_TYPEDEFS) {
    if (!new RegExp(`\\b${typeName}\\b`).test(protoTypeText)) continue;
    if (headerName && new RegExp(`^\\s*#\\s*include\\s*${headerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm').test(text)) continue;
    if (new RegExp(`\\btypedef\\b[^;]*\\b${typeName}\\s*;`).test(text)) continue;
    preludeAdds.push(typedefLine);
  }
  if (preludeAdds.length > 0) {
    lines.splice(sigIdx, 0, ...preludeAdds);
  }
  return lines.join('\n');
}

export function replaceVoidTailReturn(text, oldCall, newCall, tailRetStmt) {
  if (typeof text !== 'string' || typeof oldCall !== 'string' || !oldCall) return text;
  const cleanOld = oldCall.replace(/[;\s]+$/, '');
  if (!cleanOld || !text.includes(cleanOld)) return text;
  if (getEngineMode() !== 'js' && isWasmBulkMemorySupported()) {
    const ex = getHexEngineExportsSafe();
    if (ex && typeof ex.hex_rewrite_void_tail_returns === 'function') {
      try {
        const srcBytes = textEncoder.encode(text);
        const oldBytes = textEncoder.encode(cleanOld);
        const newBytes = textEncoder.encode(String(newCall ?? ''));
        const retBytes = textEncoder.encode(String(tailRetStmt ?? ''));
        let matchCount = 0;
        let extraIndentBytes = 0;
        for (let pos = 0; (pos = text.indexOf(cleanOld, pos)) !== -1; pos += cleanOld.length) {
          matchCount += 1;
          const lineStart = text.lastIndexOf('\n', pos) + 1;
          let wsEnd = lineStart;
          while (wsEnd < pos && (text.charCodeAt(wsEnd) === 32 || text.charCodeAt(wsEnd) === 9)) wsEnd += 1;
          extraIndentBytes += (wsEnd - lineStart) * 2 + 16;
        }
        const perMatchGrowth = Math.max(0, newBytes.length + retBytes.length + 32 - oldBytes.length);
        const outCap = srcBytes.length + Math.max(4096, matchCount * perMatchGrowth + extraIndentBytes + 128);
        if (srcBytes.length + oldBytes.length + newBytes.length + retBytes.length + outCap + 64 <= 1024 * 1024) {
          resetEngineScratch(ex);
          const srcPtr = allocEngineScratch(ex, Math.max(1, srcBytes.length));
          const oldPtr = allocEngineScratch(ex, Math.max(1, oldBytes.length));
          const newPtr = allocEngineScratch(ex, Math.max(1, newBytes.length));
          const retPtr = allocEngineScratch(ex, Math.max(1, retBytes.length));
          const outPtr = allocEngineScratch(ex, outCap);
          const outLenPtr = allocEngineScratch(ex, 4);
          if (srcPtr && oldPtr && newPtr && retPtr && outPtr && outLenPtr) {
            const mem = new Uint8Array(ex.memory.buffer);
            if (srcBytes.length > 0) mem.set(srcBytes, srcPtr);
            mem.set(oldBytes, oldPtr);
            if (newBytes.length > 0) mem.set(newBytes, newPtr);
            if (retBytes.length > 0) mem.set(retBytes, retPtr);
            const rc = ex.hex_rewrite_void_tail_returns(
              srcPtr, srcBytes.length,
              oldPtr, oldBytes.length,
              newPtr, newBytes.length,
              retPtr, retBytes.length,
              1, // HEX_VOID_TAIL_FLAG_WRAP_CASE_LABELS
              outPtr, outCap,
              outLenPtr,
            );
            if (rc === HEX_OK) {
              const outLen = new DataView(ex.memory.buffer, outLenPtr, 4).getUint32(0, true);
              if (!outLen || outLen > outCap) autoWasmRequired('analysis', 'hex_rewrite_void_tail_returns');
              const decoded = textDecoder.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen));
              recordWasmCall('analysis');
              return decoded;
            }
            noteFallback('analysis', `void_tail_status_${rc}`);
          } else {
            noteFallback('analysis', 'void_tail_oom');
          }
        } else {
          noteFallback('analysis', 'void_tail_budget');
        }
      } catch (err) {
        noteWasmFailure('analysis', ex, err);
      }
    }
  }
  // REG-CALL-REWRITE: the caller next substitutes every remaining call.
  // Returning the input on failure would turn a tail call into return free(...).
  autoWasmRequired('analysis', 'hex_rewrite_void_tail_returns');
}

export function rewriteUniformGlobalBuffers(text, { fileBytes = null, sections = null, elfInfo = null } = {}) {
  let out = String(text ?? '');
  let changed = false;
  if (!out.includes('__hex_global_')) return { text: out, changed };
  const elfInfoResolved = elfInfo ?? (fileBytes ? parseElf64SectionsAndSyms(fileBytes) : null);
  const bodyStartIdx = out.indexOf('\n{\n');
  if (bodyStartIdx >= 0) {
    const parseIntConst = (rawTok) => {
      const cleaned = rawTok.trim().replace(/[uUlL]+$/, '');
      if (/^0[xX][0-9A-Fa-f]+$/.test(cleaned)) return Number.parseInt(cleaned, 16);
      if (/^\d+$/.test(cleaned)) return Number.parseInt(cleaned, 10);
      return NaN;
    };
    const parseScaledOffset = (rawOff, stride, maxElems) => {
      const s = rawOff.trim();
      const cVal = parseIntConst(s);
      if (Number.isSafeInteger(cVal) && cVal >= 0 && (cVal % stride) === 0) {
        const idx = cVal / stride;
        if (idx >= 0 && idx < maxElems) return String(idx);
        return null;
      }
      const mulLeft = new RegExp(`^${stride}[uUlL]*\\s*\\*\\s*([A-Za-z_][A-Za-z0-9_]*|\\([^()]+\\))$`).exec(s);
      if (mulLeft) return mulLeft[1];
      const mulRight = new RegExp(`^([A-Za-z_][A-Za-z0-9_]*|\\([^()]+\\))\\s*\\*\\s*${stride}[uUlL]*$`).exec(s);
      if (mulRight) return mulRight[1];
      const shAmt = stride === 4 ? 2 : 3;
      const shMatch = new RegExp(`^([A-Za-z_][A-Za-z0-9_]*|\\([^()]+\\))\\s*<<\\s*${shAmt}[uUlL]*$`).exec(s);
      if (shMatch) return shMatch[1];
      return null;
    };
    const uniformBufDeclRe = /^static\s+(?:(_Alignas\(\d+\))\s+)?(uint8_t|uint64)\s+__hex_global_([0-9A-Fa-f]+)_buf\[(\d+)\]\s*=\s*\{([^\n}]*)\};$/gm;
    const declMatches = [];
    let um;
    while ((um = uniformBufDeclRe.exec(out)) !== null) {
      declMatches.push({
        full: um[0],
        alignSpec: um[1] || '',
        elemType: um[2],
        hex: um[3],
        count: Number(um[4]),
        initRaw: um[5].trim(),
      });
    }
    for (const dm of declMatches) {
      const { full, alignSpec, elemType, hex, count, initRaw } = dm;
      const macroLineRe = new RegExp(`^#define\\s+global_${hex}\\s+\\(__hex_global_${hex}_buf\\[0\\]\\)$`, 'm');
      if (!macroLineRe.test(out)) continue;
      // Skip clustered buffers that have multiple global aliases referencing the same backing buffer
      const bufRefCount = (out.match(new RegExp(`\\b__hex_global_${hex}_buf\\b`, 'g')) || []).length;
      if (bufRefCount !== 2) continue;
      const curBodyStart = out.indexOf('\n{\n');
      if (curBodyStart < 0) break;
      const preText = out.slice(0, curBodyStart);
      let bodyText = out.slice(curBodyStart);
      const totalUses = (bodyText.match(new RegExp(`\\bglobal_${hex}\\b`, 'g')) || []).length;
      if (totalUses === 0) continue;

      // Preserve read-only globals that are written to (e.g. legacy rodata-write byte-array tests)
      let gAddr = 0n;
      try { gAddr = BigInt(`0x${hex}`); } catch { continue; }
      let isRoSec = false;
      if (elfInfoResolved) {
        for (const sec of elfInfoResolved.secs) {
          if (sec.size > 0n && sec.addr > 0n && gAddr >= sec.addr && gAddr < sec.addr + sec.size) {
            isRoSec = (sec.flags & 0x1n) === 0n && (sec.flags & 0x4n) === 0n;
            break;
          }
        }
      } else if (Array.isArray(sections)) {
        for (const sec of sections) {
          if (!sec) continue;
          let st, sz;
          try { st = BigInt(sec.address ?? sec.vmAddr ?? sec.addr ?? 0); sz = BigInt(sec.size ?? 0); } catch { continue; }
          if (sz > 0n && gAddr >= st && gAddr < st + sz) {
            isRoSec = sec.writable === false || sec.isWritable === false || String(sec.name ?? '').startsWith('.rodata');
            break;
          }
        }
      }
      const isRoWritten = isRoSec
        && (
          new RegExp(`\\bglobal_${hex}\\b\\s*=(?!=)`).test(bodyText)
          || new RegExp(`\\*[^;\n]*&\\s*global_${hex}\\b[^;\n]*=(?!=)`).test(bodyText)
        );
      if (isRoWritten) continue;

      // Match direct typed dereferences `*(T *)(&global_HEX ...)`, already-indexed `((T *)(&global_HEX))[idx]`,
      // and typed pointer decls/assigns `T *p = (T *)&global_HEX;` / `p = (T *)&global_HEX;`
      const tyAlt = 'uint32_t|int32_t|int64_t|uint64_t|uint64|uint16_t|int16_t|uint8_t|int8_t|unsigned\\s+char|int|char';
      const byteCastAlt = '\\(\\s*(?:uintptr_t|uint64|uint64_t|(?:const\\s+)?(?:uint8_t|char)\\s*\\*)\\s*\\)\\s*';
      const derefRe = new RegExp(
        `\\*\\s*\\(\\s*(${tyAlt})\\s*\\*\\s*\\)\\s*(?:\\(\\s*(?:(${byteCastAlt}))?&\\s*global_${hex}\\b(?:\\s*\\+\\s*([^);,]+?))?\\s*\\)|(?:(${byteCastAlt}))?&\\s*global_${hex}\\b)`,
        'g',
      );
      const indexedRe = new RegExp(
        `\\(\\s*\\(\\s*(${tyAlt})\\s*\\*\\s*\\)\\s*(?:\\(\\s*(?:${byteCastAlt})?&\\s*global_${hex}\\b\\s*\\)|(?:${byteCastAlt})?&\\s*global_${hex}\\b)\\s*\\)\\s*\\[([^\\[\\]]+)\\]`,
        'g',
      );
      const matches = [];
      let targetType = null;
      let targetWidth = 0;
      let targetSigned = false;
      let uniformOk = true;
      const recordCastType = (rawCastTy) => {
        const normRaw = rawCastTy.replace(/\s+/g, ' ').trim();
        const castTy = normRaw === 'int' ? 'int32_t' : (normRaw === 'unsigned char' ? 'uint8_t' : normRaw);
        const normWidth = (castTy === 'uint8_t' || castTy === 'int8_t' || castTy === 'char') ? 1
          : (castTy === 'uint16_t' || castTy === 'int16_t') ? 2
            : (castTy === 'uint32_t' || castTy === 'int32_t') ? 4 : 8;
        const isSigned = castTy === 'int8_t' || castTy === 'int16_t' || castTy === 'int32_t' || castTy === 'int64_t' || castTy === 'char';
        if (targetType === null) {
          targetType = castTy;
          targetWidth = normWidth;
          targetSigned = isSigned;
        } else if (targetWidth !== normWidth || targetSigned !== isSigned) {
          return null;
        }
        return castTy;
      };
      let m;
      while ((m = derefRe.exec(bodyText)) !== null) {
        const castTy = recordCastType(m[1]);
        if (castTy === null) { uniformOk = false; break; }
        const hasByteCast = Boolean(m[2] || m[4]);
        const rawOff = m[3] ? m[3].trim() : null;
        matches.push({ start: m.index, end: m.index + m[0].length, castTy, hasByteCast, rawOff, isIndexed: false, rawIdx: null });
      }
      if (uniformOk) {
        while ((m = indexedRe.exec(bodyText)) !== null) {
          const castTy = recordCastType(m[1]);
          if (castTy === null) { uniformOk = false; break; }
          matches.push({ start: m.index, end: m.index + m[0].length, castTy, hasByteCast: false, rawOff: null, isIndexed: true, rawIdx: m[2].trim() });
        }
      }
      let emitConstBuf = false;
      const ptrDeclRewrites = [];
      if (uniformOk) {
        const ptrDeclInitRe = new RegExp(
          `^(\\s*)(const\\s+)?(${tyAlt})\\s*\\*\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*((?:\\(\\s*(?:const\\s+)?(?:${tyAlt})\\s*\\*\\s*\\)\\s*)?(?:${byteCastAlt})?&\\s*global_${hex}\\b)(\\s*;(?:\\s*//.*)?)$`,
          'gm',
        );
        const ptrAssignRe = new RegExp(
          `^(\\s*)([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(\\(\\s*(const\\s+)?(${tyAlt})\\s*\\*\\s*\\)\\s*(?:${byteCastAlt})?&\\s*global_${hex}\\b)(\\s*;(?:\\s*//.*)?)$`,
          'gm',
        );
        const getEnclosingFn = (pos) => {
          const fnStartRaw = bodyText.lastIndexOf('\n{\n', pos);
          const fnStart = fnStartRaw >= 0 ? fnStartRaw : 0;
          const fnEndRaw = bodyText.indexOf('\n}', pos);
          const fnEnd = fnEndRaw >= 0 ? fnEndRaw + 2 : bodyText.length;
          return { fnStart, fnEnd, fnSlice: bodyText.slice(fnStart, fnEnd) };
        };
        const trackedPtrVars = [];
        while ((m = ptrDeclInitRe.exec(bodyText)) !== null) {
          const isPtrConst = Boolean(m[2]);
          const castTy = recordCastType(m[3]);
          if (castTy === null) { uniformOk = false; break; }
          const pName = m[4];
          const rhsStart = m.index + m[1].length + (m[2] ? m[2].length : 0) + m[3].length;
          const rhsExpr = m[5];
          const rhsOff = m[0].indexOf(rhsExpr);
          matches.push({
            start: m.index + rhsOff,
            end: m.index + rhsOff + rhsExpr.length,
            castTy,
            hasByteCast: false,
            rawOff: null,
            isIndexed: false,
            rawIdx: null,
            isPtrAddr: true,
          });
          const { fnStart, fnSlice } = getEnclosingFn(m.index);
          trackedPtrVars.push({
            pName,
            isPtrConst,
            declLineStart: m.index,
            declLineEnd: m.index + m[0].length,
            declTypeStart: m.index + m[1].length,
            declTypeEnd: rhsStart,
            assignLineStart: m.index,
            assignLineEnd: m.index + m[0].length,
            fnStart,
            fnSlice,
            soleDecl: true,
            castTy,
          });
        }
        if (uniformOk) {
          while ((m = ptrAssignRe.exec(bodyText)) !== null) {
            const pName = m[2];
            const rhsExpr = m[3];
            const isCastConst = Boolean(m[4]);
            const castTy = recordCastType(m[5]);
            if (castTy === null) { uniformOk = false; break; }
            const { fnStart, fnSlice } = getEnclosingFn(m.index);
            // Scope pDeclRe to the enclosing function body
            const pDeclRe = new RegExp(`^(\\s*)(const\\s+)?(${tyAlt})\\s*\\*\\s*${pName}\\b([^;]*);`, 'm');
            const pdm = pDeclRe.exec(fnSlice);
            if (!pdm) { uniformOk = false; break; }
            const declCastTy = recordCastType(pdm[3]);
            if (declCastTy === null) { uniformOk = false; break; }
            const isPtrConst = Boolean(pdm[2]) || isCastConst;
            const soleDecl = !pdm[4].includes(',');
            const rhsOff = m[0].indexOf(rhsExpr);
            matches.push({
              start: m.index + rhsOff,
              end: m.index + rhsOff + rhsExpr.length,
              castTy,
              hasByteCast: false,
              rawOff: null,
              isIndexed: false,
              rawIdx: null,
              isPtrAddr: true,
            });
            trackedPtrVars.push({
              pName,
              isPtrConst,
              declLineStart: fnStart + pdm.index,
              declLineEnd: fnStart + pdm.index + pdm[0].length,
              declTypeStart: fnStart + pdm.index + pdm[1].length,
              declTypeEnd: fnStart + pdm.index + pdm[1].length + (pdm[2] ? pdm[2].length : 0) + pdm[3].length,
              assignLineStart: m.index,
              assignLineEnd: m.index + m[0].length,
              fnStart,
              fnSlice,
              soleDecl,
              castTy,
            });
          }
        }
        if (uniformOk && trackedPtrVars.length > 0) {
          let allPtrsConstSafe = true;
          for (const pv of trackedPtrVars) {
            const pEsc = pv.pName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const fnSlice = pv.fnSlice;
            const dlS = pv.declLineStart - pv.fnStart;
            const dlE = pv.declLineEnd - pv.fnStart;
            const alS = pv.assignLineStart - pv.fnStart;
            const alE = pv.assignLineEnd - pv.fnStart;
            // Blank out declaration & global-assign lines when scanning fnSlice
            const blankSpan = (s, a, b) => (a >= 0 && b <= s.length && a <= b
              ? s.slice(0, a) + ' '.repeat(b - a) + s.slice(b)
              : s);
            let fnBody = blankSpan(fnSlice, dlS, dlE);
            if (alS !== dlS || alE !== dlE) fnBody = blankSpan(fnBody, alS, alE);

            // Detect all write forms through p: *p =, *(p + ...) =, *(T *)p =, p[...] =, ((T *)p)[...] =, memcpy/memmove/memset(p, ...)
            const pWrittenRe = new RegExp(
              `\\*[^;=\\n]*\\b${pEsc}\\b[^;=\\n]*(?:=(?!=)|(?:[+\\-*/%&|^]|<<|>>)=)|\\b${pEsc}\\b[^;=\\n]*\\[[^\\]\\n]*\\]\\s*(?:=(?!=)|(?:[+\\-*/%&|^]|<<|>>)=)|\\b(?:memcpy|memmove|memset)\\s*\\(\\s*(?:\\([^()]*\\)\\s*)*${pEsc}\\b`,
            );
            const pWritten = pWrittenRe.test(fnBody);
            if (isRoSec && pWritten) { uniformOk = false; break; }
            if (pWritten) { allPtrsConstSafe = false; continue; }

            if (!pv.isPtrConst) {
              // Check every occurrence of p in fnBody: only allow `*p` or `p[...]` (no &p, foo(p), return p, q = p, *(T *)p)
              let nonDerefUse = false;
              const pUseRe = new RegExp(`\\b${pEsc}\\b`, 'g');
              let umP;
              while ((umP = pUseRe.exec(fnBody)) !== null) {
                const uIdx = umP.index;
                const before = fnBody.slice(0, uIdx).trimEnd();
                const after = fnBody.slice(uIdx + pv.pName.length).trimStart();
                const isDirectDeref = before.endsWith('*')
                  && !before.endsWith('/*')
                  && !/[A-Za-z0-9_)]$/.test(before.slice(0, -1).trimEnd());
                const isSubscript = after.startsWith('[')
                  && !before.endsWith('&')
                  && !before.endsWith(')');
                if (!isDirectDeref && !isSubscript) {
                  nonDerefUse = true;
                  break;
                }
              }
              if (nonDerefUse) {
                if (isRoSec) { uniformOk = false; break; }
                allPtrsConstSafe = false;
              } else if (isRoSec && pv.soleDecl) {
                ptrDeclRewrites.push({ start: pv.declTypeStart, end: pv.declTypeEnd, text: `const ${pv.castTy}` });
              } else {
                allPtrsConstSafe = false;
              }
            }
          }
          if (uniformOk && allPtrsConstSafe && (isRoSec || trackedPtrVars.every((pv) => pv.isPtrConst))) {
            emitConstBuf = true;
          }
        }
      }
      matches.sort((a, b) => a.start - b.start);
      // Allow standalone `&global_HEX` address arguments (e.g. memcpy/memcmp/func(&global_HEX))
      // as long as no non-deref occurrence is `&global_HEX +/- off`, bare `global_HEX`, or an unmatched deref.
      let standaloneAddrOk = true;
      const standaloneAmps = [];
      if (uniformOk && targetType !== null && matches.length !== totalUses) {
        const allUseRe = new RegExp(`\\bglobal_${hex}\\b`, 'g');
        let um2;
        while ((um2 = allUseRe.exec(bodyText)) !== null) {
          const uStart = um2.index;
          const uEnd = uStart + um2[0].length;
          if (matches.some((mt) => uStart >= mt.start && uEnd <= mt.end)) continue;
          let p = uStart - 1;
          while (p >= 0 && (bodyText[p] === ' ' || bodyText[p] === '\t')) p -= 1;
          if (p < 0 || bodyText[p] !== '&' || (p > 0 && bodyText[p - 1] === '&')) {
            standaloneAddrOk = false;
            break;
          }
          const ampIdx = p;
          const beforeAmp = bodyText.slice(Math.max(0, ampIdx - 64), ampIdx);
          if (/\*\s*(?:\([^()]*\*\s*\)\s*)*(?:\(\s*)?$/.test(beforeAmp)) {
            standaloneAddrOk = false;
            break;
          }
          let q = uEnd;
          while (q < bodyText.length && (bodyText[q] === ' ' || bodyText[q] === '\t')) q += 1;
          const nextCh = bodyText[q] || '';
          if (nextCh === '+' || nextCh === '-' || nextCh === '[') {
            standaloneAddrOk = false;
            break;
          }
          let bp = ampIdx - 1;
          while (bp >= 0 && (bodyText[bp] === ' ' || bodyText[bp] === '\t')) bp -= 1;
          if (bp >= 0 && bodyText[bp] === '(' && nextCh === ')') {
            let aq = q + 1;
            while (aq < bodyText.length && (bodyText[aq] === ' ' || bodyText[aq] === '\t')) aq += 1;
            if (bodyText[aq] === '+' || bodyText[aq] === '-') {
              standaloneAddrOk = false;
              break;
            }
          }
          standaloneAmps.push({ start: ampIdx, end: uEnd });
        }
      }
      if (!uniformOk || !standaloneAddrOk || !targetType) continue;

      const stride = targetWidth;
      const totalBytes = elemType === 'uint8_t' ? count : count * 8;
      if (totalBytes <= 0 || (totalBytes % stride) !== 0) continue;
      const newCount = totalBytes / stride;

      // Validate and compute element index for every match
      const replacements = [];
      for (const mt of matches) {
        if (mt.isPtrAddr) {
          replacements.push({ start: mt.start, end: mt.end, text: `global_${hex}` });
        } else if (mt.isIndexed) {
          const rawIdx = mt.rawIdx;
          if (!rawIdx || /[;=,?]/.test(rawIdx)) { uniformOk = false; break; }
          if (/^-?(?:\d+|0[xX][0-9A-Fa-f]+)[uUlL]*$/.test(rawIdx)) {
            const cVal = parseIntConst(rawIdx);
            if (!Number.isSafeInteger(cVal) || cVal < 0 || cVal >= newCount) { uniformOk = false; break; }
            replacements.push({ start: mt.start, end: mt.end, text: `global_${hex}[${cVal}]` });
          } else {
            replacements.push({ start: mt.start, end: mt.end, text: `global_${hex}[${rawIdx}]` });
          }
        } else if (mt.rawOff === null) {
          replacements.push({ start: mt.start, end: mt.end, text: `global_${hex}[0]` });
        } else if (elemType === 'uint8_t' || mt.hasByteCast) {
          const idxExpr = parseScaledOffset(mt.rawOff, stride, newCount);
          if (idxExpr === null) { uniformOk = false; break; }
          replacements.push({ start: mt.start, end: mt.end, text: `global_${hex}[${idxExpr}]` });
        } else if (elemType === 'uint64' && stride === 8) {
          const cVal = parseIntConst(mt.rawOff);
          if (Number.isSafeInteger(cVal) && cVal >= 0 && cVal < newCount) {
            replacements.push({ start: mt.start, end: mt.end, text: `global_${hex}[${cVal}]` });
          } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(mt.rawOff)) {
            replacements.push({ start: mt.start, end: mt.end, text: `global_${hex}[${mt.rawOff}]` });
          } else {
            uniformOk = false;
            break;
          }
        } else {
          uniformOk = false;
          break;
        }
      }
      if (!uniformOk) continue;

      // Convert initializer bytes/words into target typed-array initializer
      let newInit = null;
      if (/^0+$/.test(initRaw)) {
        newInit = '0';
      } else if (elemType === 'uint8_t') {
        const byteParts = initRaw.split(',').map((p) => p.trim()).filter(Boolean);
        if (byteParts.length === 0 || byteParts.length > totalBytes) continue;
        const rawBuf = new Uint8Array(totalBytes);
        let bytesOk = true;
        for (let bi = 0; bi < byteParts.length; bi += 1) {
          const bv = parseIntConst(byteParts[bi]);
          if (!Number.isSafeInteger(bv) || bv < 0 || bv > 255) { bytesOk = false; break; }
          rawBuf[bi] = bv;
        }
        if (!bytesOk) continue;
        const dv = new DataView(rawBuf.buffer);
        const elemLits = new Array(newCount);
        for (let ei = 0; ei < newCount; ei += 1) {
          if (stride === 1) {
            if (targetSigned) {
              elemLits[ei] = String(dv.getInt8(ei));
            } else {
              const v = dv.getUint8(ei);
              elemLits[ei] = v === 0 ? '0U' : `0x${v.toString(16)}U`;
            }
          } else if (stride === 2) {
            if (targetSigned) {
              elemLits[ei] = String(dv.getInt16(ei * 2, true));
            } else {
              const v = dv.getUint16(ei * 2, true);
              elemLits[ei] = v === 0 ? '0U' : `0x${v.toString(16)}U`;
            }
          } else if (stride === 4) {
            if (targetSigned) {
              const v = dv.getInt32(ei * 4, true);
              elemLits[ei] = v === -2147483648 ? '(-2147483647 - 1)' : String(v);
            } else {
              const v = dv.getUint32(ei * 4, true);
              elemLits[ei] = v === 0 ? '0U' : `0x${v.toString(16)}U`;
            }
          } else if (targetSigned) {
            const v = dv.getBigInt64(ei * 8, true);
            elemLits[ei] = v === -9223372036854775808n
              ? '(-9223372036854775807LL - 1)'
              : `${v.toString()}LL`;
          } else {
            const v = dv.getBigUint64(ei * 8, true);
            elemLits[ei] = v === 0n ? '0ULL' : `0x${v.toString(16)}ULL`;
          }
        }
        newInit = ` ${elemLits.join(', ')} `;
      } else if (elemType === 'uint64' && stride === 8) {
        newInit = ` ${initRaw} `;
      } else {
        continue;
      }

      const alignPrefix = alignSpec ? `${alignSpec} ` : '';
      const constPrefix = emitConstBuf ? 'const ' : '';
      const newDecl = `static ${constPrefix}${alignPrefix}${targetType} __hex_global_${hex}_buf[${newCount}] = {${newInit}};`;
      for (const dr of ptrDeclRewrites) {
        replacements.push(dr);
      }
      let newPre = preText.replace(full, () => newDecl);
      newPre = newPre.replace(macroLineRe, () => `#define global_${hex} __hex_global_${hex}_buf`);
      for (const sa of standaloneAmps) {
        replacements.push({ start: sa.start, end: sa.end, text: `global_${hex}` });
      }
      replacements.sort((a, b) => a.start - b.start);
      // Rewrite body accesses back-to-front so offsets remain valid
      for (let ri = replacements.length - 1; ri >= 0; ri -= 1) {
        const rep = replacements[ri];
        bodyText = bodyText.slice(0, rep.start) + rep.text + bodyText.slice(rep.end);
      }
      out = newPre + bodyText;
      changed = true;
    }
  }
  return { text: out, changed };
}

function parseElf64LoadSegments(fileBytes, staticOnly = false) {
  if (!(fileBytes instanceof Uint8Array) || fileBytes.length < 64) return null;
  if (fileBytes[0] !== 0x7f || fileBytes[1] !== 0x45 || fileBytes[2] !== 0x4c || fileBytes[3] !== 0x46) return null;
  if (fileBytes[4] !== 2 || fileBytes[5] !== 1) return null;
  const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  const phoff = Number(dv.getBigUint64(32, true));
  const phentsize = dv.getUint16(54, true);
  const phnum = dv.getUint16(56, true);
  if (phoff <= 0 || phentsize < 56 || phnum <= 0 || phoff + phnum * phentsize > fileBytes.length) {
    return null;
  }
  const segs = [];
  for (let i = 0; i < phnum; i += 1) {
    const off = phoff + i * phentsize;
    const pType = dv.getUint32(off, true);
    if (staticOnly && (pType === 2 || pType === 3 || pType === 7)) return null; // PT_DYNAMIC/INTERP/TLS
    if (pType !== 1) continue; // PT_LOAD
    const pFlags = dv.getUint32(off + 4, true);
    const pOffset = dv.getBigUint64(off + 8, true);
    const pVaddr = dv.getBigUint64(off + 16, true);
    const pFilesz = dv.getBigUint64(off + 32, true);
    const pMemsz = dv.getBigUint64(off + 40, true);
    if (pMemsz > 0n) {
      segs.push({ vaddr: pVaddr, offset: pOffset, filesz: pFilesz, memsz: pMemsz, flags: pFlags,
        align: dv.getBigUint64(off + 48, true) });
    }
  }
  return segs;
}

// REG-OWORD-STRIDE (tests/ir-v2-unk-table-extent.test.mjs): both
// ((_OWORD *)unk_2000)[32] and ((signed __int128 *)unk_2000)[32] need
// 528 bytes. An eight-byte fallback for the stride truncates the table.
// Zero means unknown, so an exact read never relies on a guessed size.
function unkReadWidth(typeText) {
  const norm = String(typeText || '').replace(/\b(?:const|volatile)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (norm.includes('*')) return 8;
  if (/^(?:u?int8(?:_t)?|(?:un)?signed char|char|_BYTE|bool|_Bool)$/.test(norm)) return 1;
  if (/^(?:u?int16(?:_t)?|(?:un)?signed short|short|_WORD)$/.test(norm)) return 2;
  if (/^(?:u?int32(?:_t)?|(?:un)?signed int|int|float|_DWORD)$/.test(norm)) return 4;
  if (/^(?:u?int64(?:_t)?|(?:un)?signed long|long|double|uintptr_t|size_t|_QWORD)$/.test(norm)) return 8;
  if (/^(?:u?int128(?:_t)?|(?:(?:un)?signed )?__int128|_OWORD)$/.test(norm)) return 16;
  return 0;
}

function cElemByteSizeForUnkCast(typeText, fallback = 8) {
  return unkReadWidth(typeText) || fallback;
}

function escapeCStringLiteral(bytes) {
  let out = '"';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += '\\\\';
    else if (b === 0x0a) out += '\\n';
    else if (b === 0x0d) out += '\\r';
    else if (b === 0x09) out += '\\t';
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += '\\' + b.toString(8).padStart(3, '0');
  }
  out += '"';
  return out;
}

// The IR v2 C printer declares each referenced fallback global as
// `extern unsigned char unk_<hex>[];` on its own line above the signature.
// NEW-3 (tests/wasm-ir-v2-unk-globals.test.mjs): CRLF and trailing
// /* c */ still denote a placeholder. Match only complete comments so
// removing the line cannot discard code after a closing delimiter.
// R2-3 (tests/wasm-ir-v2-unk-globals.test.mjs): /* c */ extern ...;
// is removable too. A comment crossing either line boundary must stay.
const IR_V2_UNK_EXTERN_LINE_RE = /^\s*(?:\/\*(?:(?!\*\/)[^\n])*\*\/\s*)*extern unsigned char (unk_[0-9a-fA-F]+)\[\];\s*(?:\/\*(?:(?!\*\/)[^\n])*\*\/\s*)*(\/\/[^\n]*)?$/;
const IR_V2_LINE_SPLICE_RE = /\\\r?$/;

function irV2UnkExterns(lines, code, blockLines) {
  const externs = new Map();
  let depth = 0, inDirective = false;
  for (let i = 0; i < lines.length; ++i) {
    // R2-4 (tests/wasm-ir-v2-unk-globals.test.mjs): a continued #define
    // LBRACE containing '{' must not hide subsequent file-scope externs.
    if (inDirective || /^\s*#/.test(code[i])) {
      inDirective = IR_V2_LINE_SPLICE_RE.test(lines[i]);
      continue;
    }
    // R2-2 (tests/wasm-ir-v2-unk-globals.test.mjs): removing a masked
    // extern after "// note \" comments out the next function. Only
    // accept live top-level declarations, even after HEX_A64_Q_COPY.
    // R3-2 (tests/wasm-ir-v2-unk-globals.test.mjs): after "/* open",
    // "/* inner */ extern ..." closes the earlier comment. Removing
    // that physical line would swallow the rest of the translation unit.
    const decl = !blockLines.has(i) && depth === 0 && /^\s*extern unsigned char (unk_[0-9a-fA-F]+)\[\];\s*$/.exec(code[i]);
    const match = decl && IR_V2_UNK_EXTERN_LINE_RE.exec(lines[i]);
    if (match && match[1] === decl[1]) {
      externs.set(i, match[1]);
      // NEW-3 / NEW-5: "extern ...; // comment \" owns its spliced
      // continuation, otherwise static char unk_1000[1]; becomes live.
      if (match[2]) {
        while (i + 1 < lines.length && IR_V2_LINE_SPLICE_RE.test(lines[i])) externs.set(++i, match[1]);
      }
      continue;
    }
    for (const ch of code[i]) {
      if (ch === '{') ++depth;
      else if (ch === '}' && depth) --depth;
    }
  }
  return externs;
}

function irV2DeclarationStart(lines, code, blockLines, keepLine) {
  let safe = 0, kept = 0, depth = 0, inTypedef = false, inDirective = false;
  for (let i = 0; i < lines.length; ++i) {
    // R3-3 (tests/wasm-ir-v2-unk-globals.test.mjs): if a placeholder
    // precedes #include <stdint.h>, count only retained lines so that
    // uint8_t is in scope when the new storage is inserted.
    if (!keepLine(lines[i], i)) continue;
    ++kept;
    const line = code[i].trimStart();
    // R2-4 / R3-3 (tests/wasm-ir-v2-unk-globals.test.mjs): neither a
    // continued #define nor "#define A 1 /*\ncomment */" permits storage
    // at the physical newline. Keep the last complete preamble boundary.
    if (inDirective || /^#\s*(?:include|define)\b/.test(line)) {
      inDirective = IR_V2_LINE_SPLICE_RE.test(lines[i]);
    } else if (inTypedef || /^typedef\b/.test(line)) {
      // R3-3: in typedef struct { int x; } S; only the file-scope
      // semicolon finishes the declaration, even if S is on another line.
      inTypedef = true;
      for (const ch of line) {
        if (ch === '{') ++depth;
        else if (ch === '}' && depth) --depth;
        else if (ch === ';' && !depth) inTypedef = false;
      }
    } else if (line) break;
    if (!inDirective && !inTypedef && !depth && !blockLines.has(i + 1) && !IR_V2_LINE_SPLICE_RE.test(lines[i])) safe = kept;
  }
  return safe;
}

// The stack-protector prologue/epilogue loads the canary through a GOT slot:
// `*(void**)((uint8_t*)unk_<page> + <off>)`. A GLOB_DAT slot is filled by the
// loader, so its file bytes are not its value and the page cannot be copied.
// For the one libc symbol whose slot value is simply `&__stack_chk_guard`,
// name the symbol instead of materializing the page. Any other slot, or a
// slot whose relocation is not an addend-0 GLOB_DAT of that symbol, is left
// for the caller to reject.
const IR_V2_STACK_GUARD_SYMBOL = '__stack_chk_guard';
const R_AARCH64_GLOB_DAT = 1025;

// ET_REL: section addresses and ADRP pages are not assigned yet.
function isElfRelocatableObject(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 18 && bytes[0] === 0x7f && bytes[1] === 0x45
    && bytes[2] === 0x4c && bytes[3] === 0x46 && (bytes[5] === 2 ? bytes[17] : bytes[16]) === 1
    && (bytes[5] === 2 ? bytes[16] : bytes[17]) === 0;
}

// REG-ELF-GOT-LOADER: lend the current image once, independent of the
// parsed section cache. An absent verifier cannot authorize substitution.
function loaderMatchesGuard(file, slot, proof, options) {
  if (file.length > MAX_DISPLAY_ELF_BYTES) return false;
  const ex = getEngineMode(options) === 'js' ? null : getHexEngineExportsSafe(options);
  let result = -1;
  if (typeof ex?.hex_ida_cleanup === 'function' && resetScratchSafe(ex, UNK_EXTENTS)) {
    try {
      const size = file.length + 24;
      const ptr = allocEngineScratch(ex, size);
      if (ptr) {
        const view = new DataView(ex.memory.buffer, ptr, size);
        view.setBigUint64(0, slot, true);
        view.setUint32(8, proof.relocation, true);
        view.setUint32(12, proof.symbol, true);
        view.setUint32(16, proof.spelling, true);
        view.setUint32(20, Number(options.linkedImageStorage === true), true);
        new Uint8Array(ex.memory.buffer, ptr + 24, file.length).set(file);
        result = ex.hex_ida_cleanup(ptr, size, 4, file.length, 26);
      }
    } catch (error) {
      noteWasmFailure(UNK_EXTENTS, ex, error);
    } finally {
      if (!resetScratchSafe(ex, UNK_EXTENTS)) result = -1;
    }
  }
  if (result === 0 || result === 1) {
    recordWasmCall(UNK_EXTENTS);
    return result === 1;
  }
  recordFallback(UNK_EXTENTS + ':guard_unavailable');
  if (options.autoWasm || options.engineOnly) autoWasmRequired(UNK_EXTENTS, 'hex_ida_cleanup');
  return false;
}

const IR_V2_TYPED_GUARD_LOAD = '*(uint64_t**)';
function mayLoadIrV2StackGuard(text) {
  return text.includes(IR_V2_TYPED_GUARD_LOAD) || text.includes('*(void**)');
}

// REG-ELF-GUARD-GLOBALS (ir-v2-elf-relocation.test.mjs). The bridge
// works on the printer's final C spelling. Only byte offsets are additive,
// never e.g. (uint64_t*)unk_1f000 + 509, which reaches slot 0x1ffe8.
const GUARD_UNK = /\bunk_[0-9a-fA-F]+\b/;
const GUARD_BASE = 'unk_([0-9a-fA-F]{1,16})\\b';
const GUARD_OFFSET = ' \\+ (0x[0-9a-fA-F]{1,16}|[1-9]\\d{0,19}|0)';
const GUARD_ADDRESS = '(?:' + GUARD_BASE + '|\\(\\((?:uint8_t\\*|uint64_t|uintptr_t)\\)' + GUARD_BASE + GUARD_OFFSET + '\\))';
const GUARD_POINTER = '\\((?:const )?(?:void|char|u?int(?:8|16|32|64)_t|float|double)\\*\\)';
const GUARD_RETURN = new RegExp('^return (?:' + GUARD_POINTER + ')?' + GUARD_ADDRESS + ';$');
const GUARD_ARGUMENT = new RegExp('^' + GUARD_POINTER + GUARD_ADDRESS + '$');
const GUARD_ASSIGN = new RegExp('^([a-zA-Z_]\\w*) = (?:' + GUARD_POINTER + GUARD_ADDRESS + '|' + GUARD_BASE + GUARD_OFFSET + ');$');
const GUARD_ACCESS = new RegExp('(?:\\*\\(([\\w ]{1,32}\\*?)\\*\\)|\\b__hex_a64_load_q\\(\\(void\\*\\)|(\\*)(?=\\(\\(uint8_t\\*\\)))' + GUARD_ADDRESS, 'g');
// A store through a pointer, *(uint64_t*)dst = (uint64_t)unk_20000 + 84.
// A named local is not one. It needs the alias checks in plainAssignment.
const GUARD_STORE = new RegExp('^(?![^=]*\\bunk_)\\*[^;{}=&?,]* = (?:(?:' + GUARD_POINTER + '|\\((?:uint64_t|uintptr_t)\\))?' + GUARD_ADDRESS +
  '|\\((?:uint8_t\\*|uint64_t|uintptr_t)\\)' + GUARD_BASE + GUARD_OFFSET + ');$');
const GUARD_SCALAR_CASTS = /(?:\((?:u?int(?:8|16|32|64)_t|float|double|uintptr_t|intptr_t|size_t)\)\s*)+$/;
const GUARD_CALL = /^((?:(?:return |[a-zA-Z_]\w* = )(?:\((?:const )?(?:void|char|u?int(?:8|16|32|64)_t|float|double|uintptr_t)\*?\))?)?)([a-zA-Z_]\w*)\(([^;{}]*)\);$/;

// REG-ELF-GUARD-SPELLING. In a & *(uint32_t*)unk_300 the operand on the
// left makes & binary. In (uint8_t*)&*(uint64_t*)unk_1ffe0 + 8 the left
// side is a cast and the slot address escapes.
// REG-ELF-GUARD-OPERAND. (uint8_t (*const)[4 + 4])&*p, (__typeof__(p + 0))&*p
// and __extension__ &*p are unary too, and a list of such forms is never
// complete. Accept only operands which cannot be a type or a prefix.
const GUARD_NAME = '[a-zA-Z_]\\w*';
const GUARD_INTEGER = '(?:0[xX][0-9a-fA-F]+|\\d+)(?:[uU](?:ll?|LL?)?|(?:ll?|LL?)[uU]?)?';
const GUARD_BINARY = '(?:' + GUARD_NAME + ') (?:[-+/%^|&<>]|<<|>>|[=!<>]=|&&|\\|\\|) (?:' + GUARD_NAME + '|' + GUARD_INTEGER + ')';
const GUARD_ARITHMETIC = new RegExp('^' + GUARD_BINARY + '$');
const GUARD_VALUES = new RegExp('^(?:(?:' + GUARD_BINARY + '|' + GUARD_NAME + '|' + GUARD_INTEGER + ')(?:, (?!$)|$))*$');
const GUARD_PRIMARY = new RegExp('(?<!\\w)(?:' + GUARD_INTEGER + '|' + GUARD_NAME + '(?:\\[(?:' + GUARD_NAME + '|' + GUARD_INTEGER + ')\\])?)$');
// REG-ELF-GUARD-SPACE: in if  (a1 + 1) &*p the & is unary for any
// separator. Keep the control keyword attached to its header.
const GUARD_GROUP = new RegExp('(?:(?<!\\w)(' + GUARD_NAME + ')\\s*)?\\(([^()]*)\\)$');
function irV2GuardIsValue(text) {
  return !(text.match(/(?<!\w)[a-zA-Z_]\w*/g) ?? []).some(word => C_RESERVED_IDENTIFIERS.has(word) ||
    /^(?:_[A-Z_](?!_?hex_)\w*|typeof\w*|align(?:of|as)|asm|\w+_t)$/.test(word));
}
function irV2GuardEndsInOperand(text) {
  const left = text.trimEnd();
  const primary = GUARD_PRIMARY.exec(left);
  if (primary) return irV2GuardIsValue(primary[0]);
  const group = GUARD_GROUP.exec(left);
  if (!group || !irV2GuardIsValue(group[2])) return false;
  const call = group[1] && !/^(?:return|case|else|do)$/.test(group[1]);
  return call ? irV2GuardIsValue(group[1]) && GUARD_VALUES.test(group[2]) : GUARD_ARITHMETIC.test(group[2]);
}

// REG-ELF-GUARD-INDIRECT. After p = &q, the store *p = (uint64_t)unk_300
// assigns the local q, and *(uint64_t*)(q + 0x1fce8) then reaches the slot.
// Only &__stack_chk_guard itself is harmless. A & of unknown arity is unary.
function irV2GuardTakesAddress(code) {
  return code.some(line => [...line.matchAll(/&[&=]?/g)].some(({ 0: op, index }) =>
    op === '&' && !/^\s*(?:\d|__stack_chk_guard\b)/.test(line.slice(index + 1)) && !irV2GuardEndsInOperand(line.slice(0, index))));
}

// Check whole top-level arguments, so fn((void*)unk_300) + offset and
// fn(other((void*)unk_300) + offset) cannot masquerade as plain calls.
function irV2GuardCall(line, token, accept) {
  const call = GUARD_CALL.exec(line);
  if (!call || token.test(call[1]) || token.test(call[2]) ||
      /^(?:return|if|while|for|switch|sizeof|__hex_a64_load_q)$/.test(call[2])) return false;
  const args = call[3];
  let depth = 0, start = 0;
  for (let i = 0; i <= args.length; ++i) {
    if (args[i] === '(') ++depth;
    if (args[i] === ')' && --depth < 0) return false;
    if (depth || (i < args.length && args[i] !== ',')) continue;
    const arg = args.slice(start, i).trim();
    if (!arg || (token.test(arg) && !accept(arg))) return false;
    start = i + 1;
  }
  return depth === 0;
}

// REG-ELF-GUARD-ESCAPE. Check the full half-open interval using exact
// integers. Neither a wrapped sum nor the low half of a straddling access
// is evidence of disjointness. The original expressions stay unchanged.
// Returns every escaping [base, address], or null if a use is unproven.
function irV2GuardDisjointEscapes(code, raw, uses, slot, slotSec, fileBytes, options) {
  // REG-ELF-GUARD-SPLIT. Each rule below reads one line, so that line must
  // hold whole statements. Otherwise a following " = v;" or "[1]", or a
  // preceding "p = &", turns a harmless load into a write or an escape.
  if (!uses.every(i => {
    const line = code[i].trim();
    let before = i - 1;
    while (before >= 0 && !code[before].trim()) --before;
    return line[0] !== '#' && /[;{}]$/.test(line) && (before < 0 || /^(?!#).*[;{}:]$/.test(code[before].trim()));
  })) return null;
  if (uses.length === 2 && options.linkedImageStorage &&
      irV2GuardLocalBss(code[uses[0]], code[uses[1]], slot, fileBytes, options)) return [];

  const escapes = [];
  const loads = parseElf64LoadSegments(fileBytes);
  const overlapsSection = (lo, width) => slotSec && lo < slotSec.addr + slotSec.size && slotSec.addr < lo + width;
  function address([direct, page, offset, bare, delta], width) {
    const base = BigInt('0x' + (direct ?? page ?? bare));
    const lo = base + BigInt(offset ?? delta ?? 0);
    const hi = lo + width;
    if (base === slot || hi > (1n << 64n) || (lo < slot + 8n && slot < hi)) return null;
    return lo;
  }
  const escape = ([direct, page, , bare], lo) => escapes.push([BigInt('0x' + (direct ?? page ?? bare)), lo]);
  // REG-ELF-GUARD-PAGE. unk_1f000 can be the unmapped ADRP prefix of the
  // slot at 0x1ffe8, which the receiver only needs to offset. An address
  // that leaves the function must be mapped and off the slot's page.
  function outsideSection(match) {
    if (!match) return false;
    const lo = address(match.slice(1), 8n);
    if (lo === null || overlapsSection(lo, 1n) || (lo & ~4095n) === (slot & ~4095n) ||
        (loads && !loads.some(s => s.vaddr <= lo && lo < s.vaddr + s.memsz))) return false;
    escape(match.slice(1), lo);
    return true;
  }
  function boundedAccesses(line) {
    let start = 0;
    for (const m of line.matchAll(GUARD_ACCESS)) {
      const before = line.slice(start, m.index);
      const lead = before.replace(GUARD_SCALAR_CASTS, '');
      const bare = line.slice(0, m.index).replace(GUARD_SCALAR_CASTS, '').replace(/[\s(]+$/, '');
      if ((start && !before.trim()) || GUARD_UNK.test(before) || /(?:\+\+|--)$/.test(bare) ||
          (bare.endsWith('&') && !irV2GuardEndsInOperand(bare.replace(/&&?$/, '')))) return false;
      const type = m[1] ?? (m[2] && 'uint8_t');
      let width = 16n;
      start = m.index + m[0].length;
      if (type) {
        const pointer = type.endsWith('*');
        const scalar = pointer ? type.slice(0, -1) : type;
        if (!pointer && /\bvoid\b/.test(scalar)) return false;
        const size = cElemByteSizeForUnkCast(scalar, 0);
        if (!size) return false;
        width = pointer ? 8n : BigInt(size);
        // A binary multiply followed by a pointer cast is not a load.
        if (!/(?:^|[=(,!?:+*/%|^<>~[&-]|\breturn)\s*$/.test(lead)) return false;
      } else if (line[start++] !== ')') return false;
      const after = line.slice(start).replace(/^[\s)]*/, '');
      if (/^(?:\[|->|\.|\+\+|--|(?:[+\-*/%&|^]|<<|>>)=)/.test(after)) return false;
      const lo = address(m.slice(3), width);
      if (lo === null || (/^=(?!=)/.test(after) && overlapsSection(lo, width))) return false;
    }
    return start > 0 && !GUARD_UNK.test(line.slice(start));
  }
  function plainAssignment(i, match) {
    if (!match || code[i] !== raw[i] || GUARD_UNK.test(match[1])) return false;
    const lo = address(match.slice(2), 8n);
    if (lo === null) return false;
    const near = (lo & ~4095n) === (slot & ~4095n) || overlapsSection(lo, 1n);
    // REG-ELF-GUARD-ALIAS. A nearby address must be an unused, single
    // assignment. A loop can execute even one textual assignment repeatedly.
    if (near && (uses.length !== 1 || code.some(s => /\b(?:for|while|do|goto)\b/.test(s)))) return false;
    // REG-ELF-GUARD-MAPPING: p = (void*)unk_7000000; return p; cannot
    // escape an unmapped address. A proven unused near assignment stays local.
    if (!near && loads && !loads.some(s => s.vaddr <= lo && lo < s.vaddr + s.memsz)) return false;
    if (!near) escape(match.slice(2), lo);
    const ident = match[1];
    const token = new RegExp('\\b' + ident + '\\b');
    const declaration = new RegExp('^(?:void|const char|char|uint8_t)\\* ' + ident + ';$');
    const ret = new RegExp('^return (?:' + GUARD_POINTER + ')?' + ident + ';$');
    return code.every((s, j) => {
      if (i === j || !token.test(s)) return true;
      if (near) return false;
      const line = s.trim();
      return declaration.test(line) || ret.test(line) || irV2GuardCall(line, token, arg => arg === ident);
    });
  }
  // REG-ELF-GUARD-DECAY (ir-v2-elf-relocation.test.mjs). q[1] decays
  // without &, so *p can update q[0]. A reload of *p can also recover
  // the stored address. Admit only a single use of a simple destination
  // in a body without array syntax, including split declarations.
  function plainStore(line) {
    const store = GUARD_STORE.exec(line);
    if (!store || irV2GuardTakesAddress(code)) return false;
    const lhs = line.slice(0, line.indexOf(' = '));
    const dst = /^\*(?:\(\w+\*\))?(?:([a-zA-Z_]\w*)|\(\(uint8_t\*\)([a-zA-Z_]\w*) \+ (?:0x[\da-fA-F]+|\d+)\))$/.exec(lhs);
    if (!dst) return false;
    const token = new RegExp('\\b' + (dst[1] ?? dst[2]) + '\\b', 'g');
    const text = code.join('\n');
    const body = text.slice(text.indexOf('{') + 1);
    if (body.includes('[') || body.match(token)?.length !== 1) return false;
    return outsideSection(store);
  }
  return uses.every(i => {
    const line = code[i].trim();
    return boundedAccesses(line) || outsideSection(GUARD_RETURN.exec(line)) ||
      plainStore(line) ||
      irV2GuardCall(line, GUARD_UNK, arg => outsideSection(GUARD_ARGUMENT.exec(arg)) || boundedAccesses(arg)) ||
      plainAssignment(i, GUARD_ASSIGN.exec(line));
  }) ? escapes : null;
}

function irV2GuardLocalBss(store, ret, slot, fileBytes, options) {
  // REG-ELF-BSS-SEPARATE-SLOT: he-022 writes and returns a distinct
  // local array on the next page. Ask the native output matcher and ELF
  // verifier about that pair, folding the display's page offset only in
  // the proof input. Never change the emitted address or indexed access.
  const page = /^\s*return \(void\*\)\(\(uint64_t\)(unk_([a-fA-F0-9]{1,16})) \+ ([1-9]\d{0,3})\);$/.exec(ret);
  if (page) {
    const base = BigInt('0x' + page[2]), delta = BigInt(page[3]);
    if (base % 4096n || delta >= 4096n) return false;
    const prefix = page[1] + ' + ' + page[3] + ' + ';
    if (!store.includes(prefix)) return false;
    const ident = 'unk_' + (base + delta).toString(16);
    store = store.replace(prefix, ident + ' + ');
    ret = 'return (void*)(uint64_t)' + ident + ';';
  }
  const plan = irV2UnkExtents(store + '\n' + ret, options);
  if (plan?.size !== 1) return false;
  const [output] = plan.values();
  if (!output.outputWidth || output.pageVa % BigInt(output.outputWidth)) return false;
  const size = wasmElfLocalBssSizes(fileBytes, [output.pageVa], options)?.get(output.pageVa);
  return size && size % output.outputWidth === 0 &&
    (output.pageVa >= slot + 8n || output.pageVa + BigInt(size) <= slot);
}

// REG-ELF-GUARD-PROGBITS (ir-v2-elf-relocation.test.mjs). A table in
// .rodata1 or an unnamed section has the same storage as one in .rodata.
const isReadOnlyData = s => s?.type === 1 && (s.flags & 0x407n) === 2n;

// End of the immutable data reachable from lo, 0n for live writable
// storage, or null when the backing cannot be proved.
function rodataObjectEnd(fileBytes, elf, base, lo) {
  const size = BigInt(fileBytes.length);
  const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  const loads = parseElf64LoadSegments(fileBytes);
  const sections = elf.secs.filter(s => (s.flags & 2n) && s.addr <= lo && lo < s.addr + s.size);
  if (sections.length > 1 || sections.some(s => s.flags & 0x400n)) return null;
  const [sec] = sections;
  if (!isReadOnlyData(sec)) {
    // REG-ELF-GUARD-MAPPING: neither a TLS template nor code in an RX
    // segment can use the ordinary live writable-storage path.
    const owners = loads?.filter(s => s.vaddr <= lo && lo < s.vaddr + s.memsz);
    return owners?.length === 1 && (owners[0].flags & 2) ? 0n : null;
  }
  if (sec.offset + sec.size > size) return null;
  const objects = [];
  for (const table of elf.secs) {
    if (table.type !== 2 && table.type !== 11) continue;
    if (table.entsize !== 24 || table.size % 24n || table.offset + table.size > size) return null;
    for (let p = Number(table.offset), stop = p + Number(table.size); p < stop; p += 24) {
      if ((fileBytes[p + 4] & 15) !== 1) continue; // STT_OBJECT
      const owner = elf.secs[dv.getUint16(p + 6, true)];
      if (!isReadOnlyData(owner)) continue;
      const va = dv.getBigUint64(p + 8, true), end = va + dv.getBigUint64(p + 16, true);
      // REG-ELF-GUARD-GAP: a symbol from another section claiming bytes
      // of the table contradicts the section bounds, even across .dynsym.
      if (owner !== sec) {
        if (va < sec.addr + sec.size && (va >= sec.addr || end > sec.addr)) return null;
        continue;
      }
      if (va < sec.addr || end > sec.addr + sec.size) return null;
      objects.push({ va, end });
    }
  }
  let va = sec.addr, end = sec.addr + sec.size;
  const object = objects.find(o => o.va <= lo && lo < o.end);
  if ((sec.flags & 0x20n) && sec.entsize === 1) {
    // REG-ELF-GUARD-STRING: p[-1] may reach the prefix of a merged
    // string. Both boundaries must be in the copy, including its NUL.
    const at = Number(sec.offset + lo - sec.addr), stop = Number(sec.offset + sec.size);
    let p = at;
    while (p < stop && fileBytes[p] !== 0) ++p;
    if (p === stop) return null;
    end = lo + BigInt(p - at) + 1n;
    p = at;
    while (p > Number(sec.offset) && fileBytes[p - 1] !== 0) --p;
    va = lo - BigInt(at - p);
    if (objects.some(o => o.va < end && va < o.end)) return null;
  } else if (object) {
    ({ va, end } = object);
    // Only exact aliases can agree on the enclosing extent.
    if (objects.some(o => o.va < end && va < o.end && (o.va !== va || o.end !== end))) return null;
  } else {
    // REG-ELF-GUARD-GAP: strip -x can leave a .symtab but remove tbl.
    // Its first int 65 looks like "A" followed by NUL. Bound the entire
    // gap by sized neighbors, excluding e.g. pad70000's unrelated array.
    for (const o of objects) {
      if (o.va === o.end) continue;
      if (o.end <= lo && o.end > va) va = o.end;
      if (o.va >= lo && o.va < end) end = o.va;
    }
    if (objects.some(o => o.va < end && va < o.end)) return null;
  }
  if (objects.some(o => o.va === o.end && va <= o.va && o.va < end)) return null;
  // REG-ELF-GUARD-STRADDLE: tbl + 7 may be in the page while tbl is not.
  if (va < base || end - base > 65536n) return null;
  const owners = loads?.filter(s => s.vaddr < end && va < s.vaddr + s.memsz);
  if (owners?.length !== 1) return null;
  const [load] = owners;
  return load.filesz <= load.memsz && va >= load.vaddr && end <= load.vaddr + load.filesz && !(load.flags & 2) &&
    load.offset + va - load.vaddr === sec.offset + va - sec.addr ? end : null;
}

function irV2GuardElf(inputText, fileBytes, options) {
  if (!fileBytes || typeof inputText !== 'string' || !mayLoadIrV2StackGuard(inputText) || !inputText.includes('unk_')) return null;
  // REG-ELF-GUARD-REFRESH. The caller may have patched the image in place.
  // A cached symbol or section table would then describe the old bytes.
  ELF64_SYMBOL_CACHE.delete(fileBytes);
  const elf = parseElf64SectionsAndRelocs(fileBytes, {options});
  // REG-ELF-GUARD-READER: reuse even a rejected slot's current metadata.
  // Above the loader's 1 MiB cap we must still avoid indexing 50k symbols.
  // Only static images without relocations need the named-object index.
  return elf?.secs.some(s => s.type === 4 || s.type === 9) ? elf : null;
}

function rewriteIrV2StackGuardGotLoads(inputText, fileBytes, options = {}, elf = irV2GuardElf(inputText, fileBytes, options)) {
  const typed = inputText.includes(IR_V2_TYPED_GUARD_LOAD);
  const foldedTyped = inputText.includes(IR_V2_TYPED_GUARD_LOAD + 'unk_');
  const relocs = elf?.symbolRelocs;
  if (!(relocs instanceof Map) || relocs.size === 0) return null;
  const replaced = new Set();

  // REG-TYPED-GUARD-GOT (ir-v2-elf-relocation.test.mjs). With the GOT
  // in the middle of an ADRP page its prefix may be unmapped. A typed
  // load at page + offset is a pointer to the live guard, never file data.
  // The symbol map alone cannot rule out two relocations for the same slot.
  function guardSlot() {
    const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
    const type = dv.getUint16(16, true);
    // Historical section-only, unlinked inputs can describe a void slot
    // without a target ABI. Never use that convention for a linked image.
    const unlinked = !options.linkedImageStorage && !options.autoWasm && !typed && !type && !dv.getUint16(18, true) && !dv.getUint16(56, true);
    if (!unlinked && (![2, 3].includes(type) || dv.getUint16(18, true) !== 183)) return null;
    let slot = null;
    for (const [addr, rel] of relocs) {
      if (rel.name !== IR_V2_STACK_GUARD_SYMBOL || rel.type !== R_AARCH64_GLOB_DAT || rel.addend !== 0n) continue;
      if (slot !== null || addr % 8n) return null;
      slot = addr;
    }
    if (slot === null) return null;
    const owners = parseElf64LoadSegments(fileBytes)?.filter(s => slot < s.vaddr + s.memsz && s.vaddr < slot + 8n);
    if (!unlinked) {
      if (owners?.length !== 1) return null;
      const owner = owners[0];
      if ((owner.flags & 7) !== 6 || slot < owner.vaddr || slot + 8n > owner.vaddr + owner.memsz) return null;
    }

    let found = null;
    for (const sec of elf.secs) {
      if (sec.type === 9 || sec.type === 19) return null; // REL or packed RELR
      if (sec.type !== 4) continue;
      if (sec.entsize !== 24 || sec.size % 24n || sec.offset + sec.size > BigInt(fileBytes.length)) return null;
      for (let p = Number(sec.offset), end = p + Number(sec.size); p < end; p += 24) {
        const addr = dv.getBigUint64(p, true);
        const kind = dv.getUint32(p + 8, true);
        if (kind === 1024 && addr < slot + 8n) return null; // unbounded COPY
        if (addr + (kind === 1031 || kind === 1043 ? 16n : 8n) <= slot || slot + 8n <= addr) continue;
        if (found || addr !== slot || (!unlinked && !(sec.flags & 2n)) || kind !== R_AARCH64_GLOB_DAT ||
            dv.getBigInt64(p + 16, true) !== 0n) return null;
        const sym = elf.secs[sec.link];
        const index = dv.getUint32(p + 12, true);
        if (!index || sym?.type !== 11 || sym.entsize !== 24 || sym.offset + sym.size > BigInt(fileBytes.length) ||
            (index + 1) * 24 > Number(sym.size)) return null;
        const entry = Number(sym.offset) + index * 24;
        // Only an undefined, global STT_OBJECT with default visibility.
        if ((fileBytes[entry + 4] !== 0x11 && !(unlinked && !fileBytes[entry + 4])) ||
            fileBytes[entry + 5] || dv.getUint16(entry + 6, true) || dv.getBigUint64(entry + 8, true)) return null;
        // The shared relocation map strips version suffixes. Verify the
        // exact current dynamic string as well.
        const str = elf.secs[sym.link];
        const name = dv.getUint32(entry, true);
        if (str?.type !== 3 || str.offset + str.size > BigInt(fileBytes.length) ||
            name + IR_V2_STACK_GUARD_SYMBOL.length >= Number(str.size)) return null;
        const start = Number(str.offset) + name;
        for (let i = 0; i < IR_V2_STACK_GUARD_SYMBOL.length; ++i) {
          if (fileBytes[start + i] !== IR_V2_STACK_GUARD_SYMBOL.charCodeAt(i)) return null;
        }
        if (fileBytes[start + IR_V2_STACK_GUARD_SYMBOL.length]) return null;
        found = { relocation:p, symbol:entry, spelling:start };
      }
    }
    return found && (unlinked || loaderMatchesGuard(fileBytes, slot, found,
      foldedTyped ? {...options, linkedImageStorage:true} : options)) ? slot : null;
  }

  // REG-ELF-GOT-LVALUE (ir-v2-elf-relocation.test.mjs): replacing
  // &*(void**)slot or *(void**)slot = p with a guard read is invalid C.
  // Both pointer spellings require a complete unmasked read, the same
  // relocation proof and no external engine helper (REG-TYPED-GUARD-GOT).
  const masked = maskCCodeForUnkScan(inputText);
  if (/\bextern\s+[^;{}]*\b__hex_\w+\s*\(/.test(masked) || inputText.includes(IR_V2_STACK_GUARD_SYMBOL)) return null;
  const slot = guardSlot();
  if (slot === null) return null;
  const load = /( = | == | != |\breturn )(\*?)\*\((uint64_t|void)\*\*\)(?:\(\(uint8_t\*\)unk_([0-9a-fA-F]{1,16}) \+ (0x[0-9a-fA-F]{1,16}|[1-9]\d{0,19}|0)\)|unk_([0-9a-fA-F]{1,16}))(?=;|\) \{)/g;
  const rewritten = inputText.replace(load, (whole, op, deref, type, page, off, folded, at) => {
    if (!masked.startsWith(whole, at) || BigInt('0x' + (page ?? folded)) + BigInt(off ?? 0) !== slot) return whole;
    // REG-ELF-FOLDED-GUARD (ir-v2-elf-relocation.test.mjs). A folded
    // unk_1FFE8 has zero displacement. The slot and loader proofs above
    // apply unchanged to both pointer and double-dereferenced reads.
    if (type === 'void' ? deref : op === 'return ') return whole;
    replaced.add('unk_' + (page ?? folded));
    return op + (type === 'void' ? '(void*)&' : deref ? '' : '&') + IR_V2_STACK_GUARD_SYMBOL;
  });
  if (!replaced.size) return null;
  // REG-TYPED-GUARD-GOT: a dead page extern prevents faithful TU
  // packaging. Only remove printer declarations for fully replaced pages.
  const blockLines = new Set();
  const code = maskCCodeForUnkScan(rewritten, blockLines).split('\n');
  const raw = rewritten.split('\n');
  const decls = irV2UnkExterns(raw, code, blockLines);
  const uses = [];
  for (let i = 0; i < raw.length; ++i) {
    if (!decls.has(i) && GUARD_UNK.test(code[i])) {
      if (uses.length >= 64) return null;
      uses.push(i);
      for (const use of code[i].matchAll(/\bunk_[0-9a-fA-F]+\b/g)) replaced.delete(use[0]);
    }
  }
  const returnExtents = new Map();
  if (uses.length) {
    const slotSec = elf.secs.find(s => (s.flags & 2n) && s.size && slot >= s.addr && slot < s.addr + s.size) || null;
    const escapes = irV2GuardDisjointEscapes(code, raw, uses, slot, slotSec, fileBytes, options);
    if (!escapes) return null;
    // REG-ELF-GUARD-ARRAY (ir-v2-elf-relocation.test.mjs). A returned, stored,
    // assigned or passed tbl + 7 can expose the rest of an integer array, as
    // in escape.elf f_store. Back everything that the receiver can reach.
    for (const [base, lo] of escapes) {
      const end = rodataObjectEnd(fileBytes, elf, base, lo);
      if (end === null) return null;
      if (end) returnExtents.set(base, Math.max(returnExtents.get(base) ?? 0, Number(end - base)));
    }
  }
  const keepLine = (_, i) => !replaced.has(decls.get(i));
  const lines = raw.filter(keepLine);
  const removed = raw.length - lines.length;
  const insertAt = irV2DeclarationStart(raw, code, blockLines, keepLine);
  lines.splice(insertAt, 0, `extern unsigned long ${IR_V2_STACK_GUARD_SYMBOL};`);
  return { text: lines.join('\n'), addedLines: 1 - removed, returnExtents };
}

// REG-IRV2-SCALAR-ADRP-PREFIX: A linked AArch64 image may map its data
// segment starting inside the page targeted by ADRP. When every use of that
// page is the same literal-offset typed dereference, the actual bytes are at
// the effective address; the unused, unmapped prefix is not part of the
// object. Change the anchor only after proving all references and backing.
function rebaseIrV2ScalarAdrpPage(text, fileBytes, dwarfGlobals) {
  if (!(fileBytes instanceof Uint8Array) || fileBytes.length < 64) return null;
  const elf = parseElf64SectionsAndSyms(fileBytes);
  const segments = parseElf64LoadSegments(fileBytes, true);
  if (!elf || !segments) return null;
  const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  if (dv.getUint16(16, true) !== 2 || dv.getUint16(18, true) !== 183) return null; // ET_EXEC, EM_AARCH64
  // No dynamic relocation, packed relocation or TLS semantics are carried by
  // this fallback. BSS can be supported separately; this is file-backed data.
  if (elf.secs.some((s) => [4, 6, 9, 19].includes(s.type) || (s.flags & 0x400n) !== 0n)) return null;
  const masked = maskCCodeForUnkScan(text);
  const declarations = [...masked.matchAll(/^extern unsigned char (unk_[0-9a-fA-F]+)\[\];$/gm)];
  if (declarations.length !== 1) return null;
  const token = declarations[0][1];
  const occurrences = [...masked.matchAll(/\bunk_[0-9a-fA-F]+\b/g)];
  if (occurrences.length < 2 || occurrences.some((m) => m[0] !== token)) return null;
  const uses = [...masked.matchAll(
    /\*\((u?int(?:8|16|32|64)_t)\*\)\(\(uint8_t\*\)(unk_[0-9a-fA-F]+) \+ (0x[0-9a-fA-F]+|\d+)\)/g,
  )];
  if (uses.length + 1 !== occurrences.length || uses.some((m) => m[2] !== token)) return null;
  let reads = false;
  let writes = false;
  for (const use of uses) {
    const before = masked.slice(masked.lastIndexOf('\n', use.index) + 1, use.index).trim();
    const tail = masked.indexOf('\n', use.index + use[0].length);
    const after = masked.slice(use.index + use[0].length, tail < 0 ? masked.length : tail).trim();
    // The match is a whole dereference at this offset. Around it, exclude an
    // escaping address (&, ++, --), a subscript or member, a call through the
    // value and a compound assignment. REG-DISPLAY-FOLD puts the access inside
    // larger expressions, for example in the linked fixture use_three:
    //   *(uint64_t*)((uint8_t*)unk_220000 + 0x208) = sub_210158(a1, a2, a3);
    //   return *(uint64_t*)((uint8_t*)unk_220000 + 0x208) + 9;
    const prev = masked[use.index - 1];
    if (!before && /^= [^=]/.test(after)) writes = true;
    else if (before && /[\s()]/.test(prev) && !/(?:[&+\-]|\bsizeof)\s*\(+$/.test(before) &&
        /^(?:[;,)?:]|[+\-*\/%&|^] |(?:<<|>>|[=!<>]=|[<>]|&&|\|\|) )/.test(after)) reads = true;
    else return null;
  }
  if (!reads || !writes) return null;
  const ty = uses[0][1];
  const delta = BigInt(uses[0][3]);
  if (uses.some((m) => m[1] !== ty || BigInt(m[3]) !== delta)) return null;
  const width = BigInt(cElemByteSizeForUnkCast(ty));
  const page = BigInt('0x' + token.slice(4));
  const addr = page + delta;
  if (page === 0n || page % 4096n !== 0n || delta === 0n || delta + width > 4096n ||
      addr % width !== 0n || addr + width > 0xffffffffffffffffn) return null;
  if (segments.some((s) => page >= s.vaddr && page < s.vaddr + s.memsz)) return null;
  const owners = segments.filter((s) => addr < s.vaddr + s.memsz && s.vaddr < addr + width);
  if (owners.length !== 1) return null;
  const seg = owners[0];
  if ((seg.flags & 7) !== 6 || seg.filesz > seg.memsz || seg.offset + seg.filesz > BigInt(fileBytes.length) || addr < seg.vaddr || addr + width > seg.vaddr + seg.filesz ||
      addr + width > seg.vaddr + seg.memsz || seg.offset + addr + width - seg.vaddr > BigInt(fileBytes.length)) return null;
  const data = elf.secs.filter((s) => s.addr > 0n && addr < s.addr + s.size && s.addr < addr + width);
  if (data.length !== 1 || data[0].type !== 1 || (data[0].flags & 7n) !== 3n ||
      addr < data[0].addr || addr + width > data[0].addr + data[0].size ||
      data[0].offset + addr - data[0].addr !== seg.offset + addr - seg.vaddr) return null;
  // Reuse a single *extern* rather than inventing private storage: another
  // linked function may read/write the same global through its name. Require
  // the whole aligned scalar at the start of a strong, same-section object.
  const name = elf.dataSyms.get(addr);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name ?? '') || IR_V2_UNK_NAME_KEYWORDS.has(name) || new RegExp(`\\b${name}\\b`).test(masked)) return null;
  const sectionIndex = elf.secs.indexOf(data[0]);
  // Preserve the semantic producer's real debug type rather than replacing it
  // with a machine storage width. Only non-debug scalar display needs this.
  const addressKey = addr.toString(16);
  const debug = dwarfGlobals instanceof Map ? dwarfGlobals.get(addressKey)
    : Object.hasOwn(dwarfGlobals ?? {}, addressKey) ? dwarfGlobals[addressKey] : null;
  const knownInt = debug?.indexedInt === addressKey && debug.name === name &&
    debug.cType === 'int32_t' && debug.byteSize === 4 && width === 4n;
  if (debug != null && !knownInt) return null;
  let exactObjects = 0;
  for (const table of elf.secs) {
    if (table.type !== 2) continue;
    if (!Number.isSafeInteger(table.entsize) || table.entsize < 24 || table.offset + table.size > BigInt(fileBytes.length)
        || table.size % BigInt(table.entsize) !== 0n) return null;
    const strings = elf.secs[table.link];
    if (!strings || strings.type !== 3 || strings.offset + strings.size > BigInt(fileBytes.length)) return null;
    for (let pos = Number(table.offset); pos + 24 <= Number(table.offset + table.size); pos += table.entsize) {
      const offset = dv.getUint32(pos, true);
      if (BigInt(offset + name.length) >= strings.size) continue;
      const start = Number(strings.offset) + offset;
      if (fileBytes[start + name.length] !== 0 ||
          !Array.from(name).every((ch, i) => fileBytes[start + i] === ch.charCodeAt(0))) continue;
      if (dv.getUint8(pos + 4) !== 0x11 || dv.getUint16(pos + 6, true) !== sectionIndex ||
          dv.getBigUint64(pos + 8, true) !== addr || dv.getBigUint64(pos + 16, true) !== width) return null;
      exactObjects += 1;
    }
  }
  if (exactObjects !== 1) return null;
  let result = text;
  for (let i = uses.length - 1; i >= 0; i -= 1) {
    const { index, 0: matched } = uses[i];
    result = result.slice(0, index) + name + result.slice(index + matched.length);
  }
  const decl = declarations[0];
  const declaration = knownInt ? 'extern int ' + name + ';'
    : `extern volatile ${ty} ${name}; /* hex: ${width * 8n}-bit access at 0x${addr.toString(16)}; source type unknown */`;
  return { text:result.slice(0, decl.index) + declaration + result.slice(decl.index + decl[0].length),
    linkedStorageTypeUnproven:!knownInt };
}

export function materializeIrV2UnkGlobals(inputText, opts = {}) {
  opts.signal?.throwIfAborted();
  const elf = irV2GuardElf(inputText, opts?.fileBytes, opts);
  const guard = elf && rewriteIrV2StackGuardGotLoads(inputText, opts.fileBytes, opts, elf);
  const mat = materializeIrV2UnkGlobalsCore(guard?.text ?? inputText, opts, guard?.returnExtents, elf);
  // REG-ELF-GUARD-ROLLBACK. TLS templates cannot be represented as
  // ordinary globals, even via a rebased display. Discard any provisional
  // guard rewrite together with its line offsets.
  if (mat === null) {
    return { text:inputText, addedLines:0, unresolvedRelocations:false, unresolvedUnkCount:1 };
  }
  if (guard) {
    if (mat.unresolvedRelocations) return { ...mat, text: inputText, addedLines: 0 };
    return { ...mat, addedLines: (mat.addedLines || 0) + guard.addedLines };
  }
  if (opts.allowLinkedStorageDisplay === true && mat.unresolvedUnkCount === 1 && !mat.unresolvedRelocations) {
    const rebased = rebaseIrV2ScalarAdrpPage(inputText, opts.fileBytes, opts.dwarfGlobals);
    if (rebased) {
      return { ...rebased, addedLines: 0, unresolvedUnkCount: 0, unresolvedRelocations: false };
    }
  }
  return mat;
}

// REG-IR-V2-ELF-MASKED-RODATA-SIZE: count both qwords of an exact linked
// table read before sizing its backing. Leave the emitted expression alone.
// Deliberately only recognize a stand-alone single-read function;
// reject unproved indexed accesses instead of emitting a short backing.
function maskedRodataReadEnd(text, ident, base, fileBytes, elfInfo, loadSegs) {
  if (!elfInfo || !loadSegs || (base & 4095n) !== 0n) return 0;
  const fn = /^\s*(?:#include[ \t]+<stdint\.h>[ \t]*\n\s*)?(?:u?int64_t|uintptr_t)\s+[A-Za-z_]\w*\s*\(\s*(?<paramType>u?int(?:8|16|32|64)_t)\s+(?<arg>[A-Za-z_]\w*)\s*\)\s*\{(?<body>[^{}]*)\}\s*$/.exec(text)?.groups;
  if (!fn || text.indexOf(ident) !== text.lastIndexOf(ident)) return 0;
  const number = '(?:0x[0-9a-fA-F]{1,16}|[1-9][0-9]{0,19}|0)';
  const id = '[A-Za-z_]\\w*';
  const load = `\\*\\(uint64_t\\s*\\*\\)\\(\\(uint64_t\\)${ident}\\s*\\+\\s*(?<offset>${number})\\s*\\+\\s*`;
  const direct = new RegExp(`^\\s*return\\s+${load}8ULL\\s*\\*\\s*\\(${fn.arg}\\s*&\\s*(?:1|0x1)\\)\\);\\s*$`)
    .exec(fn.body)?.groups;
  // Before cleanup the actual WASM printer saves the declared input, copies
  // that spill into an index temporary, loads the word, and returns it. Do
  // not treat different declarations, aliases, writes or extra uses as proof.
  const split = direct ? null : new RegExp(
    `^\\s*${fn.paramType}\\s+(?<index>${id});\\s*uint64_t\\s+(?<word>${id});\\s*${fn.paramType}\\s+(?<spill>${id});\\s*` +
    `\\k<spill>\\s*=\\s*${fn.arg};\\s*\\k<index>\\s*=\\s*\\k<spill>;\\s*\\k<word>\\s*=\\s*${load}` +
    `\\(\\(uint64_t\\)\\(\\k<index>\\s*&\\s*(?:1|0x1)\\)\\s*<<\\s*3\\)\\);\\s*return\\s+\\k<word>;\\s*$`
  ).exec(fn.body)?.groups;
  // REG-DISPLAY-FOLD prints the index and the loaded word inside the return:
  //   sv_4 = a1; return *(uint64_t*)((uint64_t)unk_200000 + 376 + ((uint64_t)(sv_4 & 1) << 3));
  const folded = direct || split ? null : new RegExp(
    `^\\s*${fn.paramType}\\s+(?<spill>${id});\\s*\\k<spill>\\s*=\\s*${fn.arg};\\s*return\\s+${load}` +
    `\\(\\(uint64_t\\)\\(\\k<spill>\\s*&\\s*(?:1|0x1)\\)\\s*<<\\s*3\\)\\);\\s*$`
  ).exec(fn.body)?.groups;
  const names = split ? [fn.arg, split.index, split.spill, split.word] : folded ? [fn.arg, folded.spill] : [];
  if (!direct && (!names.length || new Set(names).size !== names.length)) return 0;
  const offset = BigInt((direct || split || folded).offset);
  if (offset + 16n > 65536n) return 0;
  const lo = base + offset, hi = lo + 16n;
  if ((lo & 7n) !== 0n || hi > (1n << 64n)) return 0;

  const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  if (dv.getUint16(16, true) !== 2 || dv.getUint16(18, true) !== 183) return 0;
  // ET_EXEC can still be dynamically relocated. Only enable this proof for
  // static non-TLS images without relocation tables, including packed RELR.
  // parseElf64LoadSegments has already checked the program-header frame.
  const phoff = Number(dv.getBigUint64(32, true));
  const phsize = dv.getUint16(54, true), phnum = dv.getUint16(56, true);
  for (let i = 0; i < phnum; i++) {
    const type = dv.getUint32(phoff + i * phsize, true);
    if (type === 2 || type === 3 || type === 7) return 0; // PT_DYNAMIC/INTERP/TLS
  }
  if (elfInfo.secs.some(sec => [4, 6, 9, 19].includes(sec.type) || (sec.flags & 0x400n) !== 0n)) return 0;

  const sections = elfInfo.secs.filter(sec => (sec.flags & 2n) !== 0n && sec.size > 0n && sec.addr < hi && sec.addr + sec.size > lo);
  if (sections.length !== 1) return 0;
  const [ro] = sections;
  if (!isReadOnlyData(ro) || (ro.flags & 0x800n) !== 0n ||
      lo < ro.addr || hi > ro.addr + ro.size || ro.offset + ro.size > BigInt(fileBytes.length)) return 0;
  const loads = loadSegs.filter(seg => seg.vaddr < hi && seg.vaddr + seg.memsz > base);
  if (loads.length !== 1) return 0;
  const [seg] = loads;
  if ((seg.flags & 7) !== 4 || base < seg.vaddr || seg.filesz > seg.memsz || hi > seg.vaddr + seg.filesz ||
      seg.offset + seg.filesz > BigInt(fileBytes.length) ||
      seg.offset + lo - seg.vaddr !== ro.offset + lo - ro.addr) return 0;

  const sectionIndex = elfInfo.secs.indexOf(ro);
  let namesTable = false;
  let remaining = 65536; // scan once for this exact single-return case, never per reference
  for (const symtab of elfInfo.secs) {
    if (symtab.type !== 2) continue; // SHT_SYMTAB
    const strings = elfInfo.secs[symtab.link];
    if (symtab.entsize !== 24 || symtab.size % 24n !== 0n ||
        symtab.offset + symtab.size > BigInt(fileBytes.length) ||
        strings?.type !== 3 || strings.offset + strings.size > BigInt(fileBytes.length)) return 0;
    const count = Number(symtab.size / 24n), start = Number(symtab.offset);
    if (count > remaining) return 0;
    remaining -= count;
    for (let i = 0; i < count; i++) {
      const p = start + i * 24;
      if ((fileBytes[p + 4] & 0xf) !== 1 || dv.getUint16(p + 6, true) !== sectionIndex) continue;
      const addr = dv.getBigUint64(p + 8, true), size = dv.getBigUint64(p + 16, true);
      if (size === 0n || addr >= hi || addr + size <= lo) continue;
      const name = BigInt(dv.getUint32(p, true));
      if (addr !== lo || size !== 16n || namesTable ||
          name === 0n || name >= strings.size || fileBytes[Number(strings.offset + name)] === 0) return 0;
      namesTable = true;
    }
  }
  // The bytes are proved by the read-only mapping and the index bound.
  // A stripped ELF need not retain an object name to back those bytes.
  return Number(offset + 16n);
}

const UNK_EXTENTS = 'ida_unk_extents';

// REG-IR-V2-UNK-EXTENTS: readBytes may reenter the engine. Decode all
// spellings and copy the offset lists before releasing this single lease.
function irV2ExtentPacket(ex, text, ranges) {
  if (!resetScratchSafe(ex, UNK_EXTENTS)) return null;
  let result = null;
  try {
    // Each occurrence occupies at least six code units (including the
    // separator), costs at most two 8-byte refs and two u32 offsets.
    // Each distinct spelling reserves one 40-byte row and <4 table slots.
    const bound = Math.ceil(text.length / 6);
    // Modes 5 and 6 mask non-code text. Only mode 6 needs the extra
    // two u32 bounds per spelling for the linked section check.
    const size = Math.min(UNK_BYTES, 128 + 6 * text.length + 24 * bound + (ranges ? 144 : 136) * Math.min(bound, 32768));
    const ptr = allocEngineScratch(ex, size);
    if (!ptr) return null;
    const header = new Uint32Array(ex.memory.buffer, ptr, 3);
    const source = new Uint8Array(ex.memory.buffer, ptr + 12, size - 12);
    header.fill(0);
    const { read, written } = textEncoder.encodeInto(text, source);
    if (read !== text.length) return null;
    const count = ex.hex_ida_cleanup(ptr, size, ranges ? 6 : 5, written, 26);
    const rows = header[0], offsets = header[1], total = header[2];
    if (!Number.isInteger(count) || count < 0 || count > Math.min(bound, 32768) ||
        rows < 12 + written || offsets < rows + 40 * count || total > 2 * bound ||
        offsets + 4 * total + (ranges ? 8 * count : 0) > size || ((rows | offsets) & 3)) return null;
    const table = new Uint32Array(ex.memory.buffer, ptr + rows, count * 10);
    const refs = new Uint32Array(ex.memory.buffer, ptr + offsets, total);
    const bounds = ranges ? new Uint32Array(ex.memory.buffer, ptr + offsets + 4 * total, 2 * count) : null;
    const map = new Map();
    let from = 0, previous = 0;
    for (let i = 0; i < table.length; i += 10) {
      const start = table[i], length = table[i + 1], flags = table[i + 2];
      const allUses = table[i + 3], accessUses = table[i + 4];
      const exact = table[i + 5], padded = table[i + 6];
      const rangeIndex = (i / 10) * 2;
      const lo = bounds?.[rangeIndex] ?? 0, hi = bounds?.[rangeIndex + 1] ?? 0;
      if (hi > 65536 || (hi ? lo >= hi : lo !== 0)) return null;
      const indexEnd = table[i + 7], castEnd = table[i + 8], end = table[i + 9];
      // REG-EXTENT-MODES (wasm-pseudoc-batch): mode 5 extends the
      // mode 3 read packet with an independent BSS width in bits 22+.
      const outputWidth = flags >>> 22;
      const forwardIndex = !!(flags & (1 << 21));
      const readEnd = (flags >>> 4) & 0x1ffff;
      if (outputWidth && (![2, 4, 8].includes(outputWidth) || (flags & 15) !== 12 ||
          forwardIndex || readEnd || count !== 1 || allUses !== 2 || accessUses !== 1 || end !== 0)) return null;
      if (start < previous || start + length > written || readEnd > 65537 || !allUses || accessUses > allUses ||
          !exact || padded < Math.max(exact, 64) || from > indexEnd || indexEnd > castEnd ||
          castEnd > end || end > total) return null;
      const ident = unkDecoder.decode(source.subarray(start, start + length));
      if (!/^unk_[0-9a-fA-F]+$/.test(ident) || map.has(ident)) return null;
      map.set(ident, {
        pageVa: BigInt('0x' + ident.slice(4)), defined: flags & 1, scaled: flags & 2, hasDynamicAccess: flags & 4,
        reads: { escapes: !!(flags & 8), end: readEnd }, forwardIndex,
        allUses, accessUses, exact, padded, referencedOffs: new Set(refs.subarray(from, end)),
        rawOffsets: refs.slice(castEnd, end), outputWidth, lo, hi,
      });
      previous = start + length;
      from = end;
    }
    if (from === total) result = map;
  } catch (error) {
    return noteWasmFailure(UNK_EXTENTS, ex, error);
  } finally {
    if (!resetScratchSafe(ex, UNK_EXTENTS)) result = null;
  }
  if (result) recordWasmCall(UNK_EXTENTS);
  return result;
}

function irV2UnkExtents(text, options, ranges = false) {
  const manualJs = getEngineMode(options) === 'js';
  const ex = manualJs ? null : getHexEngineExportsSafe();
  if (typeof ex?.hex_ida_cleanup === 'function' && text.length <= UNK_BYTES) {
    const plan = irV2ExtentPacket(ex, text, ranges);
    if (plan) return plan;
  }
  // Keep interactive output unresolved when the analyzer is unavailable.
  // Never infer addresses again in JS after a failed engine request.
  if (!manualJs) recordFallback(UNK_EXTENTS + ':unavailable');
  if (options.autoWasm || options.engineOnly) autoWasmRequired(UNK_EXTENTS, 'hex_ida_cleanup');
  return null;
}

// REG-IR-LIVE-RO-OBJECT: a bare address can escape to a routine which reads
// across an entire object, e.g. Huffbench's memcmp of 500 bytes. The extent
// pass alone sees a pointer, not the read length. Preserve the exact immutable
// ELF object where the file/VA mappings agree; do not infer a libc signature
// from the callee's name. Existing relocation validation still runs afterwards.
function linkedReadOnlyObjectSizes(fileBytes, elf, wanted) {
  const result = new Map();
  if (!wanted.size) return result;
  const loads = parseElf64LoadSegments(fileBytes, true);
  if (!loads?.length || elf.secs.some(s => [4, 9, 19].includes(s.type))) return result;
  const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  if (dv.getUint16(16, true) !== 2 || dv.getUint16(18, true) !== 183) return result;
  if (wanted.size > 32) return result;
  const objectsBySection = new Map();
  const matchedSections = new Map();
  let budget = 65536;
  for (const table of elf.secs) {
    if (table.type !== 2) continue;
    if (table.entsize !== 24 || table.size % 24n !== 0n ||
        table.offset + table.size > BigInt(fileBytes.length) || table.size / 24n > BigInt(budget)) return new Map();
    budget -= Number(table.size / 24n);
    for (let p = Number(table.offset), end = p + Number(table.size); p < end; p += 24) {
      if ((dv.getUint8(p + 4) & 15) !== 1) continue; // STT_OBJECT
      const va = dv.getBigUint64(p + 8, true);
      const size = dv.getBigUint64(p + 16, true), endVa = va + size;
      const index = dv.getUint16(p + 6, true), sec = elf.secs[index];
      const ro = isReadOnlyData(sec);
      if (ro && size > 0n) {
        let ranges = objectsBySection.get(index);
        if (!ranges) objectsBySection.set(index, ranges = []);
        ranges.push([va, endVa]);
      }
      if (!wanted.has(va) || !ro) continue;
      let valid = false;
      if (size > 0n && size <= 65536n && va >= sec.addr && endVa <= sec.addr + sec.size &&
          !elf.secs.some(s => s !== sec && (s.flags & 2n) && s.addr < endVa && s.addr + s.size > va)) {
        const mappings = loads.filter(seg => seg.vaddr < endVa && seg.vaddr + seg.memsz > va);
        if (mappings.length === 1) {
          const [seg] = mappings;
          valid = (seg.flags & 7) === 4 && seg.vaddr <= va && endVa <= seg.vaddr + seg.filesz &&
            seg.filesz <= seg.memsz && seg.offset + endVa - seg.vaddr <= BigInt(fileBytes.length) &&
            seg.offset + va - seg.vaddr === sec.offset + va - sec.addr;
        }
      }
      const length = valid ? Number(size) : 0;
      result.set(va, result.has(va) && result.get(va) !== length ? 0 : length);
      matchedSections.set(va, index);
    }
  }
  for (const [va, length] of result) {
    if (!length) continue;
    const end = va + BigInt(length);
    if (objectsBySection.get(matchedSections.get(va)).some(([lo, hi]) =>
      lo < end && hi > va && (lo !== va || hi !== end))) result.set(va, 0);
  }
  return result;
}

// REG-ELF-RELRO-Q-COPY, REG-ELF-RODATA-Q-ANCHOR
// (wasm-ir-v2-unk-globals.test.mjs). The printer's Q helper copies exactly
// 16 bytes. An arbitrary function of the same name is not a width proof.
const IR_V2_Q_COPY = 'static inline unsigned __int128 __hex_a64_load_q(const void* p) {\n' +
  '    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;\n}';
const IR_V2_Q_READ = /( = |\breturn )__hex_a64_load_q\(\(void\*\)\(\(uint64_t\)(unk_[0-9a-fA-F]+) \+ ([1-9]\d{0,3})\)\)(?=;)/g;

function irV2ConstantQAnchor(text, ident, use, file, masked) {
  if (!masked.includes(IR_V2_Q_COPY)) return null;
  const [read] = masked.matchAll(IR_V2_Q_READ);
  if (!read || read[2] !== ident || !text.startsWith(read[0], read.index) || Number(read[3]) >= 4096) return null;
  const loads = parseElf64LoadSegments(file, true);
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (!loads?.length || dv.getUint16(16, true) !== 2 || dv.getUint16(18, true) !== 183 ||
      dv.getUint16(54, true) !== 56 || dv.getUint16(58, true) !== 64) return null;
  const elf = parseElf64SectionsAndSyms(file, true);
  if (elf.secs.some(s => [4,6,9,19,0x60000001,0x60000002].includes(s.type))) return null;
  const pageVa = use.pageVa + BigInt(read[3]), endVa = pageVa + 16n;
  const owners = loads.filter(s => s.vaddr < endVa && pageVa < s.vaddr + s.memsz);
  const sections = elf.secs.filter(s => (s.flags & 2n) && s.addr < endVa && pageVa < s.addr + s.size);
  const [seg] = owners, [sec] = sections;
  if (owners.length !== 1 || sections.length !== 1 || endVa >= (1n << 64n) ||
      seg.vaddr + seg.memsz >= (1n << 64n) ||
      seg.flags !== 4 || seg.vaddr > pageVa || seg.filesz > seg.memsz || seg.vaddr + seg.filesz < endVa ||
      seg.offset + seg.filesz > BigInt(file.length) || sec.name !== '.rodata' || sec.type !== 1 || sec.flags !== 2n ||
      sec.addr > pageVa || sec.addr + sec.size < endVa || sec.offset + sec.size > BigInt(file.length) ||
      seg.offset + pageVa - seg.vaddr !== sec.offset + pageVa - sec.addr) return null;
  const offset = read[0].indexOf('(void*)');
  return {pageVa, endVa, start:read.index + offset, length:read[0].length - offset - 1};
}

// REG-ELF-RELRO-STRINGS (wasm-ir-v2-unk-globals.test.mjs). A section
// relocation alone is insufficient: DT_RELA must select those same bytes.
// Admit a dense table of relative pointers only, with no additional loader
// writes to the slots or their strings. All string proofs are batched in WASM.
function irV2RelroStrings(file, elf, loads, table, options) {
  if (!loads?.length || file.length > MAX_DISPLAY_ELF_BYTES || table.addr % 8n ||
      !table.size || table.size % 8n || table.size > 4096n || !elfTableIsReadOnly(file, table) ||
      getEngineMode(options) === 'js') return null;
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const u64 = p => dv.getBigUint64(p, true);
  const ph = Number(u64(32)), count = dv.getUint16(56, true);
  if (ph < 64 || count > 256 || dv.getUint16(54, true) !== 56) return null;
  const end = table.addr + table.size;
  const mapping = ({addr, size, offset}) => {
    const owners = loads.filter(s => s.vaddr < addr + size && addr < s.vaddr + s.memsz);
    const s = owners[0];
    if (owners.length !== 1 || !size || addr < s.vaddr || addr + size > s.vaddr + s.filesz ||
        s.offset + addr - s.vaddr !== offset || offset + size > BigInt(file.length)) return null;
    return s;
  };
  const owner = mapping(table);
  if (!owner || owner.flags !== (table.flags & 1n ? 6 : 4) ||
      elf.secs.some(s => s !== table && (s.flags & 2n) && s.size && s.addr < end && table.addr < s.addr + s.size)) return null;
  let dynamic, relro = false;
  for (let i = 0; i < count; i++) {
    const p = ph + i * 56, kind = dv.getUint32(p, true);
    const offset = u64(p + 8), addr = u64(p + 16), size = u64(p + 32), mem = u64(p + 40);
    if (kind === 1) {
      const align = u64(p + 48);
      if (size > mem || offset + size > BigInt(file.length) || addr + mem >= (1n << 64n) ||
          (align > 1n && ((align & (align - 1n)) || addr % align !== offset % align))) return null;
    } else if (kind === 2) {
      if (dynamic || size % 16n || size > 65536n || size > mem || !mapping({addr, size, offset})) return null;
      dynamic = {offset, size};
    } else if (kind === 0x6474e552) {
      // GNU_RELRO protects complete pages only. Do not count a partial tail.
      if (relro || addr > table.addr || size > mem || offset + size > BigInt(file.length) ||
          addr + mem >= (1n << 64n) || offset + table.addr - addr !== table.offset ||
          end > addr + size || end > ((addr + mem) & ~4095n)) return null;
      relro = true;
    } else if (kind === 7 && addr < end && table.addr < addr + mem) return null;
  }
  if (!dynamic || ((table.flags & 1n) && !relro)) return null;
  const tags = new Map();
  let terminated = false;
  for (let p = Number(dynamic.offset); p < Number(dynamic.offset + dynamic.size); p += 16) {
    const tag = Number(u64(p));
    if (!tag) { terminated = true; break; }
    if ((tag >= 17 && tag <= 19) || (tag >= 35 && tag <= 37) ||
        (tag >= 0x6000000f && tag <= 0x60000012) || tag === 0x6fffe000 ||
        (tag >= 0x70000011 && tag <= 0x70000013)) return null; // Unmodeled AArch64 AUTH_RELR.
    if (![2,7,8,9,20,23,0x6ffffff9].includes(tag)) continue;
    if (tags.has(tag)) return null;
    tags.set(tag, u64(p + 8));
  }
  if (!terminated || tags.get(9) !== 24n || !tags.get(8) ||
      (tags.get(0x6ffffff9) ?? 0n) > tags.get(8) / 24n) return null;
  const rela = elf.secs.filter(s => s.type === 4);
  if (new Set(rela.map(s => s.addr)).size !== rela.length) return null;
  // A local table may have a single enclosing object, never competing
  // partial aliases with different bounds (REG-ELF-RELRO-STRINGS).
  let objects = 0, remaining = 65536;
  for (const sec of elf.secs) {
    if (sec.type !== 2 && sec.type !== 11) continue;
    if (sec.entsize !== 24 || sec.size % 24n || sec.offset + sec.size > BigInt(file.length) ||
        (remaining -= Number(sec.size / 24n)) < 0) return null;
    for (let p = Number(sec.offset); p < Number(sec.offset + sec.size); p += 24) {
      if ((file[p + 4] & 15) !== 1 || !dv.getUint16(p + 6, true)) continue;
      const va = u64(p + 8), size = u64(p + 16);
      if (va < end && va + (size || 1n) > table.addr &&
          (va !== table.addr || size !== table.size || ++objects > 1)) return null;
    }
  }
  const plt = tags.has(2) || tags.has(20) || tags.has(23);
  if (rela.length !== (plt ? 2 : 1) || (plt && tags.get(20) !== 7n) ||
      elf.secs.some(s => [9,19,0x60000001,0x60000002,0x70000004].includes(s.type))) return null;
  const slots = new Map();
  for (const sec of rela) {
    const main = sec.addr === tags.get(7);
    if ((!main && sec.addr !== tags.get(23)) || sec.size !== tags.get(main ? 8 : 2) ||
        !(sec.flags & 2n) || sec.entsize !== 24 || sec.size % 24n || !mapping(sec)) return null;
    for (let p = Number(sec.offset); p < Number(sec.offset + sec.size); p += 24) {
      const va = u64(p), info = u64(p + 8), kind = Number(info & 0xffffffffn);
      if (kind === 1024) return null; // COPY has symbol-dependent width
      if (va >= end || va + (kind === 1031 || kind === 1043 ? 16n : 8n) <= table.addr) continue;
      if (!main || info !== 1027n || va % 8n || slots.has(va)) return null;
      slots.set(va, u64(p + 16));
    }
  }
  if (BigInt(slots.size) * 8n !== table.size) return null;
  const targets = [...new Set(slots.values())];
  const strings = wasmElfDisplayStrings(file, targets);
  if (!strings || strings.size !== targets.length) return null;
  // REG-ELF-RELRO-EXTENT (wasm-ir-v2-unk-globals.test.mjs). The native
  // display query rejects overlapping objects and loader writes, but also
  // accepts suffixes and printable prefixes of arbitrary data. "gamma\0delta"
  // and the 64-bit value 0x464544 both need more than the first C string.
  // Only a complete SHF_STRINGS byte entry proves the private array extent.
  const stringSections = elf.secs.filter(s => s.type === 1 && (s.flags & 0x22n) === 0x22n && s.entsize === 1);
  for (const [va,value] of strings) {
    const sec = stringSections.find(s => s.addr <= va && va < s.addr + s.size);
    if (!sec || va + BigInt(value.length) >= sec.addr + sec.size) return null;
    const offset = Number(sec.offset + va - sec.addr);
    if ((va !== sec.addr && file[offset - 1] !== 0) || file[offset + value.length] !== 0) return null;
  }
  const entries = [];
  for (let va = table.addr; va < end; va += 8n) entries.push(slots.get(va));
  return {strings, entries};
}

// Only complete, constant-offset reads are representable by this initializer.
// Keep the printer's pointer/integer type at each use, without loading through
// an incompatible pointer alias. Repeated targets share one array.
/**
 * @param {Map<number, string>} externs
 * @param {{pageVa: bigint, allUses: number}} use
 * @param {{addr: bigint, size: bigint, name: string}} table
 */
function materializeIrV2Relro(input, externs, text, ident, use, table, file, elf, loads, options) {
  // Re-check metadata on this byte view, including in-place loader edits.
  const fresh = parseElf64SectionsAndSyms(file, true);
  const current = fresh.secs[elf.secs.indexOf(table)];
  if (!current || current.name !== table.name || current.addr !== table.addr || current.size !== table.size) return null;
  const plan = irV2RelroStrings(file, fresh, loads, current, options);
  if (!plan || /\b__hex_reloc_/.test(text)) return null;
  const masked = maskCCodeForUnkScan(text);
  const reads = /( = |\breturn )\*\((void\*|(?:const )?char\*|uint64_t|uintptr_t)\*\)(?:\(\(uint8_t\*\)(unk_[0-9a-fA-F]+) \+ (0x[0-9a-fA-F]{1,16}|[1-9]\d{0,18}|0)\)|(unk_[0-9a-fA-F]+))(?=;)/g;
  const name = '__hex_reloc_table_' + table.addr.toString(16);
  let used = 0;
  const rewritten = masked.includes(IR_V2_Q_COPY) ? text.replace(IR_V2_Q_READ, (whole, op, page, off, at) => {
    const delta = use.pageVa + BigInt(off) - table.addr;
    if (!masked.startsWith(whole, at) || page !== ident || delta < 0n || delta % 8n || delta + 16n > table.size) return whole;
    used++;
    return op + '__hex_a64_load_q(&' + name + '[' + (delta / 8n) + '])';
  }) : text.replace(reads, (whole, op, type, page, off, direct, at) => {
    const delta = use.pageVa + BigInt(off ?? 0) - table.addr;
    if (!masked.startsWith(whole, at) || (page ?? direct) !== ident || delta < 0n || delta % 8n || delta >= table.size) return whole;
    used++;
    return op + '(' + type + ')' + name + '[' + (delta / 8n) + ']';
  });
  if (!used || used !== use.allUses || /\bunk_[0-9a-fA-F]+\b/.test(maskCCodeForUnkScan(rewritten))) return null;
  const str = va => '__hex_reloc_str_' + va.toString(16);
  const declarations = [];
  // #10308 PR10308-RELRO-OWNER: pick() and again() in separate TUs
  // must return the same pointer. Each verified cold initializer has one
  // image-address symbol; an actual linked owner overrides its weak copy.
  // Guards also permit the same single-image definitions in a combined TU.
  const define = (id, va, decl, value) => {
    const key = id.toUpperCase() + '_DEFINED';
    declarations.push('#ifndef ' + key, '#define ' + key, '#pragma weak ' + id,
      decl + ' __asm__("unk_' + va.toString(16) + '") = ' + value + ';', '#endif');
  };
  const addresses = [...plan.strings.keys()].sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
  let limit = 0n;
  for (const va of addresses) {
    const value = plan.strings.get(va);
    if (va < limit || /[^\x09\x0a\x0d\x20-\x7e]/.test(value)) return null;
    limit = va + BigInt(value.length + 1);
    define(str(va), va, 'const char ' + str(va) + '[]', escapeCStringLiteral(textEncoder.encode(value)));
  }
  define(name, table.addr, 'const char *const ' + name + '[' + plan.entries.length + ']', '{ ' + plan.entries.map(str).join(', ') + ' }');
  const lines = input.split('\n');
  const body = rewritten.split('\n');
  let removed = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!externs.has(i)) lines[i] = body[i];
    else if (externs.get(i) === ident) {
      lines[i] = removed ? null : declarations.join('\n');
      ++removed;
    }
  }
  if (!removed) return null;
  return {text:lines.filter(line => line !== null).join('\n'), addedLines:declarations.length - removed,
    unresolvedRelocations:false, unresolvedUnkCount:0};
}

// REG-ELF-RODATA-ANCHOR (wasm-ir-v2-unk-globals.test.mjs). A page
// can have an unmapped prefix before a string. For a single exact
// string address, use the native immutable extent including its NUL.
function irV2ReadOnlyAnchor(text, ident, use, file, options) {
  if (use.allUses !== 1 || use.pageVa % 4096n || use.scaled || use.hasDynamicAccess ||
      getEngineMode(options) === 'js') return null;
  const masked = maskCCodeForUnkScan(text);
  let pageVa, endVa, start, length;
  const q = irV2ConstantQAnchor(text, ident, use, file, masked);
  if (q) {
    ({pageVa, endVa, start, length} = q);
  } else {
    const match = /(?: = |\breturn )\(void\*\)\(\(uint64_t\)(unk_[0-9a-fA-F]+) \+ ([1-9]\d{0,3})\);/.exec(masked);
    if (match?.[1] !== ident || !text.startsWith(match[0], match.index) || Number(match[2]) >= 4096) return null;
    pageVa = use.pageVa + BigInt(match[2]);
    const value = wasmElfDisplayStrings(file, [pageVa])?.get(pageVa);
    if (!value || /[^\x09\x0a\x0d\x20-\x7e]/.test(value)) return null;
    endVa = pageVa + BigInt(value.length + 1);
    // REG-ELF-ANCHOR-PREFIX (wasm-ir-v2-unk-globals.test.mjs). For
    // "0123456789abcdef" + 10, p[-2] must still read '8'. Without object
    // metadata require the string to occupy the entire section.
    if (!parseElf64SectionsAndSyms(file, true).secs.some(s =>
      s.name === '.rodata' && s.addr === pageVa && s.addr + s.size === endVa)) return null;
    start = match.index + match[0].indexOf('(uint64_t)');
    length = match[0].length - match[0].indexOf('(uint64_t)') - 2;
  }
  const name = 'unk_' + pageVa.toString(16).toUpperCase();
  if (masked.toLowerCase().includes(name.toLowerCase())) return null;
  const prefix = masked.slice(0, start);
  return {ident:name, original:ident, pageVa, startVa:pageVa, endVa, requiredEnd:endVa, isWritable:false,
    line:prefix.split('\n').length - 1, column:start - prefix.lastIndexOf('\n') - 1,
    length};
}

// REG-ELF-UNMAPPED-NULL (wasm-ir-v2-unk-globals.test.mjs). A bare
// pointer return can denote zero. In a PIE like he-032 the same spelling
// is also an ADRP base for mapped data. Never replace those mixed uses.
function irV2NullReturn(lines, file, elf, loads, maskedLines, externs) {
  if (!loads?.length || !elf?.secs.length || loads.some(s => !s.vaddr)) return null;
  const fresh = parseElf64SectionsAndSyms(file, true);
  if (!fresh.secs.length || fresh.secs.some(s => (s.flags & 2n) && !s.addr && s.size)) return null;
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  if (dv.getUint16(16, true) !== 2 || dv.getUint16(18, true) !== 183 ||
      dv.getUint16(54, true) !== 56 || dv.getUint16(58, true) !== 64 ||
      loads.some(s => s.filesz > s.memsz || s.offset + s.filesz > BigInt(file.length) ||
        s.vaddr + s.memsz > (1n << 64n))) return null;
  // R2-2 / R2-3 (tests/wasm-ir-v2-unk-globals.test.mjs): use the same
  // complete unk_0 declaration, including any spliced // continuation.
  const decl = maskedLines.findIndex((_, i) => externs.get(i) === 'unk_0');
  if (decl < 0) return null;
  let after = decl + 1;
  while (externs.get(after) === 'unk_0') ++after;
  const code = maskedLines.slice(after).join('\n');
  if (!/^(?:void|char|u?int(?:8|16|32|64)_t)\* \w+\([^(){};]*\)\s*\{\s*return unk_0;\s*\}\s*$/.test(code) ||
      maskedLines.join('\n').match(/\bunk_0\b/g)?.length !== 2) return null;
  const pos = code.lastIndexOf('unk_0');
  const body = lines.slice(after).join('\n');
  const text = [...lines.slice(0, decl), body.slice(0, pos) + '((void*)0)' + body.slice(pos + 5)].join('\n');
  return {text, addedLines:decl - after, unresolvedUnkCount:0, unresolvedRelocations:false};
}

// REG-ELF-OFFSET-BSS (wasm-ir-v2-unk-globals.test.mjs). In he-118
// the writable page starts with relocated data. Only the byte output at
// page+24 is a local BSS object. Bind its actual VA and keep the same
// external-owner opt-out as REG-ELF-BSS-COMMON. The native verifier checks
// object identity, extent, aliases, relocations, TLS and segment ownership.
function irV2ByteOutput(text, member, options) {
  const {ident, pageVa} = member;
  if (!pageVa || pageVa % 4096n || !text.includes('*((uint8_t*)' + ident + ' + ')) return null;
  const masked = maskCCodeForUnkScan(text);
  const lines = masked.split('\n');
  const matches = [];
  let delta, forwarded, stores = 0, returns = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes(ident)) continue;
    const store = /^ +\*\(\(uint8_t\*\)(unk_[0-9a-fA-F]+) \+ (0x[0-9a-fA-F]{1,3}|[1-9]\d{0,3})\) = [^;]+;$/.exec(line);
    const ret = /^ +(return |(v\d+) = )\(void\*\)\(\(uint64_t\)(unk_[0-9a-fA-F]+) \+ ([1-9]\d{0,3})\);$/.exec(line);
    if ((store?.[1] ?? ret?.[3]) !== ident || line.indexOf(ident) !== line.lastIndexOf(ident)) return null;
    const offset = BigInt(store?.[2] ?? ret[4]);
    if (!offset || offset >= 4096n || (delta !== undefined && offset !== delta)) return null;
    delta = offset;
    if (store) stores++;
    else if (ret[2]) {
      if (forwarded && forwarded !== ret[2]) return null;
      forwarded = ret[2];
    } else returns++;
    const start = line.indexOf(store ? '*(' : '(void*)');
    matches.push({i, start, end:store ? line.indexOf(' = ') : line.length - 1, store:!!store});
  }
  if (!stores || (!returns && !forwarded)) return null;
  if (forwarded) {
    // The only permitted copy is a pointer temporary returned unchanged.
    const temp = new RegExp('\\b' + forwarded + '\\b');
    const uses = lines.filter(line => temp.test(line)).map(line => line.trim());
    if (uses[0] !== 'void* ' + forwarded + ';' || uses.at(-1) !== 'return ' + forwarded + ';' ||
        uses.length !== matches.length - stores - returns + 2) return null;
  }
  const address = pageVa + delta;
  const name = 'unk_' + address.toString(16).toUpperCase();
  if (masked.toLowerCase().includes(name.toLowerCase())) return null;
  const size = wasmElfLocalBssSizes(options.fileBytes, [address], options)?.get(address);
  return size ? {address, size, name, matches} : null;
}

function materializeIrV2UnkGlobalsCore(inputText, options, returnExtents, guardElf) {
  const { fileBytes, sections, readBytes, signal } = options;
  if (typeof inputText !== 'string' || !/\bunk_[0-9a-fA-F]+\b/.test(inputText)) {
    return { text: inputText, addedLines: 0, unresolvedUnkCount: 0, unresolvedRelocations: false };
  }
  if (!fileBytes && !Array.isArray(sections) && typeof readBytes !== 'function') {
    return { text: inputText, addedLines: 0, unresolvedUnkCount: 0, unresolvedRelocations: false };
  }
  // Scan the text with the printer's extern declarations blanked: an extern
  // line is neither a use of the global nor a definition of it. Every result
  // that does not materialize anything returns `inputText` unchanged, so the
  // extern declarations stay in place.
  const inputLines = inputText.split('\n');
  // NEW-3: reuse the same declaration identities for removal and RELRO
  // replacement. A formatted extern must never survive its definition.
  const blockLines = new Set();
  const maskedLines = maskCCodeForUnkScan(inputText, blockLines).split('\n');
  const externs = irV2UnkExterns(inputLines, maskedLines, blockLines);
  const text = inputLines.map((line, i) => externs.has(i) ? '' : line).join('\n');

  const elfInfo = guardElf ?? parseElf64SectionsAndRelocs(fileBytes, {options});
  const relroSections = options.linkedImageStorage && elfInfo?.secs.filter(s => /^\.data\.rel\.ro(?:\.|$)/.test(s.name));
  const unkMap = irV2UnkExtents(text, options, !!relroSections?.length);
  if (!unkMap) return null;
  if (unkMap.size === 0) {
    return { text: inputText, addedLines: 0, unresolvedUnkCount: 0, unresolvedRelocations: false };
  }

  if (elfInfo?.invalidRelocations) {
    return {text:inputText, addedLines:0, unresolvedRelocations:true, unresolvedUnkCount:unkMap.size};
  }
  const loadSegs = fileBytes ? parseElf64LoadSegments(fileBytes) : null;

  if (options.linkedImageStorage && unkMap.size === 1 && unkMap.has('unk_0')) {
    const result = irV2NullReturn(inputLines, fileBytes, elfInfo, loadSegs, maskedLines, externs);
    if (result) return result;
  }

  const readByteAtVa = (va) => {
    if (loadSegs && fileBytes) {
      for (let i = 0; i < loadSegs.length; i += 1) {
        const seg = loadSegs[i];
        if (va >= seg.vaddr && va < seg.vaddr + seg.memsz) {
          const delta = va - seg.vaddr;
          if (delta < seg.filesz) {
            const foff = Number(seg.offset + delta);
            if (foff >= 0 && foff < fileBytes.length) {
              return { mapped: true, unreadable: false, byte: fileBytes[foff], writable: (seg.flags & 2) !== 0 };
            }
            return { mapped: false, unreadable: true, byte: 0, writable: false };
          }
          return { mapped: true, unreadable: false, byte: 0, writable: (seg.flags & 2) !== 0 };
        }
      }
    }
    if (elfInfo && fileBytes) {
      for (let i = 0; i < elfInfo.secs.length; i += 1) {
        const sec = elfInfo.secs[i];
        if (sec.size > 0n && va >= sec.addr && va < sec.addr + sec.size) {
          const wr = (sec.flags & 1n) !== 0n || sec.type === 8;
          if (sec.type === 8) return { mapped: true, unreadable: false, byte: 0, writable: wr };
          const foff = Number(sec.offset + (va - sec.addr));
          if (foff >= 0 && foff < fileBytes.length) {
            return { mapped: true, unreadable: false, byte: fileBytes[foff], writable: wr };
          }
          return { mapped: false, unreadable: true, byte: 0, writable: false };
        }
      }
    }
    return { mapped: false, unreadable: false, byte: 0, writable: false };
  };

  const rangeIsWritable = (pageVa, len) => {
    const endVa = pageVa + BigInt(len);
    if (loadSegs) {
      for (let i = 0; i < loadSegs.length; i += 1) {
        const seg = loadSegs[i];
        if ((seg.flags & 2) !== 0 && seg.vaddr < endVa && seg.vaddr + seg.memsz > pageVa) {
          return true;
        }
      }
    }
    if (elfInfo) {
      for (let i = 0; i < elfInfo.secs.length; i += 1) {
        const sec = elfInfo.secs[i];
        if (sec.size > 0n && ((sec.flags & 1n) !== 0n || sec.type === 8)) {
          if (sec.addr < endVa && sec.addr + sec.size > pageVa) return true;
        }
      }
    }
    if (Array.isArray(sections)) {
      for (let i = 0; i < sections.length; i += 1) {
        const sec = sections[i];
        if (!sec) continue;
        const sAddrRaw = sec.address ?? sec.vmAddr ?? sec.addr;
        const sSizeRaw = sec.size;
        if (sAddrRaw == null || sSizeRaw == null) continue;
        const sStart = BigInt(sAddrRaw);
        const sSize = BigInt(sSizeRaw);
        if (sSize <= 0n) continue;
        if (sStart < endVa && sStart + sSize > pageVa) {
          const sname = String(sec.name ?? sec.sectname ?? '');
          if (sec.writable === true || sec.isWritable === true || sec.perms?.write === true ||
              sec.nobits || sec.type === 'SHT_NOBITS' ||
              (typeof sec.permissions === 'string' && sec.permissions.includes('w')) ||
              sname === '.data' || sname === '.bss' || sname === '__data' || sname === '__bss') {
            return true;
          }
        }
      }
    }
    return false;
  };

  const writableSpanEnd = (pageVa, requiredLen) => {
    // A nearby writable mapping is not by itself evidence that it belongs
    // to the same object. Extend only ranges connected to the actual access.
    const ranges = [];
    if (loadSegs) {
      for (const seg of loadSegs) {
        if ((seg.flags & 2) !== 0 && seg.memsz > 0n) {
          ranges.push([seg.vaddr, seg.vaddr + seg.memsz]);
        }
      }
    }
    if (elfInfo) {
      for (const sec of elfInfo.secs) {
        if (sec.size > 0n && ((sec.flags & 1n) !== 0n || sec.type === 8)) {
          ranges.push([sec.addr, sec.addr + sec.size]);
        }
      }
    }
    ranges.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    let end = pageVa + BigInt(requiredLen);
    let extended = false;
    for (const [start, stop] of ranges) {
      if (stop <= pageVa) continue;
      if (start > end) break;
      if (stop > end) {
        end = stop;
        extended = true;
        if (end - pageVa > 65536n) return 65537;
      }
    }
    return extended ? Number(end - pageVa) : 0;
  };

  const fullBackingSpanFrom = (pageVa) => {
    let maxSpan = 0;
    if (loadSegs) {
      for (let i = 0; i < loadSegs.length; i += 1) {
        const seg = loadSegs[i];
        if (pageVa >= seg.vaddr && pageVa < seg.vaddr + seg.memsz) {
          const span = seg.vaddr + seg.memsz - pageVa;
          const n = span > 0x7FFFFFFFn ? 0x7FFFFFFF : Number(span);
          if (n > maxSpan) maxSpan = n;
        }
      }
    }
    if (elfInfo) {
      for (let i = 0; i < elfInfo.secs.length; i += 1) {
        const sec = elfInfo.secs[i];
        if (sec.size > 0n && pageVa >= sec.addr && pageVa < sec.addr + sec.size) {
          const span = sec.addr + sec.size - pageVa;
          const n = span > 0x7FFFFFFFn ? 0x7FFFFFFF : Number(span);
          if (n > maxSpan) maxSpan = n;
        }
      }
    }
    if (Array.isArray(sections)) {
      for (let i = 0; i < sections.length; i += 1) {
        const sec = sections[i];
        if (!sec) continue;
        const sAddrRaw = sec.address ?? sec.vmAddr ?? sec.addr;
        const sSizeRaw = sec.size;
        if (sAddrRaw == null || sSizeRaw == null) continue;
        const sStart = BigInt(sAddrRaw);
        const sSize = BigInt(sSizeRaw);
        if (sSize > 0n && pageVa >= sStart && pageVa < sStart + sSize) {
          const span = sStart + sSize - pageVa;
          const n = span > 0x7FFFFFFFn ? 0x7FFFFFFF : Number(span);
          if (n > maxSpan) maxSpan = n;
        }
      }
    }
    return maxSpan;
  };

  const sectionRangeAt = (va) => {
    for (const sec of elfInfo?.secs ?? []) {
      if ((sec.flags & 2n) !== 0n && sec.size > 0n && va >= sec.addr && va < sec.addr + sec.size) return [sec.addr, sec.addr + sec.size];
    }
    for (const sec of Array.isArray(sections) ? sections : []) {
      const start = sec?.address ?? sec?.vmAddr ?? sec?.addr;
      if (start == null || sec.size == null) continue;
      if (va >= BigInt(start) && va < BigInt(start) + BigInt(sec.size)) return [BigInt(start), BigInt(start) + BigInt(sec.size)];
    }
    return null;
  };

  const isExecutableCodeVa = (va) => {
    if (elfInfo) {
      for (let i = 0; i < elfInfo.secs.length; i += 1) {
        const sec = elfInfo.secs[i];
        if (sec.size > 0n && va >= sec.addr && va < sec.addr + sec.size && (sec.flags & 4n) !== 0n) {
          return true;
        }
      }
    }
    if (Array.isArray(sections)) {
      for (let i = 0; i < sections.length; i += 1) {
        const sec = sections[i];
        if (!sec) continue;
        const sAddrRaw = sec.address ?? sec.vmAddr ?? sec.addr;
        const sSizeRaw = sec.size;
        if (sAddrRaw == null || sSizeRaw == null) continue;
        const sStart = BigInt(sAddrRaw);
        const sSize = BigInt(sSizeRaw);
        if (sSize <= 0n || va < sStart || va >= sStart + sSize) continue;
        const sname = String(sec.name ?? sec.sectname ?? '');
        if (sec.executable === true || sec.perms?.exec === true
            || (typeof sec.permissions === 'string' && sec.permissions.includes('x'))
            || sname === '.text' || sname === '.plt' || sname === '__text') {
          return true;
        }
      }
    }
    return false;
  };

  const readRangeBytes = (startVa, len) => {
    const buf = new Uint8Array(len);
    let anyMapped = false;
    let hasUnmapped = false;
    if (loadSegs || elfInfo) {
      for (let k = 0; k < len; k += 1) {
        const r = readByteAtVa(startVa + BigInt(k));
        if (r.mapped && !r.unreadable) {
          buf[k] = r.byte;
          anyMapped = true;
        } else {
          hasUnmapped = true;
        }
      }
    } else if (typeof readBytes === 'function' && Array.isArray(sections)) {
      const covered = new Uint8Array(len);
      const endVa = startVa + BigInt(len);
      for (let i = 0; i < sections.length; i += 1) {
        const sec = sections[i];
        if (!sec) continue;
        const sAddrRaw = sec.address ?? sec.vmAddr ?? sec.addr;
        const sSizeRaw = sec.size;
        if (sAddrRaw == null || sSizeRaw == null) continue;
        const sStart = BigInt(sAddrRaw);
        const sSize = BigInt(sSizeRaw);
        if (sSize <= 0n) continue;
        const sEnd = sStart + sSize;
        if (sEnd <= startVa || sStart >= endVa) continue;
        const lo = sStart > startVa ? sStart : startVa;
        const hi = sEnd < endVa ? sEnd : endVa;
        const readLen = Number(hi - lo);
        if (readLen <= 0) continue;
        const slice = readBytes(lo, readLen);
        signal?.throwIfAborted();
        if (slice && slice.length >= readLen) {
          const dstOff = Number(lo - startVa);
          for (let j = 0; j < readLen; j += 1) {
            buf[dstOff + j] = slice[j];
            covered[dstOff + j] = 1;
          }
          anyMapped = true;
        } else {
          hasUnmapped = true;
        }
      }
      for (let k = 0; k < len; k += 1) {
        if (covered[k] === 0) {
          hasUnmapped = true;
          break;
        }
      }
    } else {
      hasUnmapped = true;
    }
    return { buf, anyMapped, hasUnmapped };
  };

  const readCStringAtVa = (va) => {
    const sec = elfInfo?.secs.find((entry) =>
      entry.type === 1 && (entry.flags & 2n) !== 0n && (entry.flags & 5n) === 0n &&
      va >= entry.addr && va < entry.addr + entry.size);
    if (!sec) return null;
    const isShfStrings = (sec.flags & 0x20n) !== 0n && sec.entsize === 1;
    const out = [];
    for (let k = 0; k < 4096 && va + BigInt(k) < sec.addr + sec.size; k += 1) {
      const r = readByteAtVa(va + BigInt(k));
      if (!r.mapped || r.unreadable || r.writable) return null;
      if (r.byte === 0) return (isShfStrings || out.length > 0) ? out : null;
      if (!isShfStrings && r.byte !== 0x09 && r.byte !== 0x0a && r.byte !== 0x0d && (r.byte < 0x20 || r.byte > 0x7e)) {
        return null;
      }
      out.push(r.byte);
    }
    return null;
  };

  const bareCandidates = new Set();
  if (options.linkedImageStorage === true && elfInfo && !guardElf) {
    for (const use of unkMap.values()) {
      if (!use.defined && use.reads.escapes && use.allUses === 1 && use.accessUses === 0 && !use.hasDynamicAccess &&
          !use.scaled && !use.rawOffsets.length) bareCandidates.add(use.pageVa);
    }
  }
  // #10321 (REG-IR-LIVE-RO-OBJECT): compare_bytes(unk_1808, 500) in a
  // stripped image must still check and copy the full backing span. Require
  // object proofs only for named candidates, even when ET_DYN precludes one.
  // REG-ELF-RELOC-REFRESH: scalar loads never need the large name index.
  const bareObjectUses = new Set();
  if (bareCandidates.size) {
    const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
    for (const table of elfInfo.secs) {
      if ((table.type !== 2 && table.type !== 11) || table.entsize < 24) continue;
      const end = Math.min(fileBytes.length, Number(table.offset + table.size));
      for (let p = Number(table.offset); p + 24 <= end; p += table.entsize) {
        if ((fileBytes[p + 4] & 15) !== 1 || !dv.getUint16(p + 6, true)) continue;
        const va = dv.getBigUint64(p + 8, true);
        if (bareCandidates.has(va)) bareObjectUses.add(va);
      }
    }
  }
  const objectSizes = linkedReadOnlyObjectSizes(fileBytes, elfInfo, bareObjectUses);
  let unresolvedUnkCount = 0;
  const candidates = [];
  const linkedImage = options.linkedImageStorage === true && loadSegs?.length > 0 &&
    [2, 3].includes(new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength).getUint16(16, true));
  const relroTable = use => {
    if (!relroSections?.length) return undefined;
    // REG-RELRO-READ-RANGE: offsets can omit a use or just describe
    // the first addend. Only a complete read interval excludes a table.
    if (!use.hi) return relroSections.find(s => use.pageVa < s.addr + s.size);
    const first = use.lo, end = use.hi;
    const addr = use.pageVa + BigInt(first);
    const section = first > 0 && elfInfo?.secs.find(s => (s.flags & 3n) === 3n &&
      s.addr <= addr && addr < s.addr + s.size);
    const lo = section && section.addr > use.pageVa ? section.addr : use.pageVa;
    const hi = use.pageVa + BigInt(end);
    return relroSections.find(s => s.addr < hi && lo < s.addr + s.size);
  };
  for (const [ident, use] of unkMap) {
    if (use.defined) continue;
    const { pageVa, referencedOffs, allUses, accessUses } = use;
    // Resolve a byte output before extending a writable span. Otherwise
    // unrelated relocated words at the start of the page become dependencies.
    if (options.linkedImageStorage && unkMap.size <= 2 && !use.scaled) {
      const output = irV2ByteOutput(text, {ident, pageVa}, options);
      if (output) {
        const endVa = output.address + BigInt(output.size);
        candidates.push({ident, pageVa:output.address, startVa:output.address, endVa, requiredEnd:endVa, isWritable:true, output});
        continue;
      }
    }
    const maskedEnd = unkMap.size === 1 ? maskedRodataReadEnd(text, ident, pageVa, fileBytes, elfInfo, loadSegs) : 0;
    // A constant prefix alone cannot bound the following scaled index.
    // Fail closed for both printer forms when the proof above did not apply.
    if (!maskedEnd && use.scaled) {
      unresolvedUnkCount++;
      continue;
    }
    if (objectSizes.get(pageVa) === 0) {
      unresolvedUnkCount += 1;
      continue;
    }
    const objectSize = Math.max(objectSizes.get(pageVa) ?? 0, returnExtents?.get(pageVa) ?? 0);
    // The masked-table and object-size proofs above already bound their reads,
    // and live storage (REG-IR-LIVE-ELF-GLOBAL) is bound by address, not copied.
    const live = linkedImage && rangeIsWritable(pageVa, 1);
    const reads = maskedEnd || objectSize || live ? { escapes: false, end: 0 } : use.reads;
    // REG-IR-LIVE-RO-OBJECT refuses to size an escaped object outside a static
    // ET_EXEC. A 64-byte copy of it is not a proof either, so leave it out.
    if (reads.escapes && bareObjectUses.has(pageVa)) {
      unresolvedUnkCount += 1;
      continue;
    }
    const hasDynamicAccess = use.hasDynamicAccess || reads.escapes;
    let maxExactNeeded = Math.max(use.exact, maskedEnd, objectSize, reads.end);
    let maxConstNeeded = Math.max(use.padded, maskedEnd, objectSize, reads.end);
    for (const off of use.rawOffsets) {
      let strTail = 1;
      let foundNul = false;
      for (let k = 0; k < 4096; k += 1) {
        const probe = readByteAtVa(pageVa + BigInt(off + k));
        if (!probe.mapped || probe.unreadable) break;
        if (probe.byte === 0) {
          strTail = k + 1;
          foundNul = true;
          break;
        }
        strTail = k + 1;
      }
      const exactNeed = off + strTail;
      const need = foundNul ? exactNeed : Math.max(exactNeed, off + 64);
      if (exactNeed > maxExactNeeded) maxExactNeeded = exactNeed;
      if (need > maxConstNeeded) maxConstNeeded = need;
    }
    // PR #10300: unk_2000 + ((i & 15) - 16) can read the preceding
    // section. With no constant base or proven lower bound, an array that
    // starts at the next section is not a valid backing for negative indices.
    if (!live && use.hasDynamicAccess && !use.forwardIndex && !referencedOffs.size && pageVa > 0n &&
        sectionRangeAt(pageVa)?.[0] === pageVa && sectionRangeAt(pageVa - 1n)) {
      unresolvedUnkCount += 1;
      continue;
    }
    if (referencedOffs.size === 0) referencedOffs.add(0);

    // A bare use of the page value (not indexed, not offset) escapes the address
    // itself. A materialized copy only stands in for it when the page base lies
    // in a non-code section; an adrp page base in headers or code is not data.
    const mappedSecs = elfInfo ? elfInfo.secs.filter((sec) => sec.size > 0n && sec.addr > 0n) : [];
    if (allUses > accessUses && (isExecutableCodeVa(pageVa) || (mappedSecs.length > 0 && !mappedSecs.some((sec) => pageVa >= sec.addr && pageVa < sec.addr + sec.size)))) {
      unresolvedUnkCount += 1;
      continue;
    }

    // #49: fail closed if any constant referenced offset exceeds 64 KiB rather than truncating.
    if (maxExactNeeded > 65536 || maxConstNeeded > 65536) {
      unresolvedUnkCount += 1;
      continue;
    }

    // Fail closed if dynamic indexing/arithmetic could access beyond 64 KiB (or unmapped span).
    const backingSpan = fullBackingSpanFrom(pageVa);
    // PR #10300 (ir-v2-unk-table-extent): an indexed access at the
    // beginning of a 100 KB writable PT_LOAD binds the live address.
    // Limit snapshots to 64 KiB, but retain the full TLS exclusion range
    // even when only the fixed prefix needs a mapping check.
    // REG-RELRO-LIVE-BOUNDARY (wasm-ir-v2-unk-globals): a writable
    // PT_LOAD can contain a read-only table. At 65537 bytes a prefix
    // binding would skip verification of the remaining relocation slots.
    const largeLive = live && backingSpan > 65536 && !relroTable(use) && loadSegs.some(seg =>
      (seg.flags & 2) !== 0 && pageVa >= seg.vaddr && pageVa + 65536n < seg.vaddr + seg.memsz);
    let dynSpan = 0, startVa = pageVa;
    if (hasDynamicAccess && !largeLive) {
      dynSpan = backingSpan;
      if (dynSpan === 0 || dynSpan > 65536) {
        unresolvedUnkCount += 1;
        continue;
      }
      // ADRP rounds down to a page. The object is in the section that holds the
      // address, which can start below the page or lie behind the page's own
      // section. An unmapped gap between them fails the byte read below.
      let endVa = pageVa + BigInt(dynSpan);
      for (const off of live ? [] : referencedOffs) {
        const range = sectionRangeAt(pageVa + BigInt(off));
        if (range && range[0] < startVa) startVa = range[0];
        if (range && range[1] > endVa) endVa = range[1];
      }
      if (endVa - startVa <= 65536n) dynSpan = Number(endVa - pageVa);
      else {
        unresolvedUnkCount += 1;
        continue;
      }
    }

    // #10321: section bytes alone cannot back the last byte of a stripped
    // 500-byte .rodata when its only PT_LOAD ends after 499 bytes.
    if (linkedImage && reads.escapes && bareCandidates.has(pageVa) &&
        !loadSegs.some(seg => (seg.flags & 7) === 4 && startVa >= seg.vaddr &&
          pageVa + BigInt(dynSpan) <= seg.vaddr + seg.filesz && seg.filesz <= seg.memsz &&
          seg.offset + seg.filesz <= BigInt(fileBytes.length))) {
      unresolvedUnkCount++;
      continue;
    }

    // #35: never materialize unk_<hex> when referenced addresses fall in executable code.
    let hitsExec = false;
    for (const refOff of referencedOffs) {
      if (isExecutableCodeVa(pageVa + BigInt(refOff))) {
        hitsExec = true;
        break;
      }
    }
    if (hitsExec) {
      unresolvedUnkCount += 1;
      continue;
    }

    const wrSpan = largeLive ? 0 : writableSpanEnd(pageVa, Math.max(maxExactNeeded, dynSpan));
    if (wrSpan > 65536) {
      unresolvedUnkCount += 1;
      continue;
    }
    const exactRequired = Math.max(maxExactNeeded, wrSpan, dynSpan);
    const maxNeeded = Math.max(maxConstNeeded, wrSpan, dynSpan);
    const boundedNeeded = Math.min(65536, Math.max(16, maxNeeded));
    let cappedLen = Math.min(65536, (boundedNeeded + 15) & ~15);
    // Clamp speculative +64 / 16-byte alignment padding to the mapped backing span
    // (never clamping genuine out-of-bounds references, which still fail closed below).
    if (backingSpan > 0 && exactRequired <= backingSpan && cappedLen > backingSpan) {
      cappedLen = Math.max(exactRequired, backingSpan);
    }
    let { anyMapped, hasUnmapped } = readRangeBytes(pageVa, cappedLen);
    if (hasUnmapped && reads.escapes && exactRequired < cappedLen) {
      cappedLen = exactRequired; // the rounding reached past the last mapped byte
      ({ anyMapped, hasUnmapped } = readRangeBytes(pageVa, cappedLen));
    }
    if (!anyMapped || hasUnmapped) {
      unresolvedUnkCount += 1;
      continue;
    }

    candidates.push({
      ident,
      pageVa,
      startVa,
      endVa: pageVa + BigInt(cappedLen),
      cappedLen,
      requiredEnd: pageVa + BigInt(Math.max(1, maxExactNeeded, largeLive ? backingSpan : dynSpan)),
      isWritable: rangeIsWritable(pageVa, cappedLen),
    });
  }

  // REG-ELF-ANCHOR-PREFIX: preserve an already resolvable page intact.
  if (unresolvedUnkCount === 1 && options.linkedImageStorage && elfInfo && unkMap.size === 1) {
    const [[ident,use]] = unkMap;
    const anchor = irV2ReadOnlyAnchor(text, ident, use, fileBytes, options);
    if (anchor) {
      candidates.push(anchor);
      const line = inputLines[anchor.line];
      inputLines[anchor.line] = line.slice(0, anchor.column) + anchor.ident + line.slice(anchor.column + anchor.length);
      unresolvedUnkCount = 0;
    }
  }

  // Give overlapping addresses a single backing array, even across permission boundaries.
  candidates.sort((a, b) => (a.startVa < b.startVa ? -1 : a.startVa > b.startVa ? 1 : 0));
  const groups = [];
  for (const c of candidates) {
    const last = groups.at(-1);
    if (last && c.startVa < last.endVa) {
      const nextEnd = c.endVa > last.endVa ? c.endVa : last.endVa;
      if (nextEnd - last.startVa > 65536n) {
        unresolvedUnkCount += 1;
        continue;
      }
      last.endVa = nextEnd;
      last.isWritable ||= c.isWritable;
      last.members.push(c);
    } else {
      groups.push({ startVa: c.startVa, endVa: c.endVa, members: [c], isWritable: c.isWritable });
    }
  }
  // REG-IR-LIVE-ELF-GLOBAL: when exporting a linked image, a file initializer
  // is not current process memory (Embench N-body's caller updates the array).
  // An address-keyed external binding also works for local or stripped symbols.
  // Standalone materializer callers can still explicitly model a cold snapshot.
  if (candidates.some(c => c.output) && (!linkedImage || candidates.filter(c => c.output).length !== 1 || groups.some(g =>
    g.isWritable && (g.members.length !== 1 || !g.members[0].output)))) {
    return {text:inputText, addedLines:0, unresolvedUnkCount:1, unresolvedRelocations:false};
  }
  const existingLiveNames = linkedImage ? new Set(text.match(/\b__hex_live_[0-9a-f]+\b/g)) : null;
  const tlsRanges = [];
  if (linkedImage) {
    // The ELF TLS template is not the current thread's instance. The validated
    // program headers remain available even when the section table is stripped.
    const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
    const ph = Number(dv.getBigUint64(32, true)), stride = dv.getUint16(54, true);
    for (let i = 0, count = dv.getUint16(56, true); i < count; ++i) {
      const p = ph + i * stride;
      if (dv.getUint32(p, true) !== 7) continue; // PT_TLS
      const lo = dv.getBigUint64(p + 16, true), hi = lo + dv.getBigUint64(p + 40, true);
      if (hi > lo) tlsRanges.push([lo, hi]);
    }
    for (const sec of elfInfo?.secs ?? []) {
      if ((sec.flags & 0x400n) && sec.size > 0n) tlsRanges.push([sec.addr, sec.addr + sec.size]);
    }
    // Prefix-max endpoints let each lookup stay logarithmic on many sections.
    tlsRanges.sort((a,b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    for (let i = 1; i < tlsRanges.length; ++i) {
      if (tlsRanges[i - 1][1] > tlsRanges[i][1]) tlsRanges[i][1] = tlsRanges[i - 1][1];
    }
  }
  const overlapsTls = (m) => {
    let lo = 0, hi = tlsRanges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tlsRanges[mid][0] < m.requiredEnd) lo = mid + 1; else hi = mid;
    }
    return lo > 0 && tlsRanges[lo - 1][1] > m.pageVa;
  };
  for (let i = 0; i < groups.length; i += 1) {
    const g = groups[i];
    const pfx = g.isWritable ? '__hex_unk_seg_' : '__hex_unk_ro_';
    g.prefix = Number(g.startVa & 15n);
    g.offset = g.members.length > 1 || g.prefix > 0 || g.startVa !== g.members[0].pageVa;
    g.backingIdent = g.offset
      ? `${pfx}${g.startVa.toString(16)}` : g.members[0].ident;
    g.liveStorage = linkedImage && g.isWritable;
    // REG-ELF-TLS-READONLY. A read-only SHF_TLS section is a template too.
    if (g.members.some(overlapsTls)) return null; // Roll back in materializeIrV2UnkGlobals.
    if (g.liveStorage) {
      g.prefix = 0; // bind the true start address, without a synthetic alignment prefix
      g.backingIdent = `__hex_live_${g.startVa.toString(16)}`;
      if (existingLiveNames.has(g.backingIdent)) {
        return { text:inputText, addedLines:0, unresolvedRelocations:false, unresolvedUnkCount:1 };
      }
    }
    g.alive = true;
    g.relocPatches = [];
  }

  const directScalar = unkMap.size === 1
    ? text.match(/\{\s*return\s+\*\s*\(\s*(u?int(8|16|32)_t)\s*\*\s*\)\s*(unk_[0-9a-fA-F]+)\s*;\s*\}\s*$/)
    : null;
  const scalarAccess = directScalar && unkMap.has(directScalar[3])
    ? { start: unkMap.get(directScalar[3]).pageVa, bytes: Number(directScalar[2]) / 8 }
    : null;

  let unresolvedRelocations = false;
  const dedupStrs = new Map();
  if (elfInfo && Array.isArray(elfInfo.relativeRelocs) && elfInfo.relativeRelocs.length > 0) {
    let changed = true;
    while (changed) {
      changed = false;
      for (let gi = 0; gi < groups.length; gi += 1) {
        const g = groups[gi];
        if (!g.alive) continue;
        const patches = [];
        let unpatchable = false;
        for (let i = 0; i < elfInfo.relativeRelocs.length; i += 1) {
          const rel = elfInfo.relativeRelocs[i];
          if (rel.offset < g.endVa && rel.offset + 8n > g.startVa) {
            if (scalarAccess && (rel.offset >= scalarAccess.start + BigInt(scalarAccess.bytes) ||
                rel.offset + 8n <= scalarAccess.start)) continue;
            if (rel.offset < g.startVa || rel.offset + 8n > g.endVa) {
              unpatchable = true;
              break;
            }
            const targetVa = BigInt.asUintN(64, rel.addend);
            let targetGroup = null;
            for (let tj = 0; tj < groups.length; tj += 1) {
              const tg = groups[tj];
              if (tg.alive && targetVa >= tg.startVa && targetVa < tg.endVa) {
                targetGroup = tg;
                break;
              }
            }
            const strBytes = readCStringAtVa(targetVa);
            if (targetGroup) {
              if (strBytes !== null) {
                const stringEnd = targetVa + BigInt(strBytes.length + 1);
                if (stringEnd > targetGroup.endVa) {
                  if (stringEnd - targetGroup.startVa > 65536n ||
                      groups.some(other => other !== targetGroup && other.alive &&
                        other.startVa < stringEnd && other.endVa > targetGroup.startVa)) {
                    unpatchable = true;
                    break;
                  }
                  targetGroup.endVa = stringEnd;
                  changed = true;
                }
              }
              patches.push({
                kind: 'unk',
                off: Number(rel.offset - g.startVa),
                targetExpr: targetGroup.backingIdent,
                delta: targetGroup.prefix + Number(targetVa - targetGroup.startVa),
              });
              continue;
            }
            // REG-ELF-RELRO-EXTENT: a rejected linked table must not
            // acquire the same truncated array via the snapshot constructor.
            if (linkedImage && !g.liveStorage && elfInfo.secs.some(s =>
              /^\.data\.rel\.ro(?:\.|$)/.test(s.name) && s.addr <= rel.offset && rel.offset < s.addr + s.size)) {
              unpatchable = true;
              break;
            }
            if (strBytes !== null) {
              const strKey = targetVa.toString(16);
              if (!dedupStrs.has(strKey)) {
                // REG-ELF-RELOC-STRING (ir-v2-elf-relocation.test.mjs).
                // A detached literal is also a snapshot. A loader write to
                // its NUL at 0x2002 changes the string seen via the pointer.
                const stringEnd = targetVa + BigInt(strBytes.length + 1);
                if (elfInfo.relocationConflicts.some(r => r.start < stringEnd && r.end > targetVa) ||
                    elfInfo.relativeRelocs.some(r => r.offset < stringEnd && r.offset + 8n > targetVa)) {
                  unpatchable = true;
                  break;
                }
                dedupStrs.set(strKey, {
                  ident: `__hex_reloc_str_${strKey}`,
                  lit: escapeCStringLiteral(strBytes),
                });
              }
              patches.push({
                kind: 'dedup_str',
                off: Number(rel.offset - g.startVa),
                strIdent: dedupStrs.get(strKey).ident,
              });
              continue;
            }
            unpatchable = true;
            break;
          }
        }
        if (unpatchable) {
          unresolvedRelocations = true;
          g.alive = false;
          g.relocPatches = [];
          changed = true;
        } else {
          g.relocPatches = patches;
        }
      }
    }
  }

  // REG-ELF-WRITE-SPAN. Check the complete loader write against both
  // the backing group and the proven scalar read, excluding its padding.
  for (const rel of elfInfo?.relocationConflicts ?? []) {
    if (unresolvedRelocations) break;
    if (scalarAccess && !(rel.start < scalarAccess.start + BigInt(scalarAccess.bytes) &&
        rel.end > scalarAccess.start)) continue;
    unresolvedRelocations = groups.some(g => g.alive && rel.start < g.endVa && rel.end > g.startVa);
  }

  if (unresolvedRelocations || unresolvedUnkCount > 0) {
    // REG-ELF-RELRO-IDENTITY (wasm-ir-v2-unk-globals.test.mjs).
    // A private copy of t[1] breaks pointer comparisons across functions.
    // Only try a proven string table after the live binding failed.
    if (options.linkedImageStorage && elfInfo && unkMap.size === 1) {
      const [[ident,use]] = unkMap;
      const table = relroTable(use);
      if (table && !use.defined) {
        const result = materializeIrV2Relro(inputText, externs, text, ident, use, table, fileBytes, elfInfo, loadSegs, options);
        if (result) return result;
      }
    }
    return { text: inputText, addedLines: 0, unresolvedRelocations, unresolvedUnkCount };
  }

  const declLines = [];
  const usedStrIdents = new Set();
  for (let gi = 0; gi < groups.length; gi += 1) {
    const g = groups[gi];
    if (!g.alive || g.liveStorage) continue;
    for (let pi = 0; pi < g.relocPatches.length; pi += 1) {
      if (g.relocPatches[pi].kind === 'dedup_str') {
        usedStrIdents.add(g.relocPatches[pi].strIdent);
      }
    }
  }
  for (const entry of dedupStrs.values()) {
    if (usedStrIdents.has(entry.ident)) {
      declLines.push(`static const char ${entry.ident}[] = ${entry.lit};`);
    }
  }

  let sharedOutput;
  const ctorLines = [];
  for (let gi = 0; gi < groups.length; gi += 1) {
    const g = groups[gi];
    if (!g.alive) continue;
    if (g.liveStorage) {
      // Do not run generated relocation constructors over the live mapping.
      // GNU asm labels preserve the VA anchor when the display resolver renames
      // an identifier (including a translation-unit-local source symbol).
      const output = g.members[0].output;
      if (output) {
        for (const {i, start, end, store} of output.matches) {
          const line = inputLines[i];
          inputLines[i] = line.slice(0, start) + (store ? '*' : '(void*)') + output.name + line.slice(end);
        }
      }
      const va = g.startVa.toString(16);
      declLines.push(`extern unsigned char ${g.backingIdent}[] __asm__("unk_${va}"); /* single-image link: bind VA 0x${va} to live storage */`);
      for (const member of g.members) {
        declLines.push(`#define ${output?.name ?? member.ident} (${g.backingIdent} + ${output ? 0 : Number(member.pageVa - g.startVa)})`);
      }
      // REG-ELF-BSS-COMMON (ir-v2-elf-relocation.test.mjs). Standalone
      // writers share a single ELF common symbol. Keep the live VA import
      // and the closure's opt-out for archive/DSO owners. A getter, an
      // overlapping binding or a missing native proof has no cold default.
      const width = unkMap.get(g.members[0].ident)?.outputWidth;
      if (output || (width && groups.length === 1 && g.members.length === 1 && g.startVa % BigInt(width) === 0n)) {
        const size = output?.size ?? wasmElfLocalBssSizes(fileBytes, [g.startVa], options)?.get(g.startVa);
        if (size && (output || size % width === 0)) {
          sharedOutput = {address:g.startVa, size};
          const align = -g.startVa & g.startVa;
          declLines.push('#ifndef HEX_EXTERNAL_BSS /* hex: shared output */',
            `__asm__(".comm unk_${va},${size},${align > 65536n ? 65536n : align}"); /* hex: shared zero-fill output */`,
            '#endif /* hex: shared output */');
        }
      }
      continue;
    }
    const segLen = Number(g.endVa - g.startVa);
    const { buf, anyMapped, hasUnmapped } = readRangeBytes(g.startVa, segLen);
    if (!anyMapped || hasUnmapped) {
      return { text: inputText, addedLines: 0, unresolvedRelocations: false, unresolvedUnkCount: unresolvedUnkCount + 1 };
    }

    const isWritable = g.isWritable || g.relocPatches.length > 0;
    const qual = isWritable ? 'static uint8_t' : 'static const uint8_t';
    const hexBytes = Array(g.prefix).fill('0x00');
    for (let k = 0; k < segLen; k += 1) {
      hexBytes.push('0x' + buf[k].toString(16).padStart(2, '0'));
    }
    const decl = `_Alignas(16) ${qual} ${g.backingIdent}[${hexBytes.length}]`;
    if (hexBytes.length <= 16) {
      declLines.push(`${decl} = { ${hexBytes.join(', ')} };`);
    } else {
      declLines.push(`${decl} = {`);
      for (let k = 0; k < hexBytes.length; k += 16) {
        const row = hexBytes.slice(k, k + 16).join(', ');
        declLines.push(`    ${row}${k + 16 < hexBytes.length ? ',' : ''}`);
      }
      declLines.push('};');
    }
    if (g.offset) {
      for (let mi = 0; mi < g.members.length; mi += 1) {
        const m = g.members[mi];
        const delta = g.prefix + Number(m.pageVa - g.startVa);
        declLines.push(`#define ${m.ident} (${g.backingIdent} + ${delta})`);
      }
    }
    if (g.relocPatches.length > 0) {
      ctorLines.push(`static __attribute__((constructor)) void __hex_reloc_${g.backingIdent}(void) {`);
      for (let i = 0; i < g.relocPatches.length; i += 1) {
        const rp = g.relocPatches[i];
        if (rp.kind === 'dedup_str') {
          ctorLines.push(`    const char *p${i} = &${rp.strIdent}[0];`);
        } else {
          ctorLines.push(`    uintptr_t p${i} = (uintptr_t)(${rp.targetExpr} + ${rp.delta});`);
        }
        ctorLines.push(`    __builtin_memcpy(${g.backingIdent} + ${g.prefix + rp.off}, &p${i}, sizeof(p${i}));`);
      }
      ctorLines.push('}');
    }
  }

  const allLines = [...declLines, ...ctorLines];
  if (allLines.length === 0) return { text: inputText, addedLines: 0, unresolvedUnkCount: 0, unresolvedRelocations: false };
  // A materialized global is now defined (array or #define) above; drop its
  // extern declaration. Externs of globals that were not materialized stay.
  const materializedIdents = new Set();
  for (let gi = 0; gi < groups.length; gi += 1) {
    if (!groups[gi].alive) continue;
    for (const member of groups[gi].members) materializedIdents.add(member.original ?? member.ident);
  }
  const keepLine = (_, i) => !materializedIdents.has(externs.get(i));
  const textLines = inputLines.filter(keepLine);
  const removedLines = inputLines.length - textLines.length;
  const insertAt = irV2DeclarationStart(inputLines, maskedLines, blockLines, keepLine);
  const outLines = [
    ...textLines.slice(0, insertAt),
    ...allLines,
    ...textLines.slice(insertAt),
  ];
  return {
    text: outLines.join('\n'),
    // Net line shift above the signature line (may be zero or negative).
    ...(sharedOutput ? {sharedOutput} : {}),
    addedLines: allLines.length - removedLines,
    unresolvedUnkCount: 0,
    unresolvedRelocations: false,
  };
}

// A callee-saved register (x19..x30, d8..d15) is never an argument. IR v2
// prints one as an `in_x<N>` / `in_v<N>` parameter when it could not prove
// that the entry value is only spilled and reloaded (for example when a
// pointer into the frame reaches a call). Such a signature does not match the
// original function: callers pass fewer arguments, so the result is not a
// faithful replacement and the JS engine decides instead.
const IR_V2_CALLEE_SAVED_INPUT_RE = /\bin_(?:x(?:19|2\d|30)|v(?:8|9|1[0-5]))\b/;
export function irV2SignatureLeaksCalleeSavedInputs(text) {
  if (typeof text !== 'string') return false;
  const sig = /^[^\n]*\([^\n]*\)[ \t]*\n\{/m.exec(text);
  return Boolean(sig) && IR_V2_CALLEE_SAVED_INPUT_RE.test(sig[0]);
}

/*
 * REG-IR-V2-UNK-SYMBOL-NAME (found by using the app on a clang -O2 ARM64 ELF:
 * `int garr[16]; int get_arr(int i){ return garr[i & 15] * 3; }`).  The IR v2
 * printer spells every data address it has no name for as `unk_<hex>`, and
 * nothing ever put the symbol table's name back: `garr` (symbol at 0x220368)
 * was shown as `unk_220368` backed by `__hex_unk_seg_220368`, while the JS
 * path showed `garr`.  An `unk_<hex>` whose address is exactly a symbol's start
 * is that symbol, so the token is renamed (definition, macro and uses alike;
 * line structure unchanged).  `unk_<hex>` denotes the address, which is what a
 * C array name denotes, so only tokens used as an address (indexed, offset or
 * passed on) are renamed: a token whose every use is a plain `*(T *)unk_X`
 * load or store denotes a scalar, and naming its address `gA` would contradict
 * the value meaning `gA` has everywhere else (`extern uint32 gA;`).  Names that
 * are not C identifiers, are keywords, collide with an identifier already in
 * the text, or name two addresses keep the `unk_` spelling too.
 * Regression: tests/reg-ir-v2-unk-symbol-name.test.mjs.
 */
// REG-IR-V2-UNK-SYMBOL-NAME / A-R2-3: share the canonical C/POSIX/glibc
// reserved name set from standard-c-headers.js so IR v2 never renames `unk_`
// to colliding macros or libc/POSIX symbols (INT_MAX, CHAR_BIT, open, time, link, index, ...).
const IR_V2_UNK_NAME_KEYWORDS = RESERVED_C_POSIX_GLOBAL_NAMES;

// Strips C string/char literals and comments, replacing non-code spans with spaces
// so indices and line boundaries remain 1-to-1 with the original source.
function maskCCodeForUnkScan(text, blockLines) {
  let line = 0;
  const out = new Array(text.length);
  let inBlockComment = false;
  let inLineComment = false;
  let inQuote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = i + 1 < text.length ? text[i + 1] : '';
    if (ch === '\n' && blockLines) {
      ++line;
      if (inBlockComment) blockLines.add(line);
    }
    if (inLineComment) {
      if (ch === '\n') {
        // NEW-5 (tests/wasm-ir-v2-unk-globals.test.mjs): keep the JS
        // rewrite mask aligned with WASM for // comments ending in a splice.
        inLineComment = text[i - 1] === '\\' || (text[i - 1] === '\r' && text[i - 2] === '\\');
        out[i] = '\n';
      } else out[i] = ' ';
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        inBlockComment = false;
        i++;
      } else {
        out[i] = ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (inQuote) {
      if (ch === '\\' && i + 1 < text.length) {
        out[i] = ' ';
        if (next !== '\n') out[++i] = ' ';
        continue;
      }
      if (ch === inQuote) inQuote = '';
      out[i] = ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      out[i] = ' ';
      out[i + 1] = ' ';
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out[i] = ' ';
      out[i + 1] = ' ';
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out[i] = ' ';
      continue;
    }
    out[i] = ch;
  }
  return out.join('');
}

// `display` (globalDataDisplay): the text is only read and declares every global
// as `extern unsigned char name[]`, so a name always means the address. Scalars
// and reserved `_X`/`__x` names are shown too, and `$` or `.` prints as `_`.
function lookupIrV2Symbol(symbolFor, addr, display, limit) {
  let name;
  try { name = symbolFor(addr); } catch (error) {
    if (error?.code === 'AUTO_WASM_REQUIRED' || error?.name === 'AbortError') throw error;
    name = null;
  }
  if (typeof name !== 'string') return '';
  if (name.length > limit) return null;
  // Query the shared host dictionary only for resolved spellings.
  if (display) name = name.replace(/[$.]/g, '_');
  return IR_V2_UNK_NAME_KEYWORDS.has(name) ? '' : name;
}

const UNK_DOMAIN = 'ida_unk_globals';
const UNK_BYTES = 8388608;
const unkDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// REG-IR-V2-UNK-BATCH: symbolFor can decompile another function or grow
// memory. No host lookup may borrow scratch or see a view of the packet.
// #10195 (wasm-first-migration.test.mjs): the initial display still
// resides in the emitter. Discovery masks its own copy in WASM memory.
// A resolver may reenter or grow memory, so replay uses only the owned string.
function trailingWord(text) {
  let i = text.length;
  while (i && /[a-zA-Z0-9_]/.test(text[i - 1])) --i;
  return text.slice(i);
}

function irV2NamePacket(ex, source, { names = null, display, sourceBytes = 0, nameUnits = 0, longest = 0, resident = null, maxToken = 0, lastSlot = -1 }) {
  if (isRetiredEngine(ex) || !resetScratchSafe(ex, UNK_DOMAIN)) return null;
  let result = null;
  try {
    const count = names?.length ?? 0, prefix = 4 + 4 * count;
    // At most one token per six code units, rounded up. Discovery needs a
    // single table. Replay uses three tables of <4 slots (24 B each)
    // per unique token plus links, hex keys and the worst-case expansion.
    const tokens = Math.ceil(source.length / 6);
    const work = names ? 4 * sourceBytes + 320 * count + 3 * nameUnits + tokens * Math.max(0, longest - 5)
      : 6 * source.length + 96 * Math.min(tokens, 32768);
    const capacity = Math.min(UNK_BYTES, 256 + work);
    if (prefix + source.length > capacity) return null;
    const ptr = allocEngineScratch(ex, capacity);
    if (!ptr) return null;
    const bytes = new Uint8Array(ex.memory.buffer, ptr, capacity);
    const header = new Uint32Array(bytes.buffer, ptr, Math.max(2, count + 1));
    header[0] = count;
    let written;
    if (resident) {
      written = resident.length;
      if (written > capacity - prefix) return null;
      bytes.set(new Uint8Array(bytes.buffer, resident.ptr, written), prefix);
    } else {
      const encoded = textEncoder.encodeInto(source, bytes.subarray(prefix));
      if (encoded.read !== source.length || (names && encoded.written !== sourceBytes)) return null;
      written = encoded.written;
    }
    let end = prefix + written;
    for (let i = 0; i < count; ++i) {
      const encoded = textEncoder.encodeInto(names[i], bytes.subarray(end));
      if (encoded.read !== names[i].length) return null;
      header[i + 1] = encoded.written;
      end += encoded.written;
    }
    const mode = names ? (display ? 3 : 2) : 1;
    const seen = ex.hex_ida_cleanup(ptr, capacity, mode, written, 25);
    const offset = header[0], size = header[1];
    if (!Number.isInteger(seen) || seen < 0 || seen > 32768 || (names && seen !== count) ||
        offset < end || offset + size > capacity || (!names && size > written)) return null;
    // An edited packet copies every byte outside replaced tokens. Each
    // replaced token contributes at least one byte. Zero means no edits.
    if (names && size && size * maxToken < written) return null;
    const data = unkDecoder.decode(bytes.subarray(offset, offset + size));
    if (names) {
      // REG-IR-V2-UNK-BATCH: identifiers can change length but all
      // punctuation and whitespace must survive, including the last ';'.
      if (size) {
        // A fragment may end without punctuation. Its final word must
        // be intact or exactly the callback result for that spelling.
        const tail = trailingWord(data);
        const original = trailingWord(source);
        if (tail !== original) {
          if (!tail || tail !== names[lastSlot]) return null;
          // A shorter address (unk_20 -> unk_2) is never a name.
          // Even a rejected resolver result may match that prefix.
          if (tail.length > 4 && original.startsWith(tail)) return null;
        }
        let i = 0, j = 0;
        while (i < source.length || j < data.length) {
          if (i < source.length && j < data.length && source[i] === data[j]) {
            ++i;
            ++j;
            continue;
          }
          while (i < source.length && /[a-zA-Z0-9_]/.test(source[i])) ++i;
          while (j < data.length && /[a-zA-Z0-9_]/.test(data[j])) ++j;
          if (source[i] !== data[j]) return null;
        }
      }
      result = data;
    } else {
      const addresses = data ? data.split('\n') : [];
      // REG-IR-V2-UNK-BATCH (wasm-pseudoc-batch.test.mjs): BigInt accepts
      // "001" as 1, but a damaged 0x address must never reach symbolFor.
      if (addresses.length !== seen || addresses.some(addr => !/^0x[0-9a-fA-F]+$/.test(addr))) return null;
      // Distinct spellings can denote the same address (unk_a, unk_0A).
      if (new Set(addresses).size !== seen) return null;
      const maxToken = addresses.reduce((max, addr) => Math.max(max, addr.length + 2), 0);
      const tail = trailingWord(source);
      const lastSlot = tail.startsWith('unk_') ? addresses.indexOf('0x' + tail.slice(4)) : -1;
      result = { addresses: addresses.map(BigInt), written, maxToken, lastSlot };
    }
  } catch (error) {
    return noteWasmFailure(UNK_DOMAIN, ex, error);
  } finally {
    if (!resetScratchSafe(ex, UNK_DOMAIN)) result = null;
  }
  if (result !== null) recordWasmCall(UNK_DOMAIN);
  return result;
}

export function nameIrV2UnkGlobals(text, symbolFor, options = {}) {
  return resolveIrV2Names(text, symbolFor, options, null);
}

function resolveIrV2Names(text, symbolFor, options, resident) {
  if (typeof text !== 'string' || typeof symbolFor !== 'function' || !text.includes('unk_')) return text;
  const { display = false, autoWasm = false, signal } = options;
  signal?.throwIfAborted();
  const manualJs = !resident && getEngineMode(options) === 'js';
  const ex = manualJs ? null : resident?.ex ?? getHexEngineExportsSafe();
  // TextEncoder replaces isolated surrogates. Such text must not go
  // through a UTF-8 rewrite (REG-IR-V2-UNK-BATCH).
  const available = !isRetiredEngine(ex) && typeof ex?.hex_ida_cleanup === 'function' && text.length <= UNK_BYTES &&
    !/[\uD800-\uDFFF]/u.test(text);
  const discovery = available && irV2NamePacket(ex, text, { display, resident });
  if (!discovery) {
    if (!manualJs) recordFallback(UNK_DOMAIN + ':discovery_unavailable');
    if (autoWasm) autoWasmRequired(UNK_DOMAIN, 'hex_ida_cleanup');
    // Naming is optional for manual callers. Keep unresolved spellings
    // when op 25 cannot discover them, without calling the resolver.
    return text;
  }
  const { addresses, written, maxToken, lastSlot } = discovery;
  if (!addresses.length) return text;
  const names = [];
  const limit = UNK_BYTES - written - 4 - 4 * addresses.length;
  let units = 0, longest = 0, overflow = false;
  for (const addr of addresses) {
    const name = lookupIrV2Symbol(symbolFor, addr, display, overflow ? -1 : limit - units);
    signal?.throwIfAborted();
    // Keep callback order and cancellation observable even when no
    // rewrite can fit. Discard all subsequent results without formatting.
    if (overflow || name === null) { overflow = true; continue; }
    names.push(name);
    longest = Math.max(longest, name.length);
    units += name.length;
  }
  if (!units && names.length === addresses.length && !isRetiredEngine(ex)) return text;
  const result = names.length === addresses.length && units <= limit
    ? irV2NamePacket(ex, text, { names, display, sourceBytes: written, nameUnits: units, longest, maxToken, lastSlot }) : null;
  if (result !== null) return result || text;
  recordFallback(UNK_DOMAIN + ':rewrite_unavailable');
  if (autoWasm) autoWasmRequired(UNK_DOMAIN, 'hex_ida_cleanup');
  return text;
}

export function applyIrV2UnkSymbolNames(post, symbolFor, options = {}) {
  if (!post || typeof post.text !== 'string') return post;
  const named = nameIrV2UnkGlobals(post.text, symbolFor, options);
  if (named === post.text) return post;
  post.text = named;
  post.lines = named.split('\n');
  return post;
}

// Applies a materializeIrV2UnkGlobals() result to an IR v2 postprocess
// result. Every line the materializer adds or removes is above the signature
// line, so the linemap shifts uniformly by the net `addedLines`, which can be
// zero or negative when extern declarations are replaced.
export function applyIrV2UnkMaterialization(post, mat) {
  if (!post || !mat || typeof mat.text !== 'string' || mat.text === post.text) return post;
  post.text = mat.text;
  post.lines = mat.text.split('\n');
  post.addedLines += mat.addedLines;
  return post;
}

export function postprocessWasmGeneralC(text, { autoWasm = false, baseAddr = 0n, symbolFor, readBytes, fileBytes, sections, allowHelperInlining = true, functionPrototype = null, allowGeneralObjcWasm = false, rawName = '', preserveCustomObjcName = false, isGeneralOutput = null, emitterKind = null, emitterId = 0, emitMeta = null } = {}) {
  // WO-1 E17 (P6-2): IR v2 output (emitter_id === 1) must bypass legacy JS
  // text post-processing completely and pass through verbatim.
  if (Number(emitterId) === 1 || Number(emitMeta?.emitterId) === 1) {
    return {
      text,
      lines: typeof text === 'string' ? text.split('\n') : [],
      addedLines: 0,
      bodyAddedLines: 0,
      rawSigLine: -1,
      rawBodyStartLine: -1,
      outerSigLine: -1,
      bypassedForIrV2: true,
    };
  }
  const isObjcContext = (allowGeneralObjcWasm && (rawName.startsWith('-[') || rawName.startsWith('+[')))
    || text.includes('typedef void * SEL;');
  let preText = text;
  if (isObjcContext) {
    preText = resolveObjcIvarGlobals(preText, symbolFor);
  }
  const explicitIsGeneral = typeof isGeneralOutput === 'boolean'
    ? isGeneralOutput
    : (typeof emitterKind === 'string' && emitterKind.trim().length > 0
      ? emitterKind.trim().toLowerCase() === 'general'
      : (typeof emitMeta?.isGeneral === 'boolean'
        ? emitMeta.isGeneral
        : (typeof emitMeta?.emitterKind === 'string' && emitMeta.emitterKind.trim().length > 0
          ? emitMeta.emitterKind.trim().toLowerCase() === 'general'
          : null)));
  const inferredIsGeneral = preText.includes('/* arguments unknown */')
    || preText.includes('__hex_global_')
    || preText.includes('static uint64 global_')
    || preText.includes('extern uint64 global_')
    || preText.includes('static inline __HEX_UNUSED ')
    || (typeof symbolFor === 'function' && preText.includes('uint64 x0 = '));
  const isGeneral = explicitIsGeneral !== null ? explicitIsGeneral : inferredIsGeneral;
  if (!isGeneral) {
    let earlyOut = preText;
    if (allowGeneralObjcWasm && (rawName.startsWith('-[') || rawName.startsWith('+['))) {
      earlyOut = formatGeneralObjcOutput(earlyOut, rawName, preserveCustomObjcName);
    }
    if (functionPrototype) {
      earlyOut = applyFunctionPrototypeToC(earlyOut, functionPrototype);
    }
    if (allowGeneralObjcWasm) {
      const missingTds = [];
      const tdSpecs = [
        ['uint8', 'typedef __UINT8_TYPE__ uint8;'],
        ['int8', 'typedef __INT8_TYPE__ int8;'],
        ['uint16', 'typedef __UINT16_TYPE__ uint16;'],
        ['int16', 'typedef __INT16_TYPE__ int16;'],
        ['uint32', 'typedef __UINT32_TYPE__ uint32;'],
        ['int32', 'typedef __INT32_TYPE__ int32;'],
        ['uint64', 'typedef __UINT64_TYPE__ uint64;'],
        ['int64', 'typedef __INT64_TYPE__ int64;'],
      ];
      for (const [ty, decl] of tdSpecs) {
        if (new RegExp(`\\b${ty}\\b`).test(earlyOut) && !earlyOut.includes(decl)) {
          missingTds.push(decl);
        }
      }
      if (missingTds.length > 0) {
        const banner = earlyOut.includes('/* hex: fixed-width integer types')
          ? ''
          : '/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n';
        earlyOut = `${banner}${missingTds.join('\n')}\n${earlyOut}`;
      }
    }
    if (earlyOut === text) {
      return { text, addedLines: 0, bodyAddedLines: 0, rawSigLine: -1, outerSigLine: -1, hasUnprovenCallArgs: false };
    }
    const rawLinesArr = text.split('\n');
    const finalLinesArr = earlyOut.split('\n');
    const findSig = (arr) => findOuterFunctionSigInfo(arr)?.sigIdx ?? -1;
    const rawSigLine = findSig(rawLinesArr);
    const finalSigLine = findSig(finalLinesArr);
    const exactAdded = (rawSigLine >= 0 && finalSigLine >= 0) ? (finalSigLine - rawSigLine) : (finalLinesArr.length - rawLinesArr.length);
    const bodyAdded = (rawSigLine >= 0 && finalSigLine >= 0)
      ? ((finalLinesArr.length - finalSigLine) - (rawLinesArr.length - rawSigLine))
      : 0;
    return { text: earlyOut, lines: finalLinesArr, addedLines: exactAdded, bodyAddedLines: bodyAdded, rawSigLine, outerSigLine: finalSigLine, hasUnprovenCallArgs: false };
  }

  let out = preText;
  const headers = new Set();
  const extraRegs = new Set();
  const extraProtos = new Set();
  let needUintptr = false;
  let needInt64 = false;
  let needUint8 = false;
  let changed = false;
  let hasUnprovenCallArgs = false;
  let rewroteD0Call = false;
  const elfInfoShared = parseElf64SectionsAndSyms(fileBytes);
  const binaryCtx = { fileBytes, elfInfo: elfInfoShared, sections, readBytes };

  const stripDummyProto = (codeStr, hex) => {
    let res = codeStr;
    const protoLine = `uint64 sub_${hex} (__HEX_ANY_ARGS);\n`;
    if (res.includes(protoLine)) {
      while (res.startsWith(protoLine)) res = res.slice(protoLine.length);
      const nlProto = `\n${protoLine}`;
      while (res.includes(nlProto)) res = res.replaceAll(nlProto, '\n');
    }
    return res;
  };

  // REG-ARG-SCAN-UNAVAILABLE: if printf's argument scan fails, preserve
  // the unknown call and its declaration through the later generic passes.
  const unresolvedVarargs = new Set();
  // 1. Resolve sub_<HEX> callees against libc/runtime symbols via symbolFor (with varargs format parsing)
  if (typeof symbolFor === 'function' && out.includes('sub_')) {
    const resolvedHexes = new Map();
    const callRe = /sub_([0-9A-Fa-f]+)\(\/\* arguments unknown \*\/\)/g;
    let m;
    while ((m = callRe.exec(out)) !== null) {
      const hex = m[1];
      if (resolvedHexes.has(hex)) continue;
      let rawSym = null;
      try { rawSym = symbolFor(BigInt(`0x${hex}`)); } catch { recordFallback('hex-engine-bridge:global_symbol'); }
      const norm = normalizeLibcSymbolName(rawSym);
      if (norm) resolvedHexes.set(hex, WASM_GENERAL_LIBC_SPECS[norm]);
    }
    if (resolvedHexes.size > 0) {
      changed = true;
      const outerIsVoid = /^void\s+[A-Za-z_][A-Za-z0-9_]*\(/m.test(out);
      const voidTailRet = outerIsVoid ? 'return;' : 'return 0;';
      for (const [hex, spec] of resolvedHexes.entries()) {
        if (spec.hdr) headers.add(spec.hdr);
        if (Array.isArray(spec.extraHdrs)) {
          for (const eh of spec.extraHdrs) headers.add(eh);
        }
        if (spec.proto) extraProtos.add(spec.proto);
        if (spec.needUintptr) needUintptr = true;
        if (spec.needInt64) needInt64 = true;
        for (const r of spec.regs) extraRegs.add(r);
        if (!spec.varargs) out = stripDummyProto(out, hex);

        const bareCall = `sub_${hex}(/* arguments unknown */);`;
        const assignCall = `x0 = ${bareCall}`;
        const retCall = `return ${bareCall}`;

        if (spec.varargs) {
          const va = spec.varargs;
          const outLines = out.split('\n');
          // REG-ARG-SCAN-PROTO (scale-entry-arg-and-thunk.test.mjs):
          // the 35-byte dummy declaration can push printf over 16 KiB.
          // Keep it in the output until every use has been rewritten.
          const scanLines = [];
          // Other unresolved targets still own their declarations in
          // the output. None of those declarations executes a write.
          const dummy = /^uint64 sub_[0-9a-fA-F]+ \(__HEX_ANY_ARGS\);$/;
          for (let li = 0; li < outLines.length; li += 1) {
            if (dummy.test(outLines[li])) continue;
            const scanIdx = scanLines.push(outLines[li]) - 1;
            if (!outLines[li].includes(bareCall)) continue;
            const fmt = resolveFormatStringBeforeLine(scanLines, scanIdx, va.fmtRegIndex, binaryCtx, bareCall);
            let vaArgs = [];
            if (fmt != null) {
              const parsed = parseFormatSpecifiers(fmt, va.kind, va.fmtRegIndex);
              vaArgs = parsed.args;
              if (parsed.needUintptr) needUintptr = true;
              for (const r of parsed.regs) extraRegs.add(r);
            } else {
              const inferred = inferCallerDefinedArgRegs(scanLines, scanIdx, bareCall, false, autoWasm);
              if (!inferred) {
                hasUnprovenCallArgs = true;
                unresolvedVarargs.add(hex);
                continue;
              }
              for (let k = va.fmtRegIndex + 1; k < inferred.intCount; k += 1) {
                vaArgs.push(`x${k}`);
                extraRegs.add(`x${k}`);
              }
              for (let f = 0; f < inferred.fpCount; f += 1) {
                vaArgs.push(`d${f}`);
                extraRegs.add(`d${f}`);
              }
            }
            const fullArgs = vaArgs.length > 0 ? `${va.fixedPrefix}, ${vaArgs.join(', ')}` : va.fixedPrefix;
            const callExpr = `${va.retCast}${va.fn}(${fullArgs})`;
            if (outLines[li].includes(assignCall)) {
              outLines[li] = outLines[li].replaceAll(assignCall, `x0 = ${callExpr};`);
            } else if (outLines[li].includes(retCall)) {
              if (outerIsVoid) {
                const prevStart = Math.max(0, li - 4);
                const ctxSlice = outLines.slice(prevStart, li + 1).join('\n');
                const rewritten = replaceVoidTailReturn(ctxSlice, bareCall, callExpr, 'return;');
                const prefixJoined = outLines.slice(prevStart, li).join('\n');
                outLines[li] = prevStart < li && rewritten.startsWith(prefixJoined + '\n')
                  ? rewritten.slice(prefixJoined.length + 1)
                  : replaceVoidTailReturn(outLines[li], bareCall, callExpr, 'return;');
              } else {
                outLines[li] = outLines[li].replaceAll(retCall, `return ${callExpr};`);
              }
            } else if (new RegExp(`\\bcall_\\d+\\s*=\\s*sub_${hex}\\(\\/\\* arguments unknown \\*\\/\\);`).test(outLines[li])) {
              outLines[li] = outLines[li].replace(new RegExp(`\\b(call_\\d+)\\s*=\\s*sub_${hex}\\(\\/\\* arguments unknown \\*\\/\\);`, 'g'), (_, v) => `${v} = ${callExpr};`);
            } else {
              outLines[li] = outLines[li].replaceAll(bareCall, `x0 = ${callExpr};`);
            }
            scanLines[scanIdx] = outLines[li];
          }
          out = outLines.join('\n');
          // return (sub_10100(...)); does not match the statement form.
          if (out.includes(bareCall.slice(0, -1))) {
            hasUnprovenCallArgs = true;
            unresolvedVarargs.add(hex);
          } else {
            out = stripDummyProto(out, hex);
          }
        } else if (spec.ret === 'void') {
          out = out.replaceAll(assignCall, `${spec.call};`);
          out = out.replace(new RegExp(`\\b(call_\\d+)\\s*=\\s*sub_${hex}\\(\\/\\* arguments unknown \\*\\/\\);`, 'g'), `${spec.call}; $1 = 0;`);
          out = replaceVoidTailReturn(out, bareCall, spec.call, voidTailRet);
          out = out.replaceAll(bareCall, `${spec.call};`);
        } else if (spec.ret === 'd0') {
          // REG-CALL-REWRITE: even a one-line 'if (x8) return f();'
          // needs the engine's scoped return for void callers.
          if (out.includes(assignCall) || out.includes(retCall) || out.includes(bareCall)) {
            rewroteD0Call = true;
          }
          out = out.replaceAll(assignCall, `d0 = ${spec.call};`);
          out = out.replace(new RegExp(`\\b(call_\\d+)\\s*=\\s*sub_${hex}\\(\\/\\* arguments unknown \\*\\/\\);`, 'g'), `$1 = ${spec.call};`);
          out = outerIsVoid ? replaceVoidTailReturn(out, bareCall, spec.call, 'return;') : out.replaceAll(retCall, `return ${spec.call};`);
          out = out.replaceAll(bareCall, `d0 = ${spec.call};`);
        } else {
          out = out.replaceAll(assignCall, `x0 = ${spec.call};`);
          out = out.replace(new RegExp(`\\b(call_\\d+)\\s*=\\s*sub_${hex}\\(\\/\\* arguments unknown \\*\\/\\);`, 'g'), `$1 = ${spec.call};`);
          out = outerIsVoid ? replaceVoidTailReturn(out, bareCall, spec.call, 'return;') : out.replaceAll(retCall, `return ${spec.call};`);
          out = out.replaceAll(bareCall, `x0 = ${spec.call};`);
        }
      }
    }
  }

  // 1b. Inline-decompile internal .text helper callees (e.g. GCC func0.part.0) via WASM
  const inlinedHelpers = [];
  const helperGlobals = [];
  const globalDeclRe = /^static\s+(?:_Alignas\(\d+\)\s+)?(?:const\s+)?(?:(?:uint64|uint8_t)\s+|char\s*\*\s*)(?:__hex_)?global_([0-9A-Fa-f]+)(_buf)?\b/;
  const globalDefineRe = /^#define\s+global_([0-9A-Fa-f]+)\b/;
  const seenGlobalKind = new Map();
  const seenGlobalDefines = new Set();
  for (const gm of out.matchAll(/^static\s+(?:_Alignas\(\d+\)\s+)?(?:const\s+)?(?:(?:uint64|uint8_t)\s+|char\s*\*\s*)(?:__hex_)?global_([0-9A-Fa-f]+)(_buf)?\b/gm)) {
    const gHex = gm[1].toUpperCase();
    const isBuf = Boolean(gm[2]);
    seenGlobalKind.set(gHex, isBuf ? 'buf' : (seenGlobalKind.get(gHex) || 'scalar'));
  }
  for (const dm of out.matchAll(/^#define\s+global_([0-9A-Fa-f]+)\b/gm)) {
    seenGlobalDefines.add(dm[1].toUpperCase());
  }
  const rewriteHelperCalls = (code, callerRet, helperInfo) => {
    const unknownCall = `sub_${helperInfo.hex}(/* arguments unknown */)`;
    let res = code.replaceAll(`uint64 sub_${helperInfo.hex} (__HEX_ANY_ARGS);\n`, '');
    if (!res.includes(unknownCall)) return { code: res, matched: false };
    if (helperInfo.hRet === 'void') {
      const voidTailRet = callerRet === 'void' ? 'return;' : 'return 0;';
      res = res.replaceAll(`x0 = ${unknownCall};`, `${helperInfo.callExpr};`);
      res = res.replace(new RegExp(`\\b(call_\\d+)\\s*=\\s*sub_${helperInfo.hex}\\(\\/\\* arguments unknown \\*\\/\\);`, 'g'), (_, v) => `${helperInfo.callExpr}; ${v} = 0;`);
      res = replaceVoidTailReturn(res, unknownCall, helperInfo.callExpr, voidTailRet);
      res = res.replaceAll(`${unknownCall};`, `${helperInfo.callExpr};`);
    } else if (helperInfo.hRet === 'float' || helperInfo.hRet === 'double') {
      res = res.replaceAll(`x0 = ${unknownCall};`, `d0 = ${helperInfo.callExpr};`);
      res = res.replace(new RegExp(`\\b(call_\\d+)\\s*=\\s*sub_${helperInfo.hex}\\(\\/\\* arguments unknown \\*\\/\\);`, 'g'), (_, v) => `${v} = ${helperInfo.callExpr};`);
      res = callerRet === 'void'
        ? replaceVoidTailReturn(res, unknownCall, helperInfo.callExpr, 'return;')
        : res.replaceAll(`return ${unknownCall};`, `return ${helperInfo.callExpr};`);
      res = res.replaceAll(`${unknownCall};`, `d0 = ${helperInfo.callExpr};`);
    } else {
      res = res.replaceAll(`x0 = ${unknownCall};`, `x0 = (uint64)${helperInfo.callExpr};`);
      res = callerRet === 'void'
        ? replaceVoidTailReturn(res, unknownCall, helperInfo.callExpr, 'return;')
        : res.replaceAll(`return ${unknownCall};`, `return ${helperInfo.callExpr};`);
      res = res.replaceAll(`${unknownCall};`, `${helperInfo.callExpr};`);
    }
    return { code: res, matched: true };
  };
  const HEX_UNUSED_GUARD_RE = /#ifndef __HEX_UNUSED\n#if defined\(__GNUC__\) \|\| defined\(__clang__\)\n#define __HEX_UNUSED __attribute__\(\(unused\)\)\n#else\n#define __HEX_UNUSED\n#endif\n#endif\n?/g;
  const HEX_ANY_ARGS_GUARD_RE = /#ifndef __HEX_ANY_ARGS\n#if defined\(__STDC_VERSION__\) && __STDC_VERSION__ >= 202311L\n#define __HEX_ANY_ARGS \.\.\.\n#else\n#define __HEX_ANY_ARGS\n#endif\n#endif\n?/g;
  const HEX_INLINE_HELPER_LINE_RE = /^static inline (?:__HEX_UNUSED\s+)?(?:float|double|uint128|uint32_t|uint64_t|int32_t|int64_t|uint64|int)\s+(__hex_[A-Za-z0-9_]+)\s*\(/;
  const HEX_CLEAN_INLINE_HELPER_DEFS = Object.freeze(new Map([
    ['__hex_vadd', 'static inline __HEX_UNUSED uint128 __hex_vadd(uint128 a, uint128 b, int n, int w) { uint128 r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; r |= (((a >> s) + (b >> s)) & m) << s; } return r; }'],
    ['__hex_vsub', 'static inline __HEX_UNUSED uint128 __hex_vsub(uint128 a, uint128 b, int n, int w) { uint128 r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; r |= (((a >> s) - (b >> s)) & m) << s; } return r; }'],
    ['__hex_vmul', 'static inline __HEX_UNUSED uint128 __hex_vmul(uint128 a, uint128 b, int n, int w) { uint128 r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; r |= (((a >> s) * (b >> s)) & m) << s; } return r; }'],
    ['__hex_vmla', 'static inline __HEX_UNUSED uint128 __hex_vmla(uint128 c, uint128 a, uint128 b, int n, int w) { uint128 r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; r |= (((c >> s) + (a >> s) * (b >> s)) & m) << s; } return r; }'],
    ['__hex_vmls', 'static inline __HEX_UNUSED uint128 __hex_vmls(uint128 c, uint128 a, uint128 b, int n, int w) { uint128 r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; r |= (((c >> s) - (a >> s) * (b >> s)) & m) << s; } return r; }'],
    ['__hex_vshl', 'static inline __HEX_UNUSED uint128 __hex_vshl(uint128 a, int sh, int n, int w) { uint128 r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; r |= (((a >> s) << sh) & m) << s; } return r; }'],
    ['__hex_vshr_u', 'static inline __HEX_UNUSED uint128 __hex_vshr_u(uint128 a, int sh, int n, int w) { uint128 r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; uint128 v = sh >= w ? 0 : (((a >> s) & m) >> sh); r |= v << s; } return r; }'],
    ['__hex_vshr_s', 'static inline __HEX_UNUSED uint128 __hex_vshr_s(uint128 a, int sh, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; uint64_t u = (a >> s) & m; int64_t sv = u << (64 - w); if (w < 64) sv >>= (64 - w); uint128 v = sh >= w ? (sv < 0 ? m : 0ULL) : ((sv >> sh) & m); r |= v << s; } return r; }'],
    ['__hex_vaddv', 'static inline __HEX_UNUSED uint32_t __hex_vaddv(uint128 a, int n, int w) { uint64_t r = 0, m = (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { uint64_t u = a >> (k * w); r = (r + (u & m)) & m; } return r; }'],
    ['__hex_vaddlv', 'static inline __HEX_UNUSED uint64_t __hex_vaddlv(uint128 a, int n, int w) { uint64_t r = 0, m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { uint64_t u = a >> (k * w); r += u & m; } return r; }'],
    ['__hex_vminmaxv', 'static inline __HEX_UNUSED uint32_t __hex_vminmaxv(uint128 a, int n, int w, int uns, int is_min) { uint64_t m = (1ULL << w) - 1ULL, acc = a & m; int k; for (k = 1; k < n; ++k) { uint64_t u = (a >> (k * w)) & m; int take; if (uns) { take = is_min ? (u < acc) : (u > acc); } else { int64_t sa = acc << (64 - w), su = u << (64 - w); sa >>= (64 - w); su >>= (64 - w); take = is_min ? (su < sa) : (su > sa); } if (take) acc = u; } return acc; }'],
    ['__hex_vabsneg', 'static inline __HEX_UNUSED uint128 __hex_vabsneg(uint128 a, int n, int w, int is_neg) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; uint64_t u = (a >> s) & m; int64_t sv = u << (64 - w); if (w < 64) sv >>= (64 - w); uint128 res = (is_neg || sv < 0) ? ((0ULL - u) & m) : u; r |= res << s; } return r; }'],
    ['__hex_vcmp', 'static inline __HEX_UNUSED uint128 __hex_vcmp(uint128 a, uint128 b, int n, int w, int mode) { uint128 r = 0, m128 = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; uint64_t m = m128; int k; for (k = 0; k < n; ++k) { int s = k * w; uint64_t ua = (a >> s) & m, ub = (b >> s) & m; int64_t sa = ua << (64 - w), sb = ub << (64 - w); if (w < 64) { sa >>= (64 - w); sb >>= (64 - w); } int hit = mode == 0 ? (ua == ub) : mode == 1 ? (sa > sb) : mode == 2 ? (sa >= sb) : mode == 3 ? (ua > ub) : mode == 4 ? (ua >= ub) : mode == 5 ? ((ua & ub) != 0) : mode == 6 ? (sa < 0) : (sa <= 0); if (hit) r |= m128 << s; } return r; }'],
    ['__hex_vminmax', 'static inline __HEX_UNUSED uint128 __hex_vminmax(uint128 a, uint128 b, int n, int w, int uns, int is_min) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) { int s = k * w; uint64_t ua = (a >> s) & m, ub = (b >> s) & m; int take; if (uns) { take = is_min ? (ua < ub) : (ua > ub); } else { int64_t sa = ua << (64 - w), sb = ub << (64 - w); if (w < 64) { sa >>= (64 - w); sb >>= (64 - w); } take = is_min ? (sa < sb) : (sa > sb); } uint128 pick = take ? ua : ub; r |= pick << s; } return r; }'],
    ['__hex_vdup', 'static inline __HEX_UNUSED uint128 __hex_vdup(uint64_t el, int n, int w) { uint128 r = 0, v = el & (w == 64 ? ~0ULL : (1ULL << w) - 1ULL); int k; for (k = 0; k < n; ++k) r |= v << (k * w); return r; }'],
    ['__hex_vxtn', 'static inline __HEX_UNUSED uint128 __hex_vxtn(uint128 dst, uint128 src, int n, int w, int hi) { uint128 r = hi ? (dst & ~0ULL) : 0, m = (1ULL << w) - 1ULL; int k; for (k = 0; k < n; ++k) r |= ((src >> (k * w * 2)) & m) << ((hi ? 64 : 0) + k * w); return r; }'],
  ]));
  const dedupeHexPreambleBlocks = (codeStr, { preserveFpBitcasts = false } = {}) => {
    let seenUnused = false;
    let seenAnyArgs = false;
    let res = codeStr.replace(HEX_UNUSED_GUARD_RE, (m) => {
      if (seenUnused) return '';
      seenUnused = true;
      return m;
    });
    res = res.replace(HEX_ANY_ARGS_GUARD_RE, (m) => {
      if (seenAnyArgs) return '';
      seenAnyArgs = true;
      return m;
    });
    // Split multiple single-line static inline __hex_* helpers emitted on the same line
    res = res.replace(/\}\s+(?=static inline (?:__HEX_UNUSED\s+)?(?:float|double|uint128|uint32_t|uint64_t|int32_t|int64_t|uint64|int)\s+__hex_)/g, '}\n');
    const lines = res.split('\n');
    const nonHelperLines = [];
    const helperLineNames = new Array(lines.length).fill(null);
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(HEX_INLINE_HELPER_LINE_RE);
      if (m) {
        helperLineNames[i] = m[1];
      } else {
        nonHelperLines.push(lines[i]);
      }
    }
    const bodyRefSource = nonHelperLines.join('\n').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    const seenInlineFns = new Set();
    const keptLines = [];
    for (let i = 0; i < lines.length; i += 1) {
      const fnName = helperLineNames[i];
      if (!fnName) {
        keptLines.push(lines[i]);
        continue;
      }
      if (seenInlineFns.has(fnName)) continue;
      const isFpBitcast = fnName === '__hex_u32_to_f32'
        || fnName === '__hex_u64_to_f64'
        || fnName === '__hex_f32_to_u32'
        || fnName === '__hex_f64_to_u64';
      if (!(preserveFpBitcasts && isFpBitcast) && !new RegExp(`\\b${fnName}\\b`).test(bodyRefSource)) continue;
      seenInlineFns.add(fnName);
      const cleanDef = HEX_CLEAN_INLINE_HELPER_DEFS.get(fnName);
      keptLines.push(cleanDef || lines[i].replace(/\bfor\s*\(\s*int\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/g, 'int $1; for ($1 ='));
    }
    return keptLines.join('\n');
  };
  let seenHexUnusedGuard = out.includes('#ifndef __HEX_UNUSED');
  let seenHexAnyArgsGuard = out.includes('#ifndef __HEX_ANY_ARGS');
  const seenHexInlineHelpers = new Set();
  for (const line of out.split('\n')) {
    const hm = line.match(HEX_INLINE_HELPER_LINE_RE);
    if (hm) seenHexInlineHelpers.add(hm[1]);
  }
  const inlinedHelperByHex = new Map();
  let inlinedCount = 0;
  let inlinedHelperLinesTotal = 0;
  const helperCache = getCalleeHelperCache(fileBytes, symbolFor);
  const tryInlineTextHelper = (hex, hAddr, { addCallerRegs = true, skipGlobalFuncSyms = false } = {}) => {
    const key = (autoWasm ? 'auto:' : '') + hex.toUpperCase();
    if (inlinedHelperByHex.has(key)) return inlinedHelperByHex.get(key);
    if (
      !allowHelperInlining
      || !(fileBytes instanceof Uint8Array)
      || inlinedCount >= 32
      || inlinedHelperLinesTotal >= MAX_INLINE_HELPER_LINES_PER_CALLER
    ) {
      return null;
    }
    if (hAddr === baseAddr) return null;
    const elfInfo = elfInfoShared || parseElf64SectionsAndSyms(fileBytes);
    if (!elfInfo) return null;
    if (skipGlobalFuncSyms && elfInfo.globalFuncSyms?.has(hAddr)) return null;
    const textSec = elfInfo.secs.find((s) => s.name === '.text');
    if (!textSec || hAddr < textSec.addr || hAddr >= textSec.addr + textSec.size) return null;
    const off0 = Number(textSec.offset + (hAddr - textSec.addr));
    if (!Number.isSafeInteger(off0) || off0 < 0 || off0 + 8 > fileBytes.length) return null;
    const symSize = elfInfo.syms.get(hAddr) || 0;
    if (symSize > MAX_INLINE_HELPER_WORDS * 4) return null;
    let byteLen = symSize;
    if (byteLen < 4) {
      const maxBytes = Math.min((MAX_INLINE_HELPER_WORDS + 1) * 4, Number(textSec.addr + textSec.size - hAddr), fileBytes.length - off0);
      const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
      for (let off = 0; off + 4 <= maxBytes; off += 4) {
        const w = dv.getUint32(off0 + off, true);
        byteLen = off + 4;
        if (w === 0xd65f03c0) break;
      }
    }
    const wordCnt = Math.floor(byteLen / 4);
    if (wordCnt < 2 || wordCnt > MAX_INLINE_HELPER_WORDS) return null;
    if (off0 + wordCnt * 4 > fileBytes.length) return null;

    let cached = helperCache && helperCache.has(key) ? helperCache.get(key) : undefined;
    if (cached === undefined) {
      const hWords = new Uint32Array(wordCnt);
      const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
      for (let i = 0; i < wordCnt; i++) hWords[i] = dv.getUint32(off0 + i * 4, true);
      const hRes = wasmDecompileArm64Function({
        autoWasm,
        words: hWords,
        baseAddr: hAddr,
        funcName: `sub_${hex}`,
        symbolFor,
        readBytes,
        fileBytes,
        sections,
        allowHelperInlining: false,
      });
      if (!hRes || !hRes.pseudocode) {
        setBoundedCacheEntry(helperCache, key, null, MAX_CACHED_HELPERS_PER_BINARY);
        return null;
      }
      const sigM = hRes.pseudocode.match(/^(void|int|int32_t|uint32_t|int64_t|uint64_t|uint64|float|double)\s+(sub_[0-9A-Fa-f]+)\(([^)]*)\)/m);
      if (!sigM) {
        setBoundedCacheEntry(helperCache, key, null, MAX_CACHED_HELPERS_PER_BINARY);
        return null;
      }
      const hRet = sigM[1];
      const hParamsStr = sigM[3].trim();
      const hParams = hParamsStr === 'void' || !hParamsStr ? [] : hParamsStr.split(',').map((s) => s.trim());
      const callArgs = [];
      const callRegs = [];
      let gi = 0, fi = 0;
      let needsUintptr = false;
      for (const hp of hParams) {
        if (hp.startsWith('float ') || hp.startsWith('double ')) {
          callArgs.push(hp.startsWith('float ') ? `(float)d${fi}` : `d${fi}`);
          callRegs.push(`d${fi}`);
          fi++;
        } else if (hp.startsWith('const char *')) {
          callArgs.push(`(const char *)(uintptr_t)x${gi}`);
          needsUintptr = true;
          callRegs.push(`x${gi}`);
          gi++;
        } else {
          callArgs.push(`x${gi}`);
          callRegs.push(`x${gi}`);
          gi++;
        }
      }
      cached = {
        pseudocode: hRes.pseudocode,
        hRet,
        hParamsStr,
        callArgs,
        callRegs,
        gi,
        needsUintptr,
      };
      setBoundedCacheEntry(helperCache, key, cached, MAX_CACHED_HELPERS_PER_BINARY);
    }
    if (!cached) return null;

    const { pseudocode: cachedPseudo, hRet, hParamsStr, callArgs, callRegs, gi, needsUintptr } = cached;
    // Strip duplicate includes/typedefs/pragmas/preamble blocks from helper body and deduplicate globals by hex address (preferring buffer over scalar)
    let nextSeenHexUnusedGuard = seenHexUnusedGuard;
    let nextSeenHexAnyArgsGuard = seenHexAnyArgsGuard;
    let cleanedHelper = cachedPseudo.replaceAll(
      '#if defined(__GNUC__) && !defined(__clang__)\n#pragma GCC optimize("no-strict-aliasing")\n#endif\n',
      ''
    );
    cleanedHelper = cleanedHelper.replace(HEX_UNUSED_GUARD_RE, (m) => {
      if (nextSeenHexUnusedGuard) return '';
      nextSeenHexUnusedGuard = true;
      return m;
    });
    cleanedHelper = cleanedHelper.replace(HEX_ANY_ARGS_GUARD_RE, (m) => {
      if (nextSeenHexAnyArgsGuard) return '';
      nextSeenHexAnyArgsGuard = true;
      return m;
    });
    const pendingHeaders = [];
    const pendingInlineHelpers = [];
    const pendingGlobalKinds = [];
    const pendingGlobalRemoves = [];
    const pendingHelperGlobals = [];
    const pendingGlobalDefines = [];
    const localSeenInline = new Set(seenHexInlineHelpers);
    const localSeenGlobalKind = new Map(seenGlobalKind);
    const localSeenGlobalDefines = new Set(seenGlobalDefines);

    const hLines = cleanedHelper.split('\n').filter((line) => {
      if (line.startsWith('#include ')) {
        pendingHeaders.push(line.slice(9).trim());
        return false;
      }
      if (line.startsWith('#define _GNU_SOURCE') || line.startsWith('#pragma GCC optimize')) return false;
      if (line.startsWith('typedef ') || line.startsWith('/* hex: fixed-width')) return false;
      if (line.startsWith('/* hex: standalone external ')) return false;
      const inlineM = line.match(HEX_INLINE_HELPER_LINE_RE);
      if (inlineM) {
        if (localSeenInline.has(inlineM[1])) return false;
        localSeenInline.add(inlineM[1]);
        pendingInlineHelpers.push(inlineM[1]);
        return true;
      }
      const gm = line.match(globalDeclRe);
      if (gm) {
        const gHex = gm[1].toUpperCase();
        const isBuf = Boolean(gm[2]);
        const prevKind = localSeenGlobalKind.get(gHex);
        if (prevKind === 'buf') return false;
        if (prevKind === 'scalar') {
          if (!isBuf) return false;
          pendingGlobalRemoves.push(gHex);
        }
        localSeenGlobalKind.set(gHex, isBuf ? 'buf' : 'scalar');
        pendingGlobalKinds.push([gHex, isBuf ? 'buf' : 'scalar']);
        pendingHelperGlobals.push({ gHex, line });
        return false;
      }
      const dm = line.match(globalDefineRe);
      if (dm) {
        const gHex = dm[1].toUpperCase();
        if (localSeenGlobalDefines.has(gHex)) return false;
        localSeenGlobalDefines.add(gHex);
        pendingGlobalDefines.push(gHex);
        pendingHelperGlobals.push({ gHex, line });
        return false;
      }
      return true;
    });

    if (inlinedHelperLinesTotal + hLines.length > MAX_INLINE_HELPER_LINES_PER_CALLER) {
      return null;
    }

    // Commit state mutations only after helper fits within the per-caller line budget
    inlinedCount += 1;
    inlinedHelperLinesTotal += hLines.length;
    seenHexUnusedGuard = nextSeenHexUnusedGuard;
    seenHexAnyArgsGuard = nextSeenHexAnyArgsGuard;
    for (const h of pendingHeaders) headers.add(h);
    for (const ih of pendingInlineHelpers) seenHexInlineHelpers.add(ih);
    for (const gHex of pendingGlobalRemoves) {
      out = out.replace(new RegExp(`^static\\s+uint64\\s+global_${gHex}\\s*=[^;]*;\\n`, 'gim'), '');
      for (let k = helperGlobals.length - 1; k >= 0; k -= 1) {
        if (helperGlobals[k].gHex === gHex) helperGlobals.splice(k, 1);
      }
    }
    for (const [gHex, kind] of pendingGlobalKinds) seenGlobalKind.set(gHex, kind);
    for (const gHex of pendingGlobalDefines) seenGlobalDefines.add(gHex);
    for (const hg of pendingHelperGlobals) helperGlobals.push(hg);

    if (addCallerRegs) {
      for (const r of callRegs) extraRegs.add(r);
      if (needsUintptr) needUintptr = true;
      if (hRet === 'float' || hRet === 'double') extraRegs.add('d0');
    }
    const callExpr = `sub_${hex}(${callArgs.join(', ')})`;
    const helperInfo = {
      hex,
      hRet,
      hParamsStr,
      callExpr,
      callRegs: callRegs.slice(),
      gi,
      def: hLines.join('\n').replace(`${hRet} sub_${hex}(`, `static ${hRet} sub_${hex}(`),
    };
    inlinedHelpers.push(helperInfo);
    inlinedHelperByHex.set(key, helperInfo);
    return helperInfo;
  };
  if (allowHelperInlining && fileBytes instanceof Uint8Array && out.includes('sub_') && out.includes('/* arguments unknown */')) {
    const unresolvedHexes = new Set();
    const unresRe = /sub_([0-9A-Fa-f]+)\(\/\* arguments unknown \*\/\)/g;
    let um;
    while ((um = unresRe.exec(out)) !== null) unresolvedHexes.add(um[1]);
    for (const hex of unresolvedHexes) {
      if (unresolvedVarargs.has(hex)) continue;
      const hAddr = BigInt(`0x${hex}`);
      const helperInfo = tryInlineTextHelper(hex, hAddr, { addCallerRegs: true, skipGlobalFuncSyms: true });
      if (!helperInfo) continue;
      changed = true;
      const outerIsVoid = /^void\s+[A-Za-z_][A-Za-z0-9_]*\(/m.test(out);
      const rwOuterHelper = rewriteHelperCalls(out, outerIsVoid ? 'void' : 'nonvoid', helperInfo);
      out = rwOuterHelper.code;
      if (rwOuterHelper.matched && (helperInfo.hRet === 'double' || helperInfo.hRet === 'float')) {
        rewroteD0Call = true;
      }
      // If helper expects more integer parameters than the outer function declared AND the outer
      // function actually forwards an unassigned x{k} register into sub_${hex} (tail-call forwarding),
      // widen the outer signature only up to the highest genuinely forwarded parameter.
      if (helperInfo.gi > 0) {
        const outerSigM = out.match(/^(void|int|uint64|float|double) ([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)\n\{/m);
        if (outerSigM) {
          const outerParams = outerSigM[3].trim() === 'void' || !outerSigM[3].trim()
            ? []
            : outerSigM[3].split(',').map((s) => s.trim());
          const curIntCnt = outerParams.filter((x) => x.startsWith('uint64 a')).length;
          if (helperInfo.gi > curIntCnt) {
            const bodyStartIdx = out.indexOf(outerSigM[0]) + outerSigM[0].length;
            const bodyLines = out.slice(bodyStartIdx).split('\n');
            const callNeedle = `sub_${hex}(`;
            const callLineIndices = [];
            for (let li = 0; li < bodyLines.length; li += 1) {
              if (bodyLines[li].includes(callNeedle)) callLineIndices.push(li);
            }
            let neededIntCnt = curIntCnt;
            if (callLineIndices.length > 0) {
              for (let k = curIntCnt; k < helperInfo.gi; k += 1) {
                const assignRe = new RegExp(`^\\s*x${k}\\s*=`);
                const forwardedAtAnyCall = callLineIndices.some((callLi) => {
                  for (let j = callLi - 1; j >= 0; j -= 1) {
                    if (assignRe.test(bodyLines[j])) return false;
                  }
                  return true;
                });
                if (forwardedAtAnyCall) neededIntCnt = k + 1;
              }
            }
            if (neededIntCnt > curIntCnt) {
              const fpParams = outerParams.filter((x) => !x.startsWith('uint64 a'));
              const newIntParams = [];
              for (let k = 1; k <= neededIntCnt; k++) newIntParams.push(`uint64 a${k}`);
              const allP = [...newIntParams, ...fpParams].join(', ');
              out = out.replace(outerSigM[0], `${outerSigM[1]} ${outerSigM[2]}(${allP})\n{`);
              for (let k = curIntCnt; k < neededIntCnt; k++) {
                out = out.replace(new RegExp(`^    uint64 x${k} = 0;$`, 'm'), `    uint64 x${k} = a${k + 1};`);
                if (!out.includes(`uint64 x${k} `)) {
                  const bi = out.indexOf(')\n{\n');
                  if (bi >= 0) out = out.slice(0, bi + 4) + `    uint64 x${k} = a${k + 1};\n` + out.slice(bi + 4);
                }
              }
            }
          }
        }
      }
    }
  }

  // 1c. Resolve ALL remaining named & unnamed sub_<HEX>(/* arguments unknown */) calls
  if (out.includes('sub_') && out.includes('/* arguments unknown */')) {
    const remainingHexes = [];
    const seenRem = new Set();
    const remRe = /sub_([0-9A-Fa-f]+)\(\/\* arguments unknown \*\/\)/g;
    let rm;
    while ((rm = remRe.exec(out)) !== null) {
      if (!seenRem.has(rm[1])) {
        seenRem.add(rm[1]);
        remainingHexes.push(rm[1]);
      }
    }
    if (remainingHexes.length > 0) {
      // Collect identifiers already used in this function (locals, params, outer name)
      const usedNames = new Set();
      for (let r = 0; r < 31; r += 1) usedNames.add(`x${r}`);
      for (let r = 0; r < 32; r += 1) usedNames.add(`d${r}`);
      for (let r = 1; r <= 8; r += 1) usedNames.add(`a${r}`);
      const outerSigM = out.match(/^(void|int|uint64|float|double)\s+([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)\n\{/m);
      const outerName = outerSigM ? outerSigM[2] : null;
      const isCurrentFuncVoid = /^void\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/m.test(out);
      if (outerName) usedNames.add(outerName);
      for (const lm of out.matchAll(/^\s*(?:uint64|int64_t|uint32_t|int|double|float|uint128|char)\s+\*?([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
        usedNames.add(lm[1]);
      }

      const outLines = out.split('\n');
      let selectorLines;
      let includedSelectorLocals = false;
      for (const hex of remainingHexes) {
        if (unresolvedVarargs.has(hex)) continue;
        const callAddr = BigInt(`0x${hex}`);
        const isSelfCall = baseAddr > 0n && callAddr === baseAddr && Boolean(outerName);
        let rawSym = null;
        if (!isSelfCall && typeof symbolFor === 'function') {
          try { rawSym = symbolFor(callAddr); } catch { recordFallback('hex-engine-bridge:call_symbol'); }
        }
        if (!isSelfCall && !rawSym && elfInfoShared?.globalFuncSyms?.has(callAddr)) {
          rawSym = elfInfoShared.globalFuncSyms.get(callAddr);
        }
        if (!isSelfCall && !rawSym && elfInfoShared?.localFuncSyms?.has(callAddr)) {
          rawSym = elfInfoShared.localFuncSyms.get(callAddr);
        }
        const cName = isSelfCall
          ? outerName
          : (rawSym ? sanitizeCallSymbolName(rawSym, hex, usedNames) : null);

        // Priority 2: Self call, knownCallSignature whitelist, 0-colon objc_msgSend$<sel>, or callee entry scan
        let argSpec = null;
        let resolvedWrapperSym = null;
        const abi = lookupCallAbi(rawSym, autoWasm);
        if (abi === undefined) {
          hasUnprovenCallArgs = true;
          continue;
        }
        if (isSelfCall && outerSigM) {
          const pStr = outerSigM[3].trim();
          const params = (!pStr || pStr === 'void') ? [] : pStr.split(',').map((s) => s.trim());
          let intCount = 0;
          let fpCount = 0;
          for (const p of params) {
            if (p.startsWith('float ') || p.startsWith('double ')) fpCount += 1;
            else intCount += 1;
          }
          argSpec = { intCount, fpCount, proven: true };
        } else {
          if (typeof rawSym === 'string' && rawSym) {
            if (
              abi
              && !abi.isVariadic
              && !abi.isObjcMsgSendStub
              && abi.fixedFpArgs === 0
              && (abi.fixedIntArgs > 0 || abi.isVoidReturn || abi.isInLibcSpecs || abi.isStdDeclared)
            ) {
              argSpec = { intCount: abi.fixedIntArgs, fpCount: 0, proven: true, retVoid: abi.isVoidReturn };
            } else if (abi?.isObjcMsgSendStub && !rawSym.includes(':')) {
              const bareNeedle = `sub_${hex}(/* arguments unknown */)`;
              let sawX8Write = false;
              for (let li = 0; li < outLines.length; li += 1) {
                if (!outLines[li].includes(bareNeedle)) continue;
                if (hasCallerX8WriteBeforeCall(outLines, li, bareNeedle)) {
                  sawX8Write = true;
                  break;
                }
              }
              if (sawX8Write) hasUnprovenCallArgs = true;
            }
          }
          if (!argSpec && !abi?.isObjcMsgSendStub) {
            const argRegCache = getEngineMode() === 'js' ? null : getCalleeArgRegCache(fileBytes);
            const argCacheKey = callAddr.toString(16);
            let scanned = argRegCache && argRegCache.has(argCacheKey) ? argRegCache.get(argCacheKey) : undefined;
            let calleeBytes = null;
            if (scanned === undefined) {
              calleeBytes = readBinaryBytesAt(callAddr, 256, { readBytes, fileBytes, sections });
              scanned = scanArm64EntryArgRegsWasm(calleeBytes, autoWasm);
              if (scanned === undefined) {
                hasUnprovenCallArgs = true;
                continue;
              }
              // REG-ARG-SCAN-CACHE (scale-entry-arg-and-thunk.test.mjs):
              // caching null hides a later ADD X0,X2,#1 and skips required WASM.
              if (scanned) setBoundedCacheEntry(argRegCache, argCacheKey, scanned, MAX_CACHED_ARGREGS_PER_BINARY);
            }
            if (scanned) {
              argSpec = { intCount: scanned.intCount, fpCount: scanned.fpCount, proven: !scanned.isTailThunk, isTailThunk: !!scanned.isTailThunk };
            }
            if (!scanned || scanned.isTailThunk) {
              if (!calleeBytes) {
                calleeBytes = readBinaryBytesAt(callAddr, 256, { readBytes, fileBytes, sections });
              }
              const thin = resolveThinWrapperArgSpec(callAddr, calleeBytes, {
                symbolFor, readBytes, fileBytes, sections, argRegCache, autoWasm,
              });
              if (thin?.unavailable) {
                hasUnprovenCallArgs = true;
                continue;
              }
              if (thin) {
                if (thin.resolvedTargetSym) resolvedWrapperSym = thin.resolvedTargetSym;
                if (thin.proven) {
                  const baseInt = argSpec ? argSpec.intCount : 0;
                  const baseFp = argSpec ? argSpec.fpCount : 0;
                  argSpec = {
                    intCount: Math.max(baseInt, thin.intCount || 0),
                    fpCount: Math.max(baseFp, thin.fpCount || 0),
                    proven: true,
                    isTailThunk: false,
                    ...(thin.retVoid !== undefined ? { retVoid: thin.retVoid } : {}),
                  };
                }
              }
            }
          }
        }

        const hasProvenTargetSym = Boolean(cName || resolvedWrapperSym);

        // Priority 3: Caller-side defined argument registers before call site
        const selectorArity = abi?.isObjcMsgSendStub ? rawSym.split(':').length - 1 : null;
        if (!argSpec || argSpec.isTailThunk) {
          const bareNeedle = `sub_${hex}(/* arguments unknown */)`;
          let bestInt = argSpec ? argSpec.intCount : 0;
          let bestFp = argSpec ? argSpec.fpCount : 0;
          let foundCaller = false;
          let ambiguousSelector = false;
          let missingEvidence = false;
          for (let li = 0; li < outLines.length; li += 1) {
            if (!outLines[li].includes(bareNeedle)) continue;
            // #10201 (tests/decompiler/part3-c2.test.mjs): uint64 x2 = a3;
            // forwards x2 to $foo:. Present these parameter copies as writes
            // to the caller scanner, keeping synthetic zero initializers out.
            if (abi?.isObjcMsgSendStub) {
              selectorLines ??= outLines.map(line => line.replace(
                /^(\s*)uint64(?:_t)?\s+(?=x[0-7]\s*=\s*a[1-8]\s*;)/, '$1'));
            }
            const inferred = inferCallerDefinedArgRegs(abi?.isObjcMsgSendStub ? selectorLines : outLines, li, bareNeedle, selectorArity !== null, autoWasm);
            // One failed site rules out the replacement shared by all sites.
            if (!inferred) {
              missingEvidence = true;
              break;
            }
            if (selectorArity !== null) {
              // #10201 (part3-c2): a later x3 write does not prove x2.
              // One replacement is shared by every site for this target.
              // Keep only the receiver if any site lacks compatible evidence.
              const gp = Math.max(0, inferred.intCount - 2);
              // #10201: a selector determines the count, not the interleaving
              // of integer and FP arguments. Do not manufacture a zero receiver.
              // Legacy counts identify x0 only when it is the highest
              // written GP register. A higher write never proves x0.
              const receiver = inferred.receiverWritten ?? (inferred.found && inferred.intCount === 1);
              const contiguous = inferred.contiguous ?? (gp <= 1 && inferred.fpCount <= 1);
              if (!receiver) missingEvidence = true;
              if (selectorArity === 0) { bestInt = 1; foundCaller = true; continue; }
              if (!contiguous || (gp && inferred.fpCount) || gp + inferred.fpCount !== selectorArity ||
                  (foundCaller && inferred.fpCount !== bestFp) ||
                  outLines[li].indexOf(bareNeedle) !== outLines[li].lastIndexOf(bareNeedle)) {
                ambiguousSelector = true;
              }
            }
            if (inferred.found) {
              foundCaller = true;
              if (inferred.intCount > bestInt) bestInt = inferred.intCount;
              if (inferred.fpCount > bestFp) bestFp = inferred.fpCount;
            }
          }
          if (missingEvidence) {
            hasUnprovenCallArgs = true;
            continue;
          }
          if (ambiguousSelector) {
            argSpec = { intCount: 1, fpCount: 0, proven: false };
            hasUnprovenCallArgs = true;
          } else if (foundCaller) {
            // Resolved external symbol (.plt / shared lib / 1-2 hop wrapper to __stubs) with concrete caller-set arg regs
            argSpec = { intCount: bestInt, fpCount: bestFp, proven: hasProvenTargetSym };
            if (!hasProvenTargetSym) hasUnprovenCallArgs = true;
          } else if (!argSpec && hasProvenTargetSym) {
            // REG-ARG-SCAN-UNAVAILABLE: no writes before worker_fn()
            // cannot prove a void parameter list. Arguments may be forwarded.
            hasUnprovenCallArgs = true;
          }
        }

        if (!argSpec) continue;
        // #10201: even without caller evidence the stub takes a receiver.
        // Do not certify the unknown method arguments (part3-c2.test.mjs).
        if (abi?.isObjcMsgSendStub) {
          argSpec.intCount = Math.max(argSpec.intCount, abi.fixedIntArgs);
          // A zero-argument selector can still follow local register writes.
          if (!includedSelectorLocals) {
            // #10201 (part3-c2.test.mjs): injecting uint64 x7 for x7()
            // shadows the function, even when its prototype is in scope.
            const code = maskCCodeForUnkScan(out);
            const callees = new Set();
            for (const [, name] of code.matchAll(/\b([xd][0-7])\s*\(/g)) callees.add(name);
            for (const [reg] of code.matchAll(/\b[xd][0-7]\b/g)) {
              if (!callees.has(reg)) extraRegs.add(reg);
            }
            includedSelectorLocals = true;
          }
        }

        const targetName = cName || `sub_${hex}`;
        const callArgs = [];
        const paramTypes = [];
        for (let k = 0; k < argSpec.intCount; k += 1) {
          // #10201 (tests/decompiler/part3-c2.test.mjs): after x2 = x1,
          // imp___stubs___objc_msgSend$foo: takes (x0, x2). The stub
          // supplies x1, but the earlier read still needs uint64 x1 = a2.
          if (abi?.isObjcMsgSendStub && k === 1) continue;
          callArgs.push(`x${k}`);
          paramTypes.push('uint64');
          extraRegs.add(`x${k}`);
        }
        for (let f = 0; f < argSpec.fpCount; f += 1) {
          callArgs.push(`d${f}`);
          paramTypes.push('double');
          extraRegs.add(`d${f}`);
        }
        const paramTypesStr = paramTypes.length > 0 ? paramTypes.join(', ') : 'void';
        const callExpr = `${targetName}(${callArgs.join(', ')})`;

        changed = true;
        out = stripDummyProto(out, hex);
        const stdHdr1c = STANDARD_C_LIBRARY_HEADERS.get(targetName) || STANDARD_POSIX_LIBRARY_HEADERS.get(targetName);
        if (stdHdr1c) {
          headers.add(stdHdr1c);
        }
        const bareCall = `sub_${hex}(/* arguments unknown */)`;
        const isVoidCallee = (isSelfCall && isCurrentFuncVoid)
          || Boolean(argSpec.retVoid)
          || STANDARD_C_VOID_RETURN_FUNCS.has(targetName);
        if (!isSelfCall && !STANDARD_C_POSIX_DECLARED.has(targetName)) {
          extraProtos.add(`extern ${isVoidCallee ? 'void' : 'uint64'} ${targetName}(${paramTypesStr});`);
        }
        if (isVoidCallee) {
          const voidTailRet = isCurrentFuncVoid ? 'return;' : 'return 0;';
          out = out.replaceAll(`x0 = ${bareCall};`, `${callExpr};`);
          out = out.replace(new RegExp(`\\b(call_\\d+)\\s*=\\s*sub_${hex}\\(\\/\\* arguments unknown \\*\\/\\);`, 'g'), (_, v) => `${callExpr}; ${v} = 0;`);
          out = replaceVoidTailReturn(out, bareCall, callExpr, voidTailRet);
          out = out.replaceAll(bareCall, callExpr);
        } else {
          if (isCurrentFuncVoid) {
            out = replaceVoidTailReturn(out, bareCall, callExpr, 'return;');
          }
          out = out.replaceAll(bareCall, callExpr);
        }
      }
    }
  }

  // 1d. Propagate double return type when a rewritten ret:'d0' call genuinely flows to return
  if (rewroteD0Call) {
    const d0SigM = out.match(/^(uint64|int)(\s+[A-Za-z_][A-Za-z0-9_]*\([^)]*\)(?:\s*\/\/[^\n]*)?\n\{)/m);
    if (d0SigM) {
      const bodyStart = d0SigM.index + d0SigM[0].length;
      const body = out.slice(bodyStart);
      const bodyLines = body.split('\n');
      const isX0DeclLine = (line) => /^\s*(?:uint64|int64_t|uint32_t|int32_t|int|uintptr_t)\s+x0\b/.test(line);
      const isD0DeclLine = (line) => /^\s*(?:double|float)\s+d0\b/.test(line);
      const isX0AssignLine = (line) => !isX0DeclLine(line) && /(?:^|[{;])\s*x0\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=)/.test(line);
      const isD0AssignLine = (line) => !isD0DeclLine(line) && /(?:^|[{;])\s*d0\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=)/.test(line);
      const isD0ConsumedAsNonReturn = (stmt) => (
        /\(\s*(?:(?:unsigned|signed)\s+)?(?:char|short|int|long(?:\s+long)?|u?int(?:8|16|32|64)(?:_t)?|intptr_t|uintptr_t|size_t|ssize_t|bool|_Bool)\s*\)\s*\(?\s*d0\b/.test(stmt)
        || /\bd0\b\s*(?:==|!=|<=|>=|<|>)|(?:==|!=|<=|>=|<|>)\s*\(?\s*d0\b/.test(stmt)
        || /(?:^|[{;])\s*x\d+\s*(?:[+\-*/%&|^]|<<|>>)?=(?!=)[^;]*\bd0\b/.test(stmt)
      );
      const returnX0Re = /\breturn\s+(?:\((?:int32_t|int|uint64)\)\s*)?x0\s*;/;
      const returnLines = [];
      for (let li = 0; li < bodyLines.length; li += 1) {
        if (/\breturn\b/.test(bodyLines[li])) returnLines.push(li);
      }
      const hasReturnX0 = returnLines.some((li) => returnX0Re.test(bodyLines[li]));
      const allReturnsCompatible = returnLines.length > 0 && returnLines.every((li) => {
        const line = bodyLines[li];
        if (returnX0Re.test(line)) {
          // Check statements before `return ... x0;` on the same line in reverse order
          const beforeRet = line.slice(0, line.search(/\breturn\b/));
          const sameLineStmts = beforeRet.split(';').reverse();
          for (const seg of sameLineStmts) {
            if (!seg.trim()) continue;
            if (isX0AssignLine(seg)) return false;
            if (isD0AssignLine(seg)) return true;
            if (isD0ConsumedAsNonReturn(seg)) return false;
          }
          // Scan backward; reject if x0 is assigned or d0 is consumed (int cast / cmp / int-reg assign)
          // before a dominating d0 assignment. When stepping into a closed sub-block (e.g. if/else),
          // keep scanning across sibling branches so an x0 restore in a sibling branch is not missed.
          let subBlockDepth = 0;
          let foundD0InSubblock = false;
          let branchSawD0 = false;
          for (let j = li - 1; j >= 0; j -= 1) {
            const cur = bodyLines[j];
            const isElsePivot = /^\s*\}\s*else\b/.test(cur);
            if (isElsePivot) {
              if (subBlockDepth > 0) branchSawD0 = false;
              continue;
            }
            const closeCount = (cur.match(/\}/g) || []).length;
            const openCount = (cur.match(/\{/g) || []).length;
            if (closeCount > 0) {
              if (subBlockDepth === 0) branchSawD0 = false;
              subBlockDepth += closeCount;
            }
            if (subBlockDepth === 0 || !branchSawD0) {
              if (isX0AssignLine(cur)) return false;
              if (isD0AssignLine(cur)) {
                if (subBlockDepth === 0) return true;
                foundD0InSubblock = true;
                branchSawD0 = true;
              } else if (isD0ConsumedAsNonReturn(cur)) {
                return false;
              }
            }
            if (openCount > 0 && subBlockDepth > 0) {
              subBlockDepth = Math.max(0, subBlockDepth - openCount);
              if (subBlockDepth === 0 && foundD0InSubblock) return true;
            }
          }
          return false;
        }
        // Allow tail-call `return <d0_fn>(...);` or `return d0;`
        return /\breturn\s+(?:d0|[A-Za-z_][A-Za-z0-9_]*\s*\(|\(double\))/.test(line);
      });
      if (allReturnsCompatible) {
        const newBody = hasReturnX0
          ? body.replace(/\breturn\s+(?:\((?:int32_t|int|uint64)\)\s*)?x0\s*;/g, 'return d0;')
          : body;
        out = `${out.slice(0, d0SigM.index)}double${d0SigM[2]}${newBody}`;
        extraRegs.add('d0');
        changed = true;
      }
    }
  }

  // 2. Resolve .text function-pointer globals and materialize .rodata / __const / .data globals from binary bytes
  if ((readBytes || fileBytes || typeof symbolFor === 'function') && out.includes('global_')) {
    const isCodeSectionAddr = (addr) => {
      if (elfInfoShared) {
        if (elfInfoShared.syms.has(addr)) return true;
        for (const sec of elfInfoShared.secs) {
          if (sec.size > 0n && addr >= sec.addr && addr < sec.addr + sec.size) {
            return (sec.flags & 0x4n) !== 0n || sec.name === '.text' || sec.name === '.plt' || sec.name === '.plt.got';
          }
        }
        return false;
      }
      if (Array.isArray(sections)) {
        for (const sec of sections) {
          if (!sec) continue;
          let start, size;
          try {
            start = BigInt(sec.address ?? sec.vmAddr ?? sec.addr ?? 0);
            size = BigInt(sec.size ?? 0);
          } catch { continue; }
          if (size > 0n && addr >= start && addr < start + size) {
            const sname = String(sec.name ?? sec.sectname ?? '');
            return Boolean(sec.isCode || sec.executable)
              || sname === '.text' || sname === '__text' || sname === '__TEXT,__text'
              || sname === '.plt' || sname === '.plt.got' || sname === '__stubs';
          }
        }
      }
      return false;
    };
    const outerSigForFp = out.match(/^(?:void|int|uint64|float|double)\s+([A-Za-z_][A-Za-z0-9_]*)\(/m);
    const outerNameForFp = outerSigForFp ? outerSigForFp[1] : null;
    const fpUsedNames = new Set();
    for (let r = 0; r < 31; r += 1) fpUsedNames.add(`x${r}`);
    for (let r = 0; r < 32; r += 1) fpUsedNames.add(`d${r}`);
    for (let r = 1; r <= 8; r += 1) fpUsedNames.add(`a${r}`);
    if (outerNameForFp) fpUsedNames.add(outerNameForFp);
    const isReadOnlyDataSectionAddr = (addr) => {
      if (elfInfoShared) {
        for (const sec of elfInfoShared.secs) {
          if (sec.size > 0n && sec.addr > 0n && addr >= sec.addr && addr < sec.addr + sec.size) {
            return sec.type !== 8
              && (sec.flags & 0x1n) === 0n
              && (sec.flags & 0x4n) === 0n
              && sec.name !== '.bss'
              && sec.name !== '.data';
          }
        }
        return false;
      }
      if (Array.isArray(sections)) {
        for (const sec of sections) {
          if (!sec) continue;
          let start, size;
          try {
            start = BigInt(sec.address ?? sec.vmAddr ?? sec.addr ?? 0);
            size = BigInt(sec.size ?? 0);
          } catch { continue; }
          if (size > 0n && addr >= start && addr < start + size) {
            const rawName = String(sec.name ?? sec.sectname ?? '');
            const sname = rawName.includes(',') ? rawName.slice(rawName.indexOf(',') + 1) : rawName;
            if (sec.writable === true || sec.isWritable === true || sec.perms?.write === true) return false;
            const isMachoRoData = sname === '__cstring' || sname === '__const' || sname === '__ustring' || sname === '__oslog';
            if (!isMachoRoData && (sec.executable === true || sec.isCode === true)) return false;
            if (sec.nobits || sec.type === 'SHT_NOBITS' || sname === '.bss') return false;
            if (typeof sec.permissions === 'string' && sec.permissions.includes('w')) return false;
            return sname === '.rodata'
              || sname.startsWith('.rodata.')
              || sname === '.rdata'
              || isMachoRoData;
          }
        }
      }
      return false;
    };
    const isGlobalWrittenInCode = (code, hex) => (
      new RegExp(`\\bglobal_${hex}\\s*(?:\\[[^\\]]*\\])?\\s*(?:[+\\-*/%&|^]|<<|>>)?=(?!=)`).test(code)
      || new RegExp(`\\bglobal_${hex}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*global_${hex}\\b`).test(code)
      || new RegExp(`\\*[^;\\n]*&\\s*global_${hex}\\b[^;\\n]*=(?!=)`).test(code)
    );
    const isGlobalMultiByteNumericDerefInCode = (code, hex) => {
      const numericPtrTypes = '(?:u?int(?:16|32|64|128)(?:_t)?|int|short|long(?:\\s+long)?|float|double)';
      if (new RegExp(`\\*\\s*\\(\\s*${numericPtrTypes}\\s*\\*\\s*\\)\\s*(?:\\(\\s*(?:uintptr_t|uint64|uint64_t)\\s*\\)\\s*|\\(\\s*)*&\\s*global_${hex}\\b`).test(code)) {
        return true;
      }
      if (new RegExp(`&\\s*global_${hex}\\b\\s*\\)?\\s*[+-]`).test(code)) {
        return true;
      }
      const ptrCastPrefix = `(?:\\(\\s*(?:uint64|uint64_t|int64_t|uintptr_t|(?:const\\s+)?(?:void|char|${numericPtrTypes})\\s*\\*)\\s*\\)\\s*|\\(\\s*)*`;
      const assignRe = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*${ptrCastPrefix}&\\s*global_${hex}\\b`, 'g');
      const lineAssignRe = new RegExp(`^\\s*(?:((?:const\\s+)?(?:u?int(?:8|16|32|64|128)(?:_t)?|int|short|long(?:\\s+long)?|float|double|size_t|uintptr_t|void|char)(?:\\s*\\*)?)\\s+)?([A-Za-z_][A-Za-z0-9_]*)\\s*=(?!=)\\s*([^;]+);?`);
      const numericPtrDeclRe = new RegExp(`^(?:const\\s+)?${numericPtrTypes}\\s*\\*$`);
      const numericPtrCastRe = new RegExp(`\\(\\s*(?:const\\s+)?${numericPtrTypes}\\s*\\*\\s*\\)`);
      const lineCompoundOffRe = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*[+-]=\s*/;
      let m;
      while ((m = assignRe.exec(code)) !== null) {
        const live = new Set([m[1]]);
        const typedNumPtrs = new Set();
        const rawLines = code.slice(assignRe.lastIndex).split('\n').slice(0, 65);
        const firstSemi = rawLines[0].indexOf(';');
        const stmts = [];
        if (firstSemi >= 0) {
          const tail = rawLines[0].slice(firstSemi + 1).trim();
          if (tail) stmts.push(...tail.split(';'));
        }
        for (let li = 1; li < rawLines.length; li += 1) {
          stmts.push(rawLines[li]);
        }
        for (const ln of stmts) {
          if (live.size === 0 || /^\}/.test(ln)) break;
          const aliasAlt = [...live].join('|');
          const derefRe = new RegExp(
            `\\*\\s*\\(\\s*${numericPtrTypes}\\s*\\*\\s*\\)\\s*(?:\\(\\s*(?:uintptr_t|uint64|uint64_t)\\s*\\)\\s*|\\(\\s*)*\\b(?:${aliasAlt})\\b`,
          );
          if (derefRe.test(ln)) return true;
          if (typedNumPtrs.size > 0) {
            const numPtrAlt = [...typedNumPtrs].join('|');
            const typedDerefRe = new RegExp(`(?:\\*\\s*\\(?\\s*\\b(?:${numPtrAlt})\\b|\\b(?:${numPtrAlt})\\s*\\[)`);
            if (typedDerefRe.test(ln)) return true;
          }
          const am = lineAssignRe.exec(ln);
          if (am) {
            const declType = (am[1] || '').trim();
            const dst = am[2];
            const rhs = am[3].trim();
            const copyRe = new RegExp(
              `^${ptrCastPrefix}\\b(?:${aliasAlt})\\b(?:\\s*\\))*(?:\\s*[+-]\\s*(?:0x[0-9A-Fa-f]+|\\d+)[uUlL]*\\s*\\)*)?$`,
            );
            if (copyRe.test(rhs)) {
              live.add(dst);
              if (numericPtrDeclRe.test(declType) || numericPtrCastRe.test(rhs)) {
                typedNumPtrs.add(dst);
              }
            } else {
              live.delete(dst);
              typedNumPtrs.delete(dst);
            }
          } else if (!lineCompoundOffRe.test(ln)) {
            // Non-assignment statement (call, branch, etc.) preserves live alias set.
          }
        }
      }
      return false;
    };
    const resolvedFuncPtrGlobals = [];
    const resolvedRoStringGlobals = [];
    const byteBufGlobals = [];

    out = out.replace(/^static (?:_Alignas\(\d+\) )?uint64 __hex_global_([0-9A-Fa-f]+)_buf\[512\] = \{0\};$/gm, (full, hex) => {
      const gAddr = BigInt(`0x${hex}`);
      let rawSym = null;
      if (typeof symbolFor === 'function') {
        try { rawSym = symbolFor(gAddr); } catch { recordFallback('hex-engine-bridge:variable_symbol'); }
      }
      const inExecSec = isCodeSectionAddr(gAddr);
      const isElfFuncSym = Boolean(elfInfoShared && elfInfoShared.syms.has(gAddr));
      const libcFuncName = rawSym ? normalizeLibcSymbolName(rawSym) : null;
      const isPltSym = typeof rawSym === 'string' && /@plt\b/i.test(rawSym);
      const isSelfFuncAddr = baseAddr > 0n && gAddr === baseAddr && Boolean(outerNameForFp);
      const isFuncPtrTarget = isSelfFuncAddr
        || isElfFuncSym
        || (inExecSec && Boolean(rawSym))
        || Boolean(libcFuncName)
        || isPltSym;

      if (isFuncPtrTarget) {
        let targetFnIdent = null;
        if (isSelfFuncAddr) {
          targetFnIdent = outerNameForFp;
        } else if (libcFuncName) {
          const spec = WASM_GENERAL_LIBC_SPECS[libcFuncName];
          if (spec?.hdr) headers.add(spec.hdr);
          if (Array.isArray(spec?.extraHdrs)) {
            for (const eh of spec.extraHdrs) headers.add(eh);
          }
          if (spec?.proto) extraProtos.add(spec.proto);
          targetFnIdent = libcFuncName;
        } else {
          // Prefer inlining internal .text helper functions so the emitted TU is self-contained
          // and never conflicts with or lacks external callback definitions (e.g. qsort comparators).
          const inlined = tryInlineTextHelper(hex, gAddr, { addCallerRegs: false });
          if (inlined) {
            targetFnIdent = `sub_${inlined.hex}`;
          } else if (rawSym) {
            const symName = sanitizeCallSymbolName(rawSym, hex, fpUsedNames);
            if (symName) {
              targetFnIdent = symName;
              const stdHdrFp = STANDARD_C_LIBRARY_HEADERS.get(symName) || STANDARD_POSIX_LIBRARY_HEADERS.get(symName);
              if (stdHdrFp) {
                headers.add(stdHdrFp);
              }
              if (symName !== outerNameForFp && !STANDARD_C_POSIX_DECLARED.has(symName)) {
                extraProtos.add(`extern uint64 ${symName}();`);
              }
            }
          } else if (isElfFuncSym || inExecSec) {
            targetFnIdent = `sub_${hex}`;
            extraProtos.add(`extern uint64 sub_${hex}();`);
          }
        }
        if (targetFnIdent) {
          changed = true;
          resolvedFuncPtrGlobals.push({ hex, targetFnIdent });
          return '';
        }
      }

      if (!readBytes && !fileBytes) return full;
      const bytes = readBinaryBytesAt(gAddr, 256, { readBytes, fileBytes, sections });
      if (!bytes || bytes.length === 0) return full;
      // Check if this is an array of 64-bit pointers to NUL-terminated strings in .rodata / __cstring / __const
      if (bytes.length >= 8) {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const ptrStrings = [];
        for (let off = 0; off + 8 <= bytes.length; off += 8) {
          const ptrVal = dv.getBigUint64(off, true);
          const strVal = readCStringFromBinary(ptrVal, { ...binaryCtx, escape: true });
          if (strVal == null) break;
          ptrStrings.push(strVal);
        }
        if (ptrStrings.length >= 2) {
          changed = true;
          const items = ptrStrings.map((s) => `"${s}"`).join(', ');
          return `static const char *__hex_global_${hex}_buf[${ptrStrings.length}] = { ${items} };`;
        }
      }
      if (
        isReadOnlyDataSectionAddr(gAddr)
        && !isGlobalWrittenInCode(out, hex)
        && !isGlobalMultiByteNumericDerefInCode(out, hex)
      ) {
        const escapedStr = formatCStringBytes(bytes, 0, bytes.length, true);
        if (escapedStr !== null && escapedStr.length >= 1) {
          changed = true;
          resolvedRoStringGlobals.push({ hex, escapedStr, bytes });
          return '';
        }
      }
      changed = true;
      needUint8 = true;
      const hexParts = new Array(bytes.length);
      for (let bi = 0; bi < bytes.length; bi += 1) hexParts[bi] = HEX_BYTE_LUT[bytes[bi]];
      const arr = hexParts.join(', ');
      if (bytes.length >= 8) byteBufGlobals.push(hex);
      return `static _Alignas(16) uint8_t __hex_global_${hex}_buf[${bytes.length}] = { ${arr} };`;
    });
    // x86-64 C++ emits `extern uint64 global_X;` (value unknown); older emitters wrote `= 0;`.
    out = out.replace(/^(?:static uint64 global_([0-9A-Fa-f]+) = 0|extern uint64 global_([0-9A-Fa-f]+));$/gm, (full, hexStatic, hexExtern) => {
      const hex = hexStatic ?? hexExtern;
      const gAddr = BigInt(`0x${hex}`);
      const symRel = elfInfoShared?.symbolRelocs?.get(gAddr);
      if (symRel && symRel.name) {
        changed = true;
        needUintptr = true;
        if (symRel.name === 'stdin' || symRel.name === 'stdout' || symRel.name === 'stderr') {
          headers.add('<stdio.h>');
        } else {
          const stdHdrRel = STANDARD_C_LIBRARY_HEADERS.get(symRel.name) || STANDARD_POSIX_LIBRARY_HEADERS.get(symRel.name);
          if (stdHdrRel) {
            headers.add(stdHdrRel);
          }
          const escapedRel = symRel.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const fnProtoRe = new RegExp(`^extern\\s+[^(;]*?[\\s*]${escapedRel}\\s*\\(`);
          const hasFnProto = [...extraProtos].some((pr) => fnProtoRe.test(pr));
          if (!hasFnProto && !STANDARD_C_POSIX_DECLARED.has(symRel.name)) {
            extraProtos.add(`extern uint64 ${symRel.name};`);
          }
        }
        if (symRel.addend && symRel.addend !== 0n) {
          return `#define global_${hex} ((uint64)((uintptr_t)&${symRel.name} + (${symRel.addend.toString()}LL)))`;
        }
        return `#define global_${hex} ((uintptr_t)&${symRel.name})`;
      }
      const bytes = readBinaryBytesAt(gAddr, 8, { readBytes, fileBytes, sections });
      if (!bytes || bytes.length === 0) return full;
      changed = true;
      let val = 0n;
      for (let i = Math.min(bytes.length, 8) - 1; i >= 0; i -= 1) {
        val = (val << 8n) | BigInt(bytes[i]);
      }
      return `static uint64 global_${hex} = 0x${val.toString(16).toUpperCase()}ULL;`;
    });
    for (const { hex, targetFnIdent } of resolvedFuncPtrGlobals) {
      out = out.replace(new RegExp(`^#define\\s+global_${hex}\\s+\\(__hex_global_${hex}_buf\\[0\\]\\)\\n?`, 'gm'), '');
      out = out.replace(new RegExp(`\\bglobal_${hex}\\b`, 'g'), targetFnIdent);
    }
    if (byteBufGlobals.length > 0) {
      const bodyStartForBb = out.indexOf('\n{\n');
      const bodySlice = bodyStartForBb >= 0 ? out.slice(bodyStartForBb) : out;
      for (const hex of byteBufGlobals) {
        if (new RegExp(`(?<!&\\s*)\\bglobal_${hex}\\b`).test(bodySlice)) {
          out = out.replace(
            new RegExp(`^#define\\s+global_${hex}\\s+\\(__hex_global_${hex}_buf\\[0\\]\\)$`, 'gm'),
            `#define global_${hex} (*(uint64 *)__hex_global_${hex}_buf)`,
          );
        }
      }
    }
    for (const { hex, escapedStr, bytes } of resolvedRoStringGlobals) {
      // Inline (const char *)&global_XXXX / (char *)&global_XXXX directly as C string literals.
      out = out.replace(
        new RegExp(`\\(\\s*(?:const\\s+)?char\\s*\\*\\s*\\)\\s*&global_${hex}\\b`, 'g'),
        () => `"${escapedStr}"`,
      );
      const defRe = new RegExp(`(?:^|\\n)\\n?#define\\s+global_${hex}\\s+\\(__hex_global_${hex}_buf\\[0\\]\\)$`, 'gm');
      const withoutDef = out.replace(defRe, '');
      if (!new RegExp(`\\bglobal_${hex}\\b`).test(withoutDef)) {
        out = withoutDef;
      } else {
        const looksLikeSingleCtrlInt32 = Boolean(
          bytes && bytes.length >= 4
          && bytes[0] < 0x20 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0,
        );
        const hasNonAddrUse = new RegExp(`(?<!&\\s*)\\bglobal_${hex}\\b`).test(withoutDef);
        if (
          bytes && bytes.length > 0
          && (isGlobalMultiByteNumericDerefInCode(withoutDef, hex) || hasNonAddrUse || looksLikeSingleCtrlInt32)
        ) {
          needUint8 = true;
          const hexParts = new Array(bytes.length);
          for (let bi = 0; bi < bytes.length; bi += 1) hexParts[bi] = HEX_BYTE_LUT[bytes[bi]];
          const arr = hexParts.join(', ');
          const bufDecl = `static _Alignas(16) uint8_t __hex_global_${hex}_buf[${bytes.length}] = { ${arr} };`;
          const macroRhs = (hasNonAddrUse && bytes.length >= 8)
            ? `(*(uint64 *)__hex_global_${hex}_buf)`
            : `(__hex_global_${hex}_buf[0])`;
          out = out.replace(
            defRe,
            (m) => `${m.startsWith('\n') ? '\n' : ''}${bufDecl}\n#define global_${hex} ${macroRhs}`,
          );
        } else {
          out = out.replace(
            defRe,
            (m) => `${m.startsWith('\n') ? '\n' : ''}#define global_${hex} ("${escapedStr}"[0])`,
          );
        }
      }
    }
    if (resolvedFuncPtrGlobals.length > 0 || resolvedRoStringGlobals.length > 0) {
      out = out.replace(/\n{3,}/g, '\n\n');
    }
  }

  // 2b. Cluster nearby writable .data/.bss standalone global buffers into a single contiguous backing buffer
  if (out.includes('__hex_global_')) {
    const getWritableDataSectionInfo = (addr) => {
      if (elfInfoShared) {
        for (const sec of elfInfoShared.secs) {
          if (sec.size > 0n && sec.addr > 0n && addr >= sec.addr && addr < sec.addr + sec.size) {
            if ((sec.flags & 0x4n) !== 0n) return null;
            const isWritable = (sec.flags & 0x1n) !== 0n
              || sec.type === 8
              || sec.name === '.bss'
              || sec.name.startsWith('.bss.')
              || sec.name === '.data'
              || sec.name.startsWith('.data.');
            if (!isWritable) return null;
            return {
              key: sec.name || String(sec.addr),
              start: sec.addr,
              size: sec.size,
              end: sec.addr + sec.size,
            };
          }
        }
        return null;
      }
      if (Array.isArray(sections)) {
        for (const sec of sections) {
          if (!sec) continue;
          let start, size;
          try {
            start = BigInt(sec.address ?? sec.vmAddr ?? sec.addr ?? 0);
            size = BigInt(sec.size ?? 0);
          } catch { continue; }
          if (size > 0n && addr >= start && addr < start + size) {
            if (sec.executable === true || sec.isCode === true) return null;
            const sname = String(sec.name ?? sec.sectname ?? '');
            const isExplicitRo = sec.writable === false || sec.isWritable === false;
            const isWritable = !isExplicitRo && (
              sec.writable === true
              || sec.isWritable === true
              || Boolean(sec.nobits)
              || sec.type === 'SHT_NOBITS'
              || (typeof sec.permissions === 'string' && sec.permissions.includes('w'))
              || sname === '.data'
              || sname.startsWith('.data.')
              || sname === '.bss'
              || sname.startsWith('.bss.')
              || sname === '__data'
              || sname === '__DATA,__data'
              || sname === '__bss'
              || sname === '__DATA,__bss'
              || sname === '__common'
              || sname === '__DATA,__common'
            );
            if (!isWritable) return null;
            return {
              key: sname || String(start),
              start,
              size,
              end: start + size,
            };
          }
        }
        return null;
      }
      return null;
    };

    const hasSectionMeta = Boolean(elfInfoShared || Array.isArray(sections));
    const clusterBufDeclRe = /^static\s+(?:_Alignas\(\d+\)\s+)?(uint64|uint8_t)\s+__hex_global_([0-9A-Fa-f]+)_buf\[(\d+)\]\s*=\s*\{[^\n]*\};$/gm;
    const seenHex = new Set();
    const eligible = [];
    let cm;
    while ((cm = clusterBufDeclRe.exec(out)) !== null) {
      const elemType = cm[1];
      const hex = cm[2];
      const count = Number(cm[3]);
      if (seenHex.has(hex)) continue;
      if (!new RegExp(`^#define\\s+global_${hex}\\s+\\((?:__hex_global_${hex}_buf\\[0\\]|\\*\\(uint64 \\*\\)__hex_global_${hex}_buf)\\)$`, 'm').test(out)) {
        continue;
      }
      const addr = BigInt(`0x${hex}`);
      const secInfo = getWritableDataSectionInfo(addr);
      if (hasSectionMeta) {
        if (!secInfo) continue;
      } else if (elemType !== 'uint64') {
        continue;
      }
      seenHex.add(hex);
      eligible.push({ hex, addr, elemType, count, secInfo, declIndex: cm.index });
    }

    if (eligible.length > 0) {
      eligible.sort((a, b) => (a.addr < b.addr ? -1 : (a.addr > b.addr ? 1 : 0)));
      const MAX_CLUSTER_SPAN = 65536n;
      const MAX_CLUSTER_BUF = 262144;
      const clusters = [];
      for (const entry of eligible) {
        const prev = clusters.length > 0 ? clusters[clusters.length - 1] : null;
        const sameSec = prev
          && (prev[0].secInfo && entry.secInfo
            ? prev[0].secInfo.key === entry.secInfo.key
            : (!prev[0].secInfo && !entry.secInfo));
        if (sameSec && (entry.addr - prev[0].addr) <= MAX_CLUSTER_SPAN) {
          prev.push(entry);
        } else {
          clusters.push([entry]);
        }
      }

      let clusteredAny = false;
      for (const cluster of clusters) {
        const base = cluster[0];
        const last = cluster[cluster.length - 1];
        const span = Number(last.addr - base.addr);
        const secRemaining = base.secInfo ? Number(base.secInfo.end - base.addr) : 0;
        const needsResizeSingle = cluster.length === 1
          && base.elemType === 'uint64'
          && secRemaining > base.count * 8;
        if (cluster.length < 2 && !needsResizeSingle) continue;

        const rawBytes = Math.max(16384, span + 8192, secRemaining);
        const bufBytes = Math.min(MAX_CLUSTER_BUF, Math.ceil(rawBytes / 16) * 16);

        let initBytes = null;
        let lastNonZero = -1;
        if (readBytes || fileBytes) {
          const readLen = Math.min(bufBytes, secRemaining > 0 ? secRemaining : (span + 256));
          if (readLen > 0) {
            initBytes = readBinaryBytesAt(base.addr, readLen, { readBytes, fileBytes, sections });
            if (initBytes && initBytes.length > 0) {
              for (let bi = initBytes.length - 1; bi >= 0; bi -= 1) {
                if (initBytes[bi] !== 0) {
                  lastNonZero = bi;
                  break;
                }
              }
            }
          }
        }

        const hasNonZeroDelta = cluster.some((m) => Number(m.addr - base.addr) > 0);
        const allDelta8Aligned = cluster.every((m) => (Number(m.addr - base.addr) % 8) === 0);
        const useByteCluster = lastNonZero >= 0 || (hasNonZeroDelta && !allDelta8Aligned);
        const blockLines = [];
        if (lastNonZero >= 0) {
          needUint8 = true;
          const hexParts = new Array(lastNonZero + 1);
          for (let bi = 0; bi <= lastNonZero; bi += 1) hexParts[bi] = HEX_BYTE_LUT[initBytes[bi]];
          blockLines.push(`static _Alignas(16) uint8_t __hex_global_${base.hex}_buf[${bufBytes}] = { ${hexParts.join(', ')} };`);
        } else if (useByteCluster) {
          needUint8 = true;
          blockLines.push(`static _Alignas(16) uint8_t __hex_global_${base.hex}_buf[${bufBytes}] = {0};`);
        } else {
          blockLines.push(`static _Alignas(16) uint64 __hex_global_${base.hex}_buf[${bufBytes / 8}] = {0};`);
        }
        for (const m of cluster) {
          const delta = Number(m.addr - base.addr);
          if (delta === 0) {
            blockLines.push(`#define global_${m.hex} (__hex_global_${base.hex}_buf[0])`);
          } else if (useByteCluster) {
            blockLines.push(`#define global_${m.hex} (*(uint64 *)&__hex_global_${base.hex}_buf[${delta}])`);
          } else {
            blockLines.push(`#define global_${m.hex} (__hex_global_${base.hex}_buf[${delta / 8}])`);
          }
        }
        const clusterBlock = blockLines.join('\n');

        let anchor = cluster[0];
        for (const m of cluster) {
          if (m.declIndex < anchor.declIndex) anchor = m;
        }
        for (const m of cluster) {
          out = out.replace(
            new RegExp(`^#define\\s+global_${m.hex}\\s+\\((?:__hex_global_${m.hex}_buf\\[0\\]|\\*\\(uint64 \\*\\)__hex_global_${m.hex}_buf)\\)\\n?`, 'gm'),
            '',
          );
          if (m !== anchor) {
            out = out.replace(
              new RegExp(`^static\\s+(?:_Alignas\\(\\d+\\)\\s+)?(?:uint64|uint8_t)\\s+__hex_global_${m.hex}_buf\\[\\d+\\]\\s*=\\s*\\{[^\\n]*\\};\\n?`, 'gm'),
              '',
            );
          }
        }
        out = out.replace(
          new RegExp(`^static\\s+(?:_Alignas\\(\\d+\\)\\s+)?(?:uint64|uint8_t)\\s+__hex_global_${anchor.hex}_buf\\[\\d+\\]\\s*=\\s*\\{[^\\n]*\\};$`, 'm'),
          () => clusterBlock,
        );
        clusteredAny = true;
        changed = true;
      }
      if (clusteredAny) {
        out = out.replace(/\n{3,}/g, '\n\n');
      }
    }
  }

  // 2c. Promote uniform-access static global buffers (100% aligned scalar/indexed accesses, no escapes) to typed arrays
  if (out.includes('__hex_global_')) {
    const ugRes = rewriteUniformGlobalBuffers(out, { fileBytes, sections, elfInfo: elfInfoShared });
    if (ugRes.changed) {
      out = ugRes.text;
      changed = true;
    }
  }
    // Prune unreferenced `#define global_XXXX ((uintptr_t)&...)` prelude macros when unused anywhere in the TU
  if (out.includes('#define global_')) {
    const undefCandRe = /^#define\s+(global_[0-9A-Fa-f]+)\s+\(\((?:uint64\)\(\()?uintptr_t\)&[^\n]+$/gm;
    const toRemove = [];
    let dm;
    while ((dm = undefCandRe.exec(out)) !== null) {
      const fullLine = dm[0];
      const gName = dm[1];
      const withoutLine = out.slice(0, dm.index) + out.slice(dm.index + fullLine.length);
      if (!new RegExp(`\\b${gName}\\b`).test(withoutLine)) {
        toRemove.push(fullLine);
      }
    }
    if (toRemove.length > 0) {
      for (const line of toRemove) {
        out = out.replace(`${line}\n`, '');
        out = out.replace(line, '');
      }
      out = out.replace(/\n{3,}/g, '\n\n');
      changed = true;
    }
  }

  // Always add <stdbool.h> and <stddef.h> for general-emitter C11 units when symbolFor/readBytes/fileBytes context is active
  if (typeof symbolFor === 'function' || readBytes || fileBytes) {
    headers.add('<stdbool.h>');
    headers.add('<stddef.h>');
    changed = true;
  }

  if (out.includes('static inline ') || out.includes('#ifndef __HEX_')) {
    const deduped = dedupeHexPreambleBlocks(out, { preserveFpBitcasts: inlinedHelpers.length > 0 });
    if (deduped !== out) {
      out = deduped;
      changed = true;
    }
  }

  if (!changed) {
    let earlyOut = out;
    if (allowGeneralObjcWasm && (rawName.startsWith('-[') || rawName.startsWith('+['))) {
      earlyOut = formatGeneralObjcOutput(earlyOut, rawName, preserveCustomObjcName);
      earlyOut = resolveObjcIvarGlobals(earlyOut, symbolFor);
    }
    if (functionPrototype) {
      earlyOut = applyFunctionPrototypeToC(earlyOut, functionPrototype);
    }
    if (earlyOut === text) {
      return { text, addedLines: 0, bodyAddedLines: 0, rawSigLine: -1, outerSigLine: -1, hasUnprovenCallArgs };
    }
    const rawLinesArr = text.split('\n');
    const finalLinesArr = earlyOut.split('\n');
    const findSig = (arr) => findOuterFunctionSigInfo(arr)?.sigIdx ?? -1;
    const rawSigLine = findSig(rawLinesArr);
    const finalSigLine = findSig(finalLinesArr);
    const exactAdded = (rawSigLine >= 0 && finalSigLine >= 0) ? (finalSigLine - rawSigLine) : (finalLinesArr.length - rawLinesArr.length);
    const bodyAdded = (rawSigLine >= 0 && finalSigLine >= 0)
      ? ((finalLinesArr.length - finalSigLine) - (rawLinesArr.length - rawSigLine))
      : 0;
    return { text: earlyOut, lines: finalLinesArr, addedLines: exactAdded, bodyAddedLines: bodyAdded, rawSigLine, outerSigLine: finalSigLine, hasUnprovenCallArgs };
  }

  // Inject any missing local reg declarations inside function body `{`
  const isLocalVarDeclared = (code, regName) =>
    new RegExp(`(?:^|\\n)[ \\t]+(?!(?:return|goto|case|else|do|sizeof)\\b)(?:[A-Za-z_][A-Za-z0-9_* \\t]*?)\\b${regName}\\b\\s*(?:=|;|,|\\[)`).test(code);
  const missingLocals = [];
  for (const r of extraRegs) {
    if (r.startsWith('x')) {
      if (!isLocalVarDeclared(out, r)) { const rIdx = Number(r.slice(1)); const hasParam = Number.isInteger(rIdx) && out.includes(`uint64 a${rIdx + 1}`); missingLocals.push(`    uint64 ${r} = ${hasParam ? `a${rIdx + 1}` : '0'};`); }
    } else if (r.startsWith('d')) {
      if (!isLocalVarDeclared(out, r)) {
        const dIdx = Number(r.slice(1));
        const fpSigM = out.match(/^(?:void|int|uint64|float|double)\s+[A-Za-z_][A-Za-z0-9_]*\(([^)]*)\)\n\{/m);
        let fpInit = '0.0';
        if (Number.isInteger(dIdx) && fpSigM) {
          const fpParams = fpSigM[1].split(',').map((s) => s.trim()).filter((s) => /^(?:double|float)\s+/.test(s));
          if (dIdx >= 0 && dIdx < fpParams.length) {
            const pName = extractCParamName(fpParams[dIdx]);
            if (pName) fpInit = pName;
          }
        }
        missingLocals.push(`    double ${r} = ${fpInit};`);
      }
    }
  }
  if (missingLocals.length > 0) {
    const braceM = /\)(?:\s*\/\/[^\n]*)?\n\{\n/.exec(out);
    if (braceM) {
      const insertAt = braceM.index + braceM[0].length;
      out = out.slice(0, insertAt) + missingLocals.join('\n') + '\n' + out.slice(insertAt);
    }
  }

  // Inject any missing typedefs
  const extraTypedefs = [];
  if (needUintptr && !out.includes('typedef __UINTPTR_TYPE__ uintptr_t;')) extraTypedefs.push('typedef __UINTPTR_TYPE__ uintptr_t;');
  if (needInt64 && !out.includes('typedef __INT64_TYPE__ int64_t;')) extraTypedefs.push('typedef __INT64_TYPE__ int64_t;');
  if (needUint8 && !out.includes('typedef __UINT8_TYPE__ uint8_t;')) extraTypedefs.push('typedef __UINT8_TYPE__ uint8_t;');

  // Infer `const char *a1` for single-param `int fn(uint64 a1)` passing initial x0 (directly or via stack spill) to `strlen`
  const singleStrSigM = out.match(/^int ([A-Za-z_][A-Za-z0-9_]*)\(uint64 a1\)\n\{/m);
  if (singleStrSigM && out.includes('strlen((const char *)(uintptr_t)x0)') && out.includes('    uint64 x0 = a1;')) {
    const bodyStart = out.indexOf(singleStrSigM[0]) + singleStrSigM[0].length;
    const strlenPos = out.indexOf('strlen((const char *)(uintptr_t)x0)', bodyStart);
    const lineStart = out.lastIndexOf('\n', strlenPos);
    const beforeStrlen = out.slice(bodyStart, lineStart > bodyStart ? lineStart : bodyStart);
    let isStrArg = !/^    x0 = /m.test(beforeStrlen);
    if (!isStrArg) {
      const firstWriteIdx = beforeStrlen.search(/^    x0 = /m);
      const beforeFirstWrite = firstWriteIdx >= 0 ? beforeStrlen.slice(0, firstWriteIdx) : beforeStrlen;
      const spillM = beforeFirstWrite.match(/^    \*\(uint64 \*\)\(\(uintptr_t\)\(sp\) \+ (\d+)\) = x0;$/m);
      if (spillM) {
        const slotOff = spillM[1];
        const prevLine = beforeStrlen.trimEnd().split('\n').pop() || '';
        if (prevLine === `    x0 = *(uint64 *)((uintptr_t)(sp) + ${slotOff});`) {
          isStrArg = true;
        }
      }
    }
    if (isStrArg) {
      out = out.replace(singleStrSigM[0], `int ${singleStrSigM[1]}(const char *a1)\n{`);
      out = out.replace('    uint64 x0 = a1;', '    uint64 x0 = (uint64)(uintptr_t)a1;');
      needUintptr = true;
      changed = true;
    }
  }

  if (/\b(?:floor|ceil|trunc|round|sqrt|fabs|rint)\s*\(/.test(out)) {
    headers.add('<math.h>');
  }
  if (inlinedHelpers.length > 0) {
    headers.add('<stdint.h>');
  }
  const hdrLines = [];
  if (headers.has('<string.h>')) hdrLines.push('#define _GNU_SOURCE');
  hdrLines.push('#if defined(__GNUC__) && !defined(__clang__)');
  hdrLines.push('#pragma GCC optimize("no-strict-aliasing")');
  hdrLines.push('#endif');
  for (const h of [...headers].sort()) hdrLines.push(`#include ${h}`);
  for (const td of extraTypedefs) hdrLines.push(td);
  if (extraProtos.size > 0 && !extraTypedefs.includes('typedef __UINT64_TYPE__ uint64;') && !hdrLines.includes('typedef __UINT64_TYPE__ uint64;')) {
    const hasUint64Proto = [...extraProtos].some((pr) => /\buint64\b/.test(pr));
    if (hasUint64Proto) {
      // Remove duplicate typedef __UINT64_TYPE__ uint64; from body if present, or emit guard-safe typedef before protos
      out = out.replace(/^typedef __UINT64_TYPE__ uint64;\n/m, '');
      hdrLines.push('typedef __UINT64_TYPE__ uint64;');
    }
  }
  for (const pr of extraProtos) {
    if (!out.includes(pr)) hdrLines.push(pr);
  }
  const prefix = hdrLines.length > 0 ? `${hdrLines.join('\n')}\n` : '';
  if (inlinedHelpers.length > 0) {
    const rewrittenHelperDefs = inlinedHelpers.map((entry) => {
      let body = entry.def;
      const neededHelperRegs = new Set();
      for (const target of inlinedHelpers) {
        const rw = rewriteHelperCalls(body, entry.hRet, target);
        body = rw.code;
        if (rw.matched) {
          for (const r of target.callRegs) neededHelperRegs.add(r);
          if (target.hRet === 'float' || target.hRet === 'double') neededHelperRegs.add('d0');
        }
      }
      if (neededHelperRegs.size > 0) {
        const hMissingLocals = [];
        for (const r of neededHelperRegs) {
          if (r.startsWith('x')) {
            if (!isLocalVarDeclared(body, r)) {
              const rIdx = Number(r.slice(1));
              const hasParam = Number.isInteger(rIdx) && body.includes(`uint64 a${rIdx + 1}`);
              hMissingLocals.push(`    uint64 ${r} = ${hasParam ? `a${rIdx + 1}` : '0'};`);
            }
          } else if (r.startsWith('d')) {
            if (!isLocalVarDeclared(body, r)) {
              hMissingLocals.push(`    double ${r} = 0.0;`);
            }
          }
        }
        if (hMissingLocals.length > 0) {
          const braceIdx = body.indexOf(')\n{\n');
          if (braceIdx >= 0) {
            body = body.slice(0, braceIdx + 4) + hMissingLocals.join('\n') + '\n' + body.slice(braceIdx + 4);
          }
        }
      }
      return body;
    });
    const forwardProtos = inlinedHelpers
      .map((h) => `static ${h.hRet} sub_${h.hex}(${h.hParamsStr || 'void'});`)
      .join('\n');
    const liftedGlobalsStr = helperGlobals.length > 0
      ? `${helperGlobals.map((g) => g.line).join('\n')}\n`
      : '';
    let hBlock = `${liftedGlobalsStr}${forwardProtos}\n\n${rewrittenHelperDefs.join('\n\n')}\n\n`;
    for (const h of inlinedHelpers) {
      out = out.replaceAll(`uint64 sub_${h.hex} (__HEX_ANY_ARGS);\n`, '');
    }
    if (hBlock.includes('uint128') && !out.includes('typedef unsigned __int128 uint128;')) {
      hBlock = `typedef unsigned __int128 uint128;\n${hBlock}`;
    }
    const outLinesForH = out.split('\n');
    const outSigForH = findOuterFunctionSigInfo(outLinesForH, rawName);
    if (outSigForH) {
      outLinesForH.splice(outSigForH.sigIdx, 0, hBlock.trimEnd());
      out = outLinesForH.join('\n');
    }
  }
  if (inlinedHelpers.length > 0 || out.includes('#ifndef __HEX_') || out.includes('__hex_u32_to_f32') || out.includes('static inline ')) {
    out = dedupeHexPreambleBlocks(out, { preserveFpBitcasts: inlinedHelpers.length > 0 });
  }
  let finalText = prefix + out;
  if (allowGeneralObjcWasm && (rawName.startsWith('-[') || rawName.startsWith('+['))) {
    finalText = formatGeneralObjcOutput(finalText, rawName, preserveCustomObjcName);
    finalText = resolveObjcIvarGlobals(finalText, symbolFor);
  }
  if (functionPrototype) {
    finalText = applyFunctionPrototypeToC(finalText, functionPrototype);
  }
  const rawLinesArr = text.split('\n');
  if (elfInfoShared?.dataSyms?.size > 0 && finalText.includes('global_')) {
    const globMatches = [...new Set([...finalText.matchAll(/\bglobal_([0-9A-Fa-f]+)\b/g)].map((m) => m[1]))];
    const usedSyms = new Set();
    for (const hex of globMatches) {
      let addr;
      try { addr = BigInt(`0x${hex}`); } catch { continue; }
      const symName = elfInfoShared.dataSyms.get(addr);
      if (!symName || usedSyms.has(symName)) continue;
      // Skip string literal #defines (already inlined) and extern symbols
      if (new RegExp(`^#define\\s+global_${hex}\\s+\\("`, 'm').test(finalText)) continue;
      // Only rename globals that have a self-contained static or #define declaration in this unit
      const hasLocalDecl = new RegExp(`^(?:static\\s+[^;]*\\bglobal_${hex}\\b|#define\\s+global_${hex}\\s+\\(?[^\n]*__hex_global_)`, 'm').test(finalText);
      if (!hasLocalDecl) continue;
      // Avoid collision with any existing identifier in finalText
      if (new RegExp(`\\b${symName}\\b`).test(finalText)) continue;
      usedSyms.add(symName);
      finalText = finalText.replace(new RegExp(`\\bglobal_${hex}\\b`, 'g'), symName);
    }
  }
  const finalLinesArr = finalText.split('\n');
  const rawSigInfo = findOuterFunctionSigInfo(rawLinesArr, rawName);
  const finalSigInfo = findOuterFunctionSigInfo(finalLinesArr, functionPrototype?.name || rawName);
  const rawSigLine = rawSigInfo ? rawSigInfo.sigIdx : -1;
  const finalSigLine = finalSigInfo ? finalSigInfo.sigIdx : -1;
  const exactAdded = (rawSigLine >= 0 && finalSigLine >= 0) ? (finalSigLine - rawSigLine) : hdrLines.length;
  const bodyAdded = (rawSigLine >= 0 && finalSigLine >= 0)
    ? ((finalLinesArr.length - finalSigLine) - (rawLinesArr.length - rawSigLine))
    : 0;
  const rawBodyStartLine = rawSigInfo ? rawSigInfo.bodyStartIdx : -1;
  return { text: finalText, lines: finalLinesArr, addedLines: exactAdded, bodyAddedLines: bodyAdded, rawSigLine, rawBodyStartLine, outerSigLine: finalSigLine, hasUnprovenCallArgs };
}


function parseAddressBigIntForUserCtx(raw) {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : null;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return null;
    try {
      const v = /^0x/i.test(t) ? BigInt(t) : (/^[0-9]+$/.test(t) ? BigInt(t) : (/^[0-9a-f]+$/i.test(t) ? BigInt('0x' + t) : null));
      return v != null && v >= 0n ? v : null;
    } catch { return null; }
  }
  return null;
}

function writeUtf8ToScratch(ex, str) {
  if (!str) return { ptr: 0, len: 0 };
  str = String(str);
  // ASCII identifiers fit exactly. Keep the same exact allocation for
  // multibyte comments and names when the shared lease is nearly full.
  const bytes = /[^\x00-\x7f]/.test(str) ? textEncoder.encode(str) : null;
  const len = bytes?.length ?? str.length;
  const ptr = allocEngineScratch(ex, len + 1);
  if (!ptr) return null;
  const view = new Uint8Array(ex.memory.buffer, ptr, len + 1);
  if (bytes) view.set(bytes);
  else textEncoder.encodeInto(str, view);
  view[len] = 0;
  return { ptr, len };
}

// REG-WASM-DECOMPILE-CLEANUP: a decompile trap used to run user-context
// reset / rodata clear before the trap handler; a second exception then hid
// the first. Skip retired exports, report cleanup separately, and do not
// consume output when the live engine could not clear its temporary state.
// Test: tests/wasm-loader-dedup-and-async.test.mjs.
function tryDecompileCleanup(ex, domain, method, reason) {
  if (isRetiredEngine(ex)) return false;
  try {
    const cleanup = ex[method];
    if (typeof cleanup === 'function') cleanup.call(ex);
    return true;
  } catch (error) {
    recordBridgeFailure(ex, `${domain}:${reason}`, error);
    return false;
  }
}

// #10090 and PR #10186 review 5057985915 (wasm-first-migration.test.mjs).
// Check scope before either renderer sees the evidence. The manual overlay
// also understands x86 rdi/rsi as a1/a2, which would rename unrelated inputs.
function scopedArm64ReceiverIndex(cxx, addr) {
  if (!cxx || typeof cxx !== 'object') return null;
  if ('functionAddress' in cxx && parseAddressBigIntForUserCtx(cxx.functionAddress) !== addr) return null;
  const rec = cxx.receiver;
  if (rec && typeof rec === 'object') {
    if (parseAddressBigIntForUserCtx(rec.functionAddress) !== addr
        || (rec.receiverRole != null && rec.receiverRole !== 'this')
        || (rec.completeness != null && rec.completeness !== 'complete') || rec.uncertainty) return null;
  }

  const binding = rec?.abiBinding;
  if (binding != null) {
    const { architecture, register, argumentIndex } = binding;
    if (architecture != null && !['arm64', 'aarch64', 'arm64e', 'arm64_32'].includes(architecture)) return null;
    if (typeof register !== 'string') return null;
    if (argumentIndex != null && (!Number.isInteger(argumentIndex) || argumentIndex < 0 || argumentIndex > 7 ||
        register.trim().toLowerCase() !== `x${argumentIndex}`)) return null;
  }

  // A class-only hint defaults to X0. A stored record must name a
  // register and all supplied spellings must describe the same one.
  let index = null;
  const shorthand = typeof rec === 'object' ? null : rec;
  for (const raw of [shorthand, binding?.register, rec?.register, rec?.reg, cxx.receiverReg]) {
    if (raw == null) continue;
    if (typeof raw !== 'string') return null;
    const reg = raw.trim().toLowerCase();
    const next = /^x(?:[0-7]|20)$/.test(reg) ? Number(reg.slice(1))
      : /^a[1-8]$/.test(reg) ? Number(reg[1]) - 1 : null;
    if (next == null || (index != null && next !== index)) return null;
    index = next;
  }
  return rec == null && index == null ? 0 : index;
}

export function scopedArm64CxxEvidence(cxx, addr) {
  return scopedArm64ReceiverIndex(cxx, addr) == null ? null : cxx;
}

// PR #10186 (wasm-first-migration.test.mjs): sizeBytes: 8 on a 4-byte
// load must reach the native width guard. Conflicting aliases or coerced
// offsets such as [16] cannot establish a layout in either input format.
export function arm64FieldSize(field) {
  const size = field.size ?? field.bytes ?? field.sizeBytes ?? 0;
  if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff) return null;
  return [field.size, field.bytes, field.sizeBytes].every(v => v == null || v === size) ? size : null;
}

export function arm64FieldOffset(field, key = null) {
  let offset = null;
  for (const raw of [field.offset, field.off, field.offsetBytes, field.byteOffset, key]) {
    if (raw == null) continue;
    if (typeof raw !== 'number' && typeof raw !== 'bigint' &&
        !(typeof raw === 'string' && /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(raw.trim()))) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff || (offset != null && offset !== n)) return null;
    offset = n;
  }
  return offset;
}

// The previous generated engine rejects the empty UCT1 batch with
// HEX_ERR_INVALID_ARG. Probe once for manual overlays only, after reset.
// A rejected nonempty packet must never retry scalar binding (#10195,
// tests/decompiler/wasm-first-migration.test.mjs).
const typeBatchSupport = new WeakMap();
function supportsTypeBatch(ex) {
  const known = typeBatchSupport.get(ex);
  if (known !== undefined) return known;
  if (typeof ex.hex_engine_user_ctx_bind_var_struct !== 'function') return false;
  const ptr = allocEngineScratch(ex, 4);
  if (!ptr) return true; // Exhaustion is not evidence of an old engine.
  new Uint32Array(ex.memory.buffer, ptr, 1)[0] = 0;
  const supported = ex.hex_engine_user_ctx_bind_var_struct(0, 0x31544355, ptr, 4) !== HEX_ERR_INVALID_ARG;
  typeBatchSupport.set(ex, supported);
  return supported;
}

export function isObjcMethodSymbol(name) {
  return !/[\r\n\0]/.test(name)
    && /^[-+]\[[A-Za-z_$][A-Za-z0-9_$.]*(?:\([A-Za-z_$][A-Za-z0-9_$]*\))?\s+[A-Za-z_$][A-Za-z0-9_$:]*\]$/.test(name);
}

const hasBalancedAngles = (s) => {
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '<') depth += 1;
    else if (s[i] === '>') {
      if (depth === 0) return false;
      depth -= 1;
    }
  }
  return depth === 0;
};
const sanitizeCxxSymbol = (raw) => {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  if (!t || /[\r\n\0;{}]/.test(t) || t.includes('/*') || t.includes('*/') || t.includes('//')) return '';
  return /^[A-Za-z_$~][A-Za-z0-9_$:<>~]*$/.test(t) && hasBalancedAngles(t) ? t : '';
};
const sanitizeSymbol = (raw) => {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  if (!t || /[\r\n\0;{}]/.test(t) || t.includes('/*') || t.includes('*/') || t.includes('//')) return '';
  if (isObjcMethodSymbol(t)) return t;
  return /^[A-Za-z_$~][A-Za-z0-9_$:<>~]*$/.test(t) && hasBalancedAngles(t) ? t : '';
};

// Generated artifacts can lag a source PR. Query the optional native wire
// action on an already reset context, and never retry a rejected nonempty
// declaration batch. The older runtime continues its old inference path.
const integerFormalSupport = new WeakMap();
function supportsIntegerFormals(ex) {
  const known = integerFormalSupport.get(ex);
  if (known !== undefined) return known;
  if (typeof ex.hex_engine_user_ctx_bind_var_struct !== 'function') return false;
  const ptr = allocEngineScratch(ex, 24);
  if (!ptr) return false;
  new Uint32Array(ex.memory.buffer, ptr, 6).set([0, 4, 0, 0, 0xffffffff, 0]);
  const supported = ex.hex_engine_user_ctx_bind_var_struct(0, 0x31544355, ptr, 24) === HEX_OK;
  integerFormalSupport.set(ex, supported);
  return supported;
}

// Normal interactive WASM and translation-unit queries may run without the
// strict autoWasm flag. Give verified source declarations their own minimal
// native context only when no existing manual edit or special overlay is active.
function manualIntegerFormalsAllowed(overlay) {
  if (!overlay) return true;
  if (overlay.cxxEvidence || overlay.objcMethod || overlay.beginner === true) return false;
  const notes = overlay.notes;
  if (notes == null) return true;
  if (typeof notes !== 'object' ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(notes))) return false;
  return Object.entries(notes).every(([key, value]) =>
    ['names','comments','types','vars','structs'].includes(key) &&
    (value == null || (value instanceof Map && value.size === 0) ||
      (Array.isArray(value) && value.length === 0) ||
      (typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value)) &&
       Object.keys(value).length === 0)));
}

function syncUserContextToWasm(ex, userOverlayOpts, baseAddr, domain, autoWasm) {
  if (!userOverlayOpts || typeof userOverlayOpts !== 'object') {
    return { active: false, synced: true, dirty: false, namedAddrs: new Set() };
  }
  const hasAnyOpts = Boolean(
    ((autoWasm || Array.isArray(userOverlayOpts.integerFormals)) && userOverlayOpts.functionPrototype?.returnType)
    || userOverlayOpts.objcMethod != null
    || userOverlayOpts.objcSyntax === 'c'
    || userOverlayOpts.beginner === true
    || (userOverlayOpts.cxxEvidence && typeof userOverlayOpts.cxxEvidence === 'object')
    || (userOverlayOpts.notes && typeof userOverlayOpts.notes === 'object'),
  );
  if (!hasAnyOpts) return { active: false, synced: true, dirty: false, namedAddrs: new Set() };
  if (typeof ex.hex_engine_user_ctx_reset !== 'function') {
    return { active: true, synced: false, dirty: false, namedAddrs: new Set() };
  }

  ex.hex_engine_user_ctx_reset();
  try {
  const explicitFormals = Array.isArray(userOverlayOpts.integerFormals) &&
    supportsIntegerFormals(ex) ? userOverlayOpts.integerFormals : null;
  // On old generated engines, historical manual rendering remains unchanged.
  if (!autoWasm && userOverlayOpts.integerFormals && !explicitFormals)
    return { active: false, synced: true, dirty: false, namedAddrs: new Set() };
  let ok = true;
  let anySet = false;
  let needsFallback = false;
  const namedAddrs = new Set();
  const addrBig = typeof baseAddr === 'bigint' ? baseAddr : BigInt(baseAddr || 0);
  const addrFallbackKey = addrBig <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(addrBig)
    : `0x${addrBig.toString(16)}`;

  const sanitizeIdent = (raw) => {
    if (typeof raw !== 'string') return '';
    const t = raw.trim();
    if (!t || /[\r\n\0]/.test(t) || t.includes('/*') || t.includes('*/') || t.includes('//')) return '';
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(t) ? t : '';
  };
  const sanitizeType = (raw) => {
    if (typeof raw !== 'string') return '';
    const t = raw.trim();
    if (!t || !/^[A-Za-z_$]/.test(t) || !/^[A-Za-z0-9_$:*&<>, \t]+$/.test(t)) return '';
    let depth = 0;
    for (let i = 0; i < t.length; i += 1) {
      const ch = t[i];
      if (ch === '<') depth += 1;
      else if (ch === '>') {
        if (depth === 0) return '';
        depth -= 1;
      } else if (ch === ',' && depth === 0) {
        return '';
      }
    }
    return depth === 0 ? t : '';
  };
  const sanitizeComment = (raw) => {
    if (typeof raw !== 'string') return '';
    return raw.replace(/\0/g, '').replace(/[\r\n]+/g, ' ').trim();
  };

  let flags = 0;
  if (userOverlayOpts.objcSyntax === 'c') flags |= 1;
  if (userOverlayOpts.beginner === true) flags |= 2;
  const arm64 = domain === 'decompile';
  // #10212: verified explicit GP arguments occupy X2..X7. Do not use
  // a selector's colon count for this (decompile-engine-field.test.mjs).
  const method = arm64 && !userOverlayOpts.functionPrototype ? userOverlayOpts.objcMethod : null;
  if (Number.isInteger(method?.gpArgs) && method.gpArgs > 0 && method.gpArgs <= 6)
    flags |= method.gpArgs << 16;
  // #10212 (decompile-engine-field): a local rename routes v16@0:8
  // through the generic context. Zero known GP slots alone cannot prove it.
  if (method?.voidReceiver && method.returnType === 'void' && method.gpArgs === 0) flags |= 1 << 19;
  const evidence = userOverlayOpts.cxxEvidence;
  const receiverIndex = arm64 ? scopedArm64ReceiverIndex(evidence, addrBig) : null;
  const cxx = arm64 ? (receiverIndex == null ? null : evidence)
    : (evidence && typeof evidence === 'object' ? evidence : null);
  const rawCxxClass = typeof cxx?.className === 'string' && cxx.className.trim()
    ? cxx.className.trim()
    : (typeof cxx?.receiver?.className === 'string' && cxx.receiver.className.trim()
      ? cxx.receiver.className.trim()
      : (typeof cxx?.receiver?.typeName === 'string' && cxx.receiver.typeName.trim() ? cxx.receiver.typeName.trim() : ''));
  const cxxClass = sanitizeCxxSymbol(rawCxxClass);
  const rawCxxRecvReg = typeof cxx?.receiver === 'string'
    ? cxx.receiver
    : (cxx?.receiver?.abiBinding?.register || cxx?.receiver?.register || cxx?.receiver?.reg || cxx?.receiverReg || '');
  const cxxReceiverReg = String(rawCxxRecvReg).trim().toLowerCase();
  if (arm64 && cxxClass) {
    // UserDecompileContext::is_arm64_receiver consumes the raw X register
    // in flags[12:8]. Never bind every receiver to the legacy a1 aliases.
    flags |= 4 | (receiverIndex << 8);
  } else if (cxxReceiverReg && !['a1', 'x0'].includes(cxxReceiverReg)) {
    needsFallback = true;
  }
  const hasNonEmptyArrayFields = Array.isArray(cxx?.fields) && cxx.fields.length > 0;
  const hasNonEmptyArrayMembers = Array.isArray(cxx?.members) && cxx.members.length > 0;
  const hasNonArrayFields = cxx?.fields != null && !Array.isArray(cxx.fields);
  const hasNonArrayMembers = cxx?.members != null && !Array.isArray(cxx.members);
  if (cxx && !cxxClass && (cxx.receiver || cxxReceiverReg || hasNonEmptyArrayMembers || hasNonEmptyArrayFields || hasNonArrayMembers || hasNonArrayFields)) {
    needsFallback = true;
  }
  if (cxx && (hasNonArrayMembers || (hasNonArrayFields && !hasNonEmptyArrayMembers))) {
    needsFallback = true;
  }
  if (flags !== 0 || cxxClass) {
    const clsBuf = cxxClass ? writeUtf8ToScratch(ex, cxxClass) : { ptr: 0, len: 0 };
    if (!clsBuf) return { active: true, synced: false, dirty: true, namedAddrs: new Set() };
    if (ex.hex_engine_user_ctx_set_flags(flags, clsBuf.ptr, clsBuf.len) !== HEX_OK) ok = false;
    anySet = true;
  }

  const notes = userOverlayOpts.notes && typeof userOverlayOpts.notes === 'object' ? userOverlayOpts.notes : null;
  let funcNameOverride = '';
  // #10212: a verified v16@0:8 tail must still evaluate the call (decompile-engine-field).
  let retTypeOverride = ((autoWasm || explicitFormals) && sanitizeType(userOverlayOpts.functionPrototype?.returnType)) ||
    // REG-OBJC-BOOL-FORWARD (decompile-engine-field): B40@0:8@16@24@32
    // establishes the IMP's GP result even when its tail target is dynamic.
    (method?.returnType === 'id' || method?.returnType === 'void' || method?.returnType === 'bool' ? method.returnType : '');
  const typeRows = autoWasm || explicitFormals || (!notes && arm64) || supportsTypeBatch(ex) ? [] : null;
  if (arm64 && explicitFormals) {
    explicitFormals.forEach((kind, i) => typeRows.push([4, '', '', i, kind]));
    anySet = true;
  }
  const syncedTypePairs = typeRows ? null : [];
  const explicitlyBoundVars = typeRows ? null : new Set();
  const renamedVars = typeRows ? null : new Set();
  const paramSlotAliases = typeRows ? null : {
    a1: ['x0', 'rdi', 'rcx'],
    a2: ['x1', 'rsi', 'rdx'],
    a3: ['x2', 'rdx', 'r8'],
    a4: ['x3', 'rcx', 'r9'],
    swift_self: ['x20'],
    swift_error: ['x21'],
    swift_async: ['x22'],
  };
  const receiverRenameSlots = arm64 || typeRows ? [] : ['a1', ...paramSlotAliases.a1];
  const receiverBindSlots = arm64 || typeRows ? [] : ['a1', 'this', ...paramSlotAliases.a1];

  if (notes) {
    if (notes.names != null && !(notes.names instanceof Map)) needsFallback = true;
    if (notes.comments != null && !(notes.comments instanceof Map)) needsFallback = true;
    if (notes.vars != null && !(notes.vars instanceof Map)) needsFallback = true;
    const plainTypes = arm64 && notes.types && typeof notes.types === 'object'
      && [null, Object.prototype].includes(Object.getPrototypeOf(notes.types));
    if (notes.types != null && !(notes.types instanceof Map) && !plainTypes) needsFallback = true;

    if (typeof notes.nameOf === 'function') {
      try {
        const n = sanitizeSymbol(notes.nameOf(addrBig) ?? notes.nameOf(addrFallbackKey));
        if (n) funcNameOverride = n;
      } catch { recordFallback('hex-engine-bridge:note_function_name'); }
    }
    if (notes.names instanceof Map) {
      for (const [k, v] of notes.names.entries()) {
        const ka = parseAddressBigIntForUserCtx(k);
        const cleanName = sanitizeSymbol(v);
        if (ka != null && cleanName) {
          if (ka === addrBig && !funcNameOverride) {
            funcNameOverride = cleanName;
          }
          const nb = writeUtf8ToScratch(ex, cleanName);
          if (!nb || ex.hex_engine_user_ctx_add_name(ka, nb.ptr, nb.len) !== HEX_OK) ok = false;
          else namedAddrs.add(ka);
          anySet = true;
        }
      }
    }
    if (typeof notes.typeOf === 'function') {
      try {
        const rt = sanitizeType(notes.typeOf(addrBig, 'ret') ?? notes.typeOf(addrFallbackKey, 'ret'));
        if (rt) retTypeOverride = rt;
      } catch { recordFallback('hex-engine-bridge:note_return_type'); }
    }
    if (notes.types instanceof Map || plainTypes) {
      const addrKeys = new Set([String(addrBig), `0x${addrBig.toString(16)}`, addrBig.toString(16)]);
      const entries = plainTypes ? Object.entries(notes.types) : notes.types.entries();
      for (const [k, v] of entries) {
        if (typeof v !== 'string' || !v.trim()) continue;
        const ks = String(k);
        const colon = ks.indexOf(':');
        if (colon <= 0 && !plainTypes) {
          needsFallback = true;
          continue;
        }
        const prefix = colon < 0 ? String(addrBig) : ks.slice(0, colon).toLowerCase();
        const slot = ks.slice(colon + 1).trim();
        if (addrKeys.has(prefix) || parseAddressBigIntForUserCtx(prefix) === addrBig) {
          const cleanType = sanitizeType(v);
          if (!cleanType) continue;
          if (slot === 'ret' || slot === 'return') {
            retTypeOverride = cleanType;
          } else {
            const cleanSlot = sanitizeIdent(slot);
            if (!cleanSlot) continue;
            if (typeRows) {
              if (typeRows.length >= 256) { ok = false; break; }
              typeRows.push([1, cleanSlot, cleanType]);
              anySet = true;
              continue;
            }
            const sb = writeUtf8ToScratch(ex, cleanSlot);
            const tb = writeUtf8ToScratch(ex, cleanType);
            if (!sb || !tb || ex.hex_engine_user_ctx_add_var_type(sb.ptr, sb.len, tb.ptr, tb.len) !== HEX_OK) ok = false;
            syncedTypePairs.push([cleanSlot, cleanType]);
            anySet = true;
          }
        }
      }
    }
    if (notes.vars instanceof Map) {
      for (const [k, v] of notes.vars.entries()) {
        if (typeof v !== 'string' || !v.trim()) continue;
        const ks = String(k);
        const colon = ks.indexOf(':');
        if (colon <= 0) {
          needsFallback = true;
          continue;
        }
        const prefix = ks.slice(0, colon);
        const reg = ks.slice(colon + 1).trim();
        if (parseAddressBigIntForUserCtx(prefix) === addrBig && reg) {
          const cleanReg = sanitizeIdent(reg);
          const cleanNew = sanitizeIdent(v);
          if (!cleanReg || !cleanNew) continue;
          const ob = writeUtf8ToScratch(ex, cleanReg);
          const nb = writeUtf8ToScratch(ex, cleanNew);
          if (!ob || !nb || ex.hex_engine_user_ctx_add_var_rename(ob.ptr, ob.len, nb.ptr, nb.len) !== HEX_OK) ok = false;
          if (!typeRows) renamedVars.add(cleanReg);
          anySet = true;
        }
      }
    }
    if (typeof notes.varName === 'function' && !(notes.vars instanceof Map)) {
      needsFallback = true;
    }
    if (typeof notes.typeOf === 'function' && !(notes.types instanceof Map)) {
      needsFallback = true;
    }
    if (Array.isArray(notes.structs)) {
      const structNames = typeRows ? null : new Set();
      structures: for (const st of notes.structs) {
        if (!st || typeof st.name !== 'string' || !st.name.trim()) continue;
        if (st.members != null && (!Array.isArray(st.members) || st.members.length > 0)) {
          needsFallback = true;
          continue;
        }
        if (!Array.isArray(st.fields)) continue;
        let sb;
        if (typeRows) {
          if (typeRows.length >= 16384) { ok = false; break; }
          typeRows.push([2, st.name, '']);
        } else {
          const sname = st.name
            .replace(/\b(?:const|volatile|restrict|struct|class|union)\b/g, '')
            .replace(/\*+/g, '')
            .trim();
          if (!sname) continue;
          structNames.add(sname);
          sb = writeUtf8ToScratch(ex, sname);
          if (!sb) {
            ok = false;
            continue;
          }
        }
        for (const f of st.fields) {
          if (!f) continue;
          if (typeRows && typeRows.length >= 16384) { ok = false; break structures; }
          if (f.offsetBytes != null || f.byteOffset != null || f.fieldName != null || f.label != null) {
            // Empty normalized declarations ignore even unsupported fields.
            if (typeRows) typeRows.push([3, '', '']);
            else needsFallback = true;
            continue;
          }
          const cleanFieldName = sanitizeIdent(f.name);
          if (!cleanFieldName) continue;
          const rawOff = f.offset ?? f.off;
          if (rawOff == null) continue;
          const off = arm64 ? arm64FieldOffset(f) : Number(rawOff);
          if (!Number.isSafeInteger(off) || off < 0) continue;
          if (off > 0xFFFFFFFF) {
            if (typeRows) typeRows.push([3, '', '']);
            else needsFallback = true;
            continue;
          }
          // PR #10186 review 5057967511: an int32_t field without a size
          // is valid for LDR W0. Send absence through to the native matcher
          // just like cxxEvidence (wasm-first-migration.test.mjs).
          const ftype = sanitizeType(f.type) || (arm64 ? '' : 'uint64');
          const fsize = arm64 ? arm64FieldSize(f) : Number(f.size ?? f.bytes ?? 8) >>> 0;
          if (!Number.isSafeInteger(fsize) || fsize < 0 || fsize > 0xffffffff) continue;
          if (typeRows) {
            typeRows.push([3, cleanFieldName, ftype, off, fsize]);
            anySet = true;
            continue;
          }
          const fb = writeUtf8ToScratch(ex, cleanFieldName);
          const tb = writeUtf8ToScratch(ex, ftype);
          if (!fb || !tb || ex.hex_engine_user_ctx_add_struct_field(sb.ptr, sb.len, off >>> 0, fb.ptr, fb.len, tb.ptr, tb.len, fsize) !== HEX_OK) ok = false;
          anySet = true;
        }
      }
      if (!typeRows && structNames.size > 0 && syncedTypePairs.length > 0) {
        const bindIfStruct = (varName, typeStr) => {
          const clean = String(typeStr || '')
            .replace(/\b(?:const|volatile|restrict|struct|class|union)\b/g, '')
            .replace(/\*/g, '')
            .trim();
          if (!structNames.has(clean)) return;
          const vb = writeUtf8ToScratch(ex, varName);
          const sb = writeUtf8ToScratch(ex, clean);
          if (!vb || !sb || ex.hex_engine_user_ctx_bind_var_struct(vb.ptr, vb.len, sb.ptr, sb.len) !== HEX_OK) ok = false;
          explicitlyBoundVars.add(varName);
        };
        for (const [slot, typeStr] of syncedTypePairs) {
          bindIfStruct(slot, typeStr);
        }
        for (const [slot, typeStr] of syncedTypePairs) {
          const aliases = paramSlotAliases[slot];
          if (!aliases) continue;
          for (const alias of aliases) {
            if (!explicitlyBoundVars.has(alias)) {
              bindIfStruct(alias, typeStr);
            }
          }
        }
      }
    }
    if (notes.comments instanceof Map) {
      for (const [k, v] of notes.comments.entries()) {
        const ka = parseAddressBigIntForUserCtx(k);
        const cleanComment = sanitizeComment(v);
        if (ka != null && cleanComment) {
          const cb = writeUtf8ToScratch(ex, cleanComment);
          if (!cb || ex.hex_engine_user_ctx_add_comment(ka, cb.ptr, cb.len) !== HEX_OK) ok = false;
          anySet = true;
        }
      }
    }
  }

  if (ok && typeRows && (typeRows.length || (!arm64 && cxxClass))) {
    const receiver = arm64 || !cxxClass ? 0 : (hasNonEmptyArrayMembers || hasNonEmptyArrayFields ? 2 : 1);
    ok = syncTypeBatch(ex, typeRows, receiver);
  }

  if (cxx && cxxClass) {
    for (const slotName of receiverRenameSlots) {
      if (renamedVars.has(slotName)) {
        needsFallback = true;
        break;
      }
    }
    const members = hasNonEmptyArrayMembers ? cxx.members : (hasNonEmptyArrayFields ? cxx.fields : null);
    if (members) {
      const sb = writeUtf8ToScratch(ex, cxxClass);
      if (!sb) {
        ok = false;
      } else {
        for (const f of members) {
          if (!f) continue;
          if (!arm64 && (f.offsetBytes != null || f.byteOffset != null || f.fieldName != null || f.label != null)) {
            needsFallback = true;
            continue;
          }
          const cleanFieldName = sanitizeIdent(f.name ?? f.fieldName ?? f.label);
          if (!cleanFieldName) continue;
          const rawOff = f.offset ?? f.off ?? f.offsetBytes ?? f.byteOffset;
          if (rawOff == null) continue;
          const off = arm64 ? arm64FieldOffset(f) : Number(rawOff);
          if (!Number.isSafeInteger(off) || off < 0) continue;
          if (off > 0xFFFFFFFF) {
            needsFallback = true;
            continue;
          }
          const ftype = sanitizeType(f.type) || (arm64 ? '' : 'uint64');
          // PR #10186 review 5057985909. Coercion could turn true into
          // a one-byte layout. Require the same integer as notes.structs.
          const size = arm64 ? arm64FieldSize(f) : 8;
          if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff) continue;
          const fb = writeUtf8ToScratch(ex, cleanFieldName);
          const tb = writeUtf8ToScratch(ex, ftype);
          if (!fb || !tb || ex.hex_engine_user_ctx_add_struct_field(sb.ptr, sb.len, off >>> 0, fb.ptr, fb.len, tb.ptr, tb.len, size) !== HEX_OK) ok = false;
          anySet = true;
        }
        for (const recvName of receiverBindSlots) {
          if (explicitlyBoundVars.has(recvName)) continue;
          const rb = writeUtf8ToScratch(ex, recvName);
          if (!rb || ex.hex_engine_user_ctx_bind_var_struct(rb.ptr, rb.len, sb.ptr, sb.len) !== HEX_OK) ok = false;
        }
      }
    }
  }

  if (funcNameOverride || retTypeOverride) {
    const fb = funcNameOverride ? writeUtf8ToScratch(ex, funcNameOverride) : { ptr: 0, len: 0 };
    const rb = retTypeOverride ? writeUtf8ToScratch(ex, retTypeOverride) : { ptr: 0, len: 0 };
    if (!fb || !rb || ex.hex_engine_user_ctx_set_func(fb.ptr, fb.len, rb.ptr, rb.len) !== HEX_OK) ok = false;
    anySet = true;
  }

  const hasOpaqueMethodProvider = Boolean(
    notes && (
      (typeof notes.nameOf === 'function' && !(notes.names instanceof Map))
      || (typeof notes.comment === 'function' && !(notes.comments instanceof Map))
      || (typeof notes.varName === 'function' && !(notes.vars instanceof Map))
      || (typeof notes.typeOf === 'function' && !(notes.types instanceof Map))
    ),
  );
  if (!ok || needsFallback || hasOpaqueMethodProvider) {
    ex.hex_engine_user_ctx_reset();
    return { active: anySet || needsFallback || hasOpaqueMethodProvider, synced: false, dirty: false, namedAddrs: new Set() };
  }
  return { active: anySet, synced: true, dirty: anySet, funcRenamed: Boolean(funcNameOverride), namedAddrs };
  } catch (err) {
    // The caller records and retires a setup trap before its own teardown.
    if (!isWasmTrapError(err)) {
      tryDecompileCleanup(ex, domain, 'hex_engine_user_ctx_reset', 'user_ctx_reset');
    }
    throw err;
  }
}

// UCT1 (user_context.cpp). No pseudocode or expanded aliases cross the
// boundary. Encode directly in the current scratch lease, without resetting
// the instruction, symbol or read-only data buffers already allocated there.
function syncTypeBatch(ex, rows, receiver) {
  if (typeof ex.hex_engine_user_ctx_bind_var_struct !== 'function') return false;
  let capacity = 4 + rows.length * 20;
  for (const [, name, type] of rows) capacity += 3 * (name.length + type.length);
  if (capacity > 8 * 1024 * 1024) return false;
  const ptr = allocEngineScratch(ex, capacity);
  if (!ptr) return false;
  const out = new Uint8Array(ex.memory.buffer, ptr, capacity);
  const view = new DataView(out.buffer, ptr, capacity);
  view.setUint32(0, receiver, true);
  let cursor = 4;
  for (const [kind, name, type, offset = 0, size = 0] of rows) {
    const header = cursor;
    cursor += 20;
    const n = textEncoder.encodeInto(name, out.subarray(cursor)).written;
    cursor += n;
    const t = textEncoder.encodeInto(type, out.subarray(cursor)).written;
    cursor += t;
    view.setUint32(header, kind, true);
    view.setUint32(header + 4, n, true);
    view.setUint32(header + 8, t, true);
    view.setUint32(header + 12, offset, true);
    view.setUint32(header + 16, size, true);
  }
  if (ex.hex_engine_user_ctx_bind_var_struct(0, 0x31544355, ptr, cursor) !== HEX_OK) return false;
  recordWasmCall('user_context_types');
  return true;
}

// REG-CALLEE-DISPLAY-MAP (wasm-first-migration): a branch in add(X0,X1)
// defeats the single-block summary. Borrow only bytes already read from
// the caller's linked text section. An object relocation, raw read callback
// or ambiguous virtual address cannot identify the code at a BL target.
function arm64DisplayText(file, sections, base, words) {
  if (!(file instanceof Uint8Array) || file.length < 32 || !Array.isArray(sections)) return null;
  const header = new DataView(file.buffer, file.byteOffset, file.length);
  if (header.getUint32(0, true) !== 0xfeedfacf || header.getUint32(4, true) !== 0x0100000c ||
      ![2, 6, 8].includes(header.getUint32(12, true))) return null;
  const regions = NORMALIZED_SECTIONS_CACHE.get(sections);
  const text = regions?.find(s => base >= s.start && base < s.end);
  if (!text || text.nobits || text.foff == null || text.foff < 0n ||
      text.start < 0n || text.end > (1n << 64n) || (base & 3n) ||
      (text.fsize != null && text.fsize < text.size) ||
      text.foff + text.size > BigInt(file.length) || base + BigInt(words.length * 4) > text.end ||
      regions.some(s => s !== text && s.start < text.end && s.end > text.start)) return null;
  const sec = text.source;
  if (sec.truncated || sec.nreloc || sec.writable || sec.write || sec.perms?.write ||
      (sec.exec !== true && sec.executable !== true && sec.perms?.execute !== true)) return null;
  const off = Number(text.foff + base - text.start);
  for (let i = 0; i < words.length; i++) {
    if (header.getUint32(off + i * 4, true) !== (words[i] >>> 0)) return null;
  }
  return text;
}

// REG-SSA-MAPPED-LAYOUT (wasm-first-migration): a linked BL into a
// five-load leaf needs bytes from the same immutable mapping as its caller.
// Require agreement between the section used by readBinaryBytesAt and the
// loader's file-backed RX range. The native engine decides the leaf's ABI.
function arm64ElfDisplayText(file, base, words) {
  if (!(file instanceof Uint8Array) || file.length < 64 || file.length > MAX_DISPLAY_ELF_BYTES ||
      file[0] !== 0x7f) return null;
  const header = new DataView(file.buffer, file.byteOffset, file.length);
  const type = header.getUint16(16, true);
  if ((type !== 2 && type !== 3) || header.getUint16(18, true) !== 183 ||
      file[6] !== 1 || header.getUint32(20, true) !== 1) return null;
  const elf = parseElf64SectionsAndSyms(file);
  // REG-ELF-PIE-SYMTAB (wasm-first-migration): GCC linked a PIE with
  // .text at 0x680 and a 0x8e8-byte .symtab at zero. Only SHF_ALLOC
  // can give a zero-based section runtime storage. Keep nonzero aliases
  // conservative because readBinaryBytesAt also considers those sections.
  const mapped = s => s.addr !== 0n || (s.flags & 2n) !== 0n;
  const text = elf?.secs.find(s => mapped(s) && s.addr <= base && base < s.addr + s.size);
  if (!text || text.type !== 1 || (text.flags & 7n) !== 6n) return null;
  const start = text.addr, end = start + text.size;
  if (end > (1n << 64n) || base + BigInt(words.length * 4) > end ||
      elf.secs.some(s => s !== text && mapped(s) && s.size && s.addr < end && s.addr + s.size > start)) return null;
  if (!elfCallerImageMatches(words, base, file, text)) return null;
  return { start, end, foff: text.offset };
}

// REG-CALLEE-DISPLAY-RANGES (wasm-first-migration): a CBZ beyond the
// 64-word leaf probe left the X1 read on entry unverified. Supply one
// 1024-word chunk per target, then batches requested by the native CFG
// analysis (up to 128 chunks / 512 KiB out of the 8 MiB scratch arena).
function mapArm64DisplayCode(ex, file, text, targets, leafBodies, wordsPtr, count, base) {
  if (!text || file.buffer === ex.memory.buffer) return;
  const mapped = new Set();
  const maxMapped = 128;
  const map = target => {
    if (mapped.has(target)) return true;
    if (mapped.size >= maxMapped) return false;
    if (target < text.start || target + 8n > text.end || (target & 3n)) return true;
    const size = Math.min(4096, Number(text.end - target)) & ~3;
    const ptr = allocEngineScratch(ex, size);
    if (!ptr) return false;
    const offset = file.byteOffset + Number(text.foff + target - text.start);
    new Uint8Array(ex.memory.buffer, ptr, size).set(new Uint8Array(file.buffer, offset, size));
    if (ex.hex_engine_callee_code_map(Number(target & 0xffffffffn), Number(target >> 32n),
      ptr, size / 4) !== HEX_OK) return false;
    mapped.add(target);
    return true;
  };
  for (const target of targets) if (!map(target)) return;
  if (typeof ex.hex_engine_callee_code_missing !== 'function') return;
  const capacity = 32;
  const out = allocEngineScratch(ex, capacity * 8);
  if (!out) return;
  for (let round = 0; round < 3 && mapped.size < maxMapped; ++round) {
    const n = ex.hex_engine_callee_code_missing(wordsPtr, count,
      Number(base & 0xffffffffn), Number(base >> 32n), out, capacity);
    if (!n || n > capacity) break;
    const requested = new DataView(ex.memory.buffer, out, n * 8);
    const addresses = Array.from({ length: n }, (_, i) => requested.getBigUint64(i * 8, true));
    let added = 0;
    for (const target of addresses) {
      // Respect exclusions and prototypes already handled by the leaf probe.
      if (leafBodies.has(target) || mapped.has(target)) continue;
      if (!map(target)) return;
      ++added;
    }
    if (!added) break;
  }
}

// REG-MACHO-DELETE-BIND (wasm-first-migration): copy bounded ranges only
// after the engine has located the stubs. Do not copy the whole image,
// retain views across scratch growth or run callbacks while pointers are live.
function machoDisplayInput(ex, file, wordsPtr, count, base) {
  // PR #10250, review 5089299737 (REG-MACHO-REQUIRED): the
  // automatic display path already validated this linked Mach-O.
  // A missing export is not a negative lookup in that image.
  for (const op of ['hex_engine_macho_display_ranges', 'hex_engine_decompile_arm64_macho_display',
                    'hex_engine_macho_selector_ranges']) {
    if (typeof ex[op] !== 'function') autoWasmRequired('decompile', op);
  }
  if (file.length > 0xffffffff || file.buffer === ex.memory.buffer) return null;
  const headBytes = Math.min(file.length, 65536);
  const head = allocEngineScratch(ex, headBytes);
  const selectors = ex.hex_engine_macho_selector_ranges;
  const plan = allocEngineScratch(ex, 33 * 8);
  if (!head || !plan) return null;
  new Uint8Array(ex.memory.buffer, head, headBytes).set(file.subarray(0, headBytes));
  const size = ex.hex_engine_macho_display_ranges(wordsPtr, count, base, head, file.length, plan);
  if (!(size > 0 && size <= 1024 * 1024)) return null;
  // REG-MACHO-SELECTOR-SLOT: the engine requests only the needed pages,
  // stubs and names.
  const payload = allocEngineScratch(ex, 1024 * 1024);
  if (!payload) return null;
  let pos = 0;
  function append(count, bytes) {
    if (!(bytes > 0 && bytes <= 1024 * 1024 - pos)) return false;
    const end = pos + bytes;
    const data = new Uint8Array(ex.memory.buffer, payload, end);
    const ranges = new DataView(ex.memory.buffer, plan, count * 8);
    for (let i = 0; i < ranges.byteLength; i += 8) {
      const offset = ranges.getUint32(i, true);
      const len = ranges.getUint32(i + 4, true);
      if (offset + len > file.length || pos + len > end) return false;
      if (len) data.set(file.subarray(offset, offset + len), pos);
      pos += len;
    }
    return pos === end;
  }
  if (!append(6, size)) return null;
  // REG-MACHO-LARGE-CALLER: up to four 32-target batches per stage.
  for (let step = 0; step < 8; ++step) {
    const more = selectors(wordsPtr, count, base, head, file.length, payload, pos, plan);
    if (!more) break;
    if (!append(33, more)) return null;
  }
  return { head, payload, size:pos };
}

// PR #10250, review 5089299723: one bounded, length-prefixed batch
// per linked selector. No pointers survive this synchronous operation.
export function wasmObjcClassCallAbi(selector, encoding, records) {
  if (getEngineMode() === 'js' || !Array.isArray(records) || !records.length || records.length > 256) return null;
  const ex = getHexEngineExportsSafe();
  if (typeof ex?.hex_engine_objc_class_call_abi !== 'function')
    autoWasmRequired('decompile', 'hex_engine_objc_class_call_abi');
  const batch = new Uint8Array((records.length + 1) * (255 + 64 + 2));
  let used = 0;
  function put(value, limit) {
    if (typeof value !== 'string' || !value.length || value.length > limit) return false;
    const bytes = textEncoder.encode(value);
    if (bytes.length > limit) return false;
    batch[used++] = bytes.length;
    batch.set(bytes, used);
    used += bytes.length;
    return true;
  }
  if (!put(selector, 255) || !put(encoding, 64)) return null;
  for (const record of records) {
    if (!put(record?.selector, 255) || !put(record?.types, 64)) return null;
  }
  resetEngineScratch(ex);
  const ptr = allocEngineScratch(ex, used);
  if (!ptr) autoWasmRequired('decompile', 'hex_engine_objc_class_call_abi');
  new Uint8Array(ex.memory.buffer, ptr, used).set(batch.subarray(0, used));
  const abi = ex.hex_engine_objc_class_call_abi(ptr, used);
  const returnType = {v:'void', B:'bool', '@':'id'}[String.fromCharCode(abi >>> 8)];
  return returnType ? {argCount:abi & 255, returnType} : null;
}

// REG-OBJC-CLASS-ABI (decompile-engine-field): the two load pairs in
// objc_msgSend$selector have separate roles. Decode them with the caller
// before asking the file reader for the three initial slot values.
export function wasmObjcClassCallRefs(base, target, words, stub) {
  if (getEngineMode() === 'js' || typeof base !== 'bigint' || typeof target !== 'bigint' ||
      base !== BigInt.asUintN(64, base) || target !== BigInt.asUintN(64, target) ||
      !(words instanceof Uint32Array) || words.length < 3 || words.length > 256 ||
      !(stub instanceof Uint32Array) || stub.length !== 5) return null;
  const ex = getHexEngineExportsSafe();
  if (typeof ex?.hex_engine_objc_class_call_refs !== 'function')
    autoWasmRequired('decompile', 'hex_engine_objc_class_call_refs');
  if (words.buffer === ex.memory.buffer || stub.buffer === ex.memory.buffer) return null;
  resetEngineScratch(ex);
  const size = words.byteLength + stub.byteLength;
  const ptr = allocEngineScratch(ex, size + 24);
  if (!ptr) return null;
  const batch = new Uint32Array(ex.memory.buffer, ptr, size / 4);
  batch.set(words);
  batch.set(stub, words.length);
  if (!ex.hex_engine_objc_class_call_refs(base, target, ptr, words.length, ptr + size)) return null;
  const refs = new DataView(ex.memory.buffer, ptr + size, 24);
  return [0, 8, 16].map(i => refs.getBigUint64(i, true));
}

export function* directArm64Targets(words, base) {
  const end = base + BigInt(words.length) * 4n;
  for (let i = 0; i < words.length; ++i) {
    const w = words[i] >>> 0;
    if ((w & 0x7c000000) !== 0x14000000) continue; // B or BL
    const target = base + BigInt(i + ((w << 6) >> 6)) * 4n;
    if (target > 0n && target <= 0xffffffffffffffffn && (target < base || target >= end)) {
      yield { i, target };
    }
  }
}

// REG-SELREF: marshal verified selectors and CFStrings as a single bounded
// batch. Reject truncated names and leave X1 unresolved (decompile-engine-field).
function installObjcSlots(ex, refs, nullaryOnly = false) {
  if (!Array.isArray(refs) || refs.length > 32 || !refs.length ||
      typeof ex.hex_engine_user_ctx_set_objc_slots !== 'function') return false;
  const selectors = refs.filter(s => s?.kind === 'selector' &&
    (!nullaryOnly || typeof s.name !== 'string' || !s.name.includes(':')));
  const strings = refs.filter(s => s?.kind === 'cfstring' && typeof s.name === 'string' &&
    s.name.length < 128 && !/[^ -~]/.test(s.name) && !s.name.includes('*/'));
  const records = [...selectors, ...strings];
  if (!records.length) return true;
  const stride = 136;
  const size = records.length * stride;
  const ptr = allocEngineScratch(ex, size);
  if (!ptr) return false;
  const view = new DataView(ex.memory.buffer, ptr, size);
  const bytes = new Uint8Array(ex.memory.buffer, ptr, size);
  bytes.fill(0);
  for (let i = 0; i < records.length; i++) {
    const slot = records[i];
    if (typeof slot.address !== 'bigint' ||
        BigInt.asUintN(64, slot.address) !== slot.address || typeof slot.name !== 'string' ||
        slot.name.length >= 128 || slot.name.includes('\0')) return false;
    const encoded = textEncoder.encode(slot.name);
    if (encoded.length >= 128) return false;
    view.setBigUint64(i * stride, slot.address, true);
    bytes.set(encoded, i * stride + 8);
  }
  // A malformed optional slot invalidates the batch, but the native
  // engine can still display the unresolved call (REG-SELREF).
  const status = ex.hex_engine_user_ctx_set_objc_slots(ptr, size, selectors.length);
  return status === HEX_OK || status === HEX_ERR_INVALID_ARG;
}

/** @param {{ readonly length: number }} words */
function snapshotElfProofWords(words) {
  try {
    const count = words.length;
    if (!Number.isInteger(count) || count < 1 || count > 4096) return null;
    if (ArrayBuffer.isView(words) && words instanceof Uint32Array &&
        Object.getPrototypeOf(words) === Uint32Array.prototype) {
      const snapshot = new Uint32Array(words);
      return snapshot.length === count ? snapshot : null;
    }
    if (!Array.isArray(words) && !ArrayBuffer.isView(words)) return null;
    const snapshot = new Uint32Array(count);
    for (let index = 0; index < count; index++) {
      // Reject inherited entries, holes and getters rather than deriving
      // source evidence from observable coercion or repeated reads.
      const word = Object.getOwnPropertyDescriptor(words, index)?.value;
      if (!Number.isInteger(word) || word < 0 || word > 0xffffffff) return null;
      snapshot[index] = word;
    }
    return words.length === count ? snapshot : null;
  } catch {
    recordFallback('decompile:elf-proof-words-unavailable');
    return null;
  }
}

function elfCallerImageMatches(words, baseAddr, fileBytes, text = null) {
  if (!(fileBytes instanceof Uint8Array) || fileBytes.length > MAX_DISPLAY_ELF_BYTES ||
      words.length === 0 || words.length > 4096 || baseAddr < 0n || (baseAddr & 3n) !== 0n) return false;
  const segs = parseElf64LoadSegments(fileBytes);
  if (!segs?.length) return false;
  // REG-SSA-MAPPED-LAYOUT: a second segment may alias only the callee.
  // Check the entire borrowed section, even if the caller alone is unique.
  const lo = text ? text.addr : baseAddr;
  const end = text ? lo + text.size : baseAddr + BigInt(words.length * 4);
  const matched = segs.filter(seg => seg.vaddr < end && lo < seg.vaddr + seg.memsz);
  const [seg] = matched;
  if (matched.length !== 1 || (seg.flags & 7) !== 5 || lo < seg.vaddr ||
      end > seg.vaddr + seg.filesz || seg.filesz > seg.memsz ||
      seg.offset + seg.filesz > BigInt(fileBytes.length) ||
      (text && text.offset !== seg.offset + lo - seg.vaddr)) return false;
  const start = Number(seg.offset + baseAddr - seg.vaddr);
  const view = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    // Do not skip sparse positions or let >>> 0 canonicalize a malformed word.
    if (!Number.isInteger(word) || word < 0 || word > 0xffffffff ||
        view.getUint32(start + index * 4, true) !== word) return false;
  }
  return true;
}

// #10314 (REG-DWARF-GP-FORMAL-BITS): the file may have changed after a
// cached parse. Check the current symbol record, including its name and
// extent together, without rebuilding unrelated names or relocation tables.
// The caller has already validated the ELF64 LE header and 1 MiB image cap.
function matchesCurrentElfFunction(view, address, expected) {
  const sections = Number(view.getBigUint64(40, true));
  const stride = view.getUint16(58, true);
  const count = view.getUint16(60, true);
  if (!sections || stride < 64 || sections + count * stride > view.byteLength || address <= 0n) return false;
  // Overlapping section headers must not multiply the work beyond one
  // file's worth of symbol records and target name bytes.
  let tableBudget = view.byteLength, nameBudget = view.byteLength;
  let globalName, localName, size;
  for (let i = 0; i < count; i++) {
    const section = sections + i * stride;
    const type = view.getUint32(section + 4, true);
    if (type !== 2 && type !== 11) continue; // SHT_SYMTAB, SHT_DYNSYM
    const start = Number(view.getBigUint64(section + 24, true));
    const bytes = Number(view.getBigUint64(section + 32, true));
    const link = view.getUint32(section + 40, true);
    const entry = Number(view.getBigUint64(section + 56, true));
    if (entry < 24 || bytes % entry || start + bytes > view.byteLength || link >= count ||
        bytes > tableBudget) return false;
    tableBudget -= bytes;
    const strings = sections + link * stride;
    const names = Number(view.getBigUint64(strings + 24, true));
    const limit = names + Number(view.getBigUint64(strings + 32, true));
    if (view.getUint32(strings + 4, true) !== 3 || limit > view.byteLength) return false; // SHT_STRTAB
    for (let p = start; p < start + bytes; p += entry) {
      const info = view.getUint8(p + 4);
      if ((info & 15) !== 2 || view.getBigUint64(p + 8, true) !== address) continue; // STT_FUNC
      const extent = Number(view.getBigUint64(p + 16, true));
      if (extent >= 4) size = extent;
      if (!view.getUint16(p + 6, true)) continue;
      let name = '', pos = names + view.getUint32(p, true);
      while (pos < limit && view.getUint8(pos) && view.getUint8(pos) !== 64) {
        if (!nameBudget--) return false;
        name += String.fromCharCode(view.getUint8(pos++));
      }
      if (pos === limit || !usableElfSymbolName(name)) continue;
      // Match parseElf64SectionsAndSyms' global/weak/local precedence.
      const binding = info >> 4;
      const candidate = { name, extent };
      if (binding === 1 || (binding === 2 && !globalName)) globalName = candidate;
      else if (!binding && !localName) localName = candidate;
    }
  }
  const selected = globalName ?? localName;
  return size === expected.size && selected?.extent === size && selected.name === expected.name;
}

// #10314 (REG-DWARF-GP-FORMAL-BITS): "int" and DW_ATE_signed/4 agree
// on LP64. Normalize only C keywords, never typedefs or plain char, whose
// signedness is implementation-defined. Keep the original prototype intact.
function lp64IntegerName(type) {
  if (typeof type !== 'string' || type.length > 64) return type;
  const words = type.trim().split(/[ \t]+/);
  const unsigned = words.includes('unsigned');
  const signed = words.includes('signed');
  if (unsigned && signed) return type;
  const base = words.filter(w => w !== 'signed' && w !== 'unsigned');
  if (base.length + Number(unsigned || signed) !== words.length) return type;
  const prefix = unsigned ? 'u' : '';
  switch (base.sort().join(' ')) {
    case 'char': return signed || unsigned ? prefix + 'int8_t' : type;
    case 'short': case 'int short': return prefix + 'int16_t';
    case '': return signed || unsigned ? prefix + 'int32_t' : type;
    case 'int': return prefix + 'int32_t';
    case 'long': case 'int long': case 'long long': case 'int long long': return prefix + 'int64_t';
    default: return type;
  }
}

// REG-DWARF-GP-FORMAL-BITS (#10314): two ELFs can have identical text,
// symbol records and build ID but a different DW_AT_type. Bind the worker's
// evidence to both the complete bounded image and its decoded declaration.
export function dwarfIntegerFormalKey(imageHash, address, d) {
  return new TextEncoder().encode(JSON.stringify([imageHash, String(address), d.name, d.size, d.returnType, d.params]));
}

function dwarfDigest(bytes) {
  const digest = wasmSha256Hash(bytes);
  return digest && Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

// Share the digest across functions only while every byte still agrees
// with one private snapshot. The caller's Uint8Array may change in place.
let lastDwarfImage = null;
function currentDwarfImageHash(view) {
  const current = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  const previous = lastDwarfImage?.bytes;
  if (previous?.length === current.length && sameDwarfImage(previous, current)) return lastDwarfImage.hash;
  const bytes = current.slice();
  const hash = dwarfDigest(bytes);
  if (hash) lastDwarfImage = { bytes, hash };
  return hash;
}

function sameDwarfImage(previous, current) {
  let offset = 0;
  if (current.byteOffset % 4 === 0) {
    const count = current.length >>> 2;
    const a = new Uint32Array(previous.buffer, 0, count);
    const b = new Uint32Array(current.buffer, current.byteOffset, count);
    for (let i = 0; i < count; ++i) if (a[i] !== b[i]) return false;
    offset = count * 4;
  }
  for (; offset < current.length; ++offset) if (previous[offset] !== current[offset]) return false;
  return true;
}

// Source evidence applies only to the unchanged function bytes in a linked
// LP64 AArch64 ELF; never infer declarations from display names alone.
function verifiedIntegerFormals(words, baseAddr, fileBytes, proto) {
  const evidence = proto?.dwarfIntegerFormals;
  const params = evidence?.params;
  const count = params?.length;
  if (!Array.isArray(params) || !Number.isInteger(count) || count < 1 || count > 8) return null;
  // Do not reread caller-owned properties after checking the evidence.
  const d = { name:evidence.name, size:evidence.size, returnType:evidence.returnType,
    params:Array.from({length:count}, (_, i) => params[i]), imageDeclaration:evidence.imageDeclaration };
  if (typeof d.returnType !== 'string' || d.returnType !== lp64IntegerName(proto.returnType) || !/^(u?int)(8|16|32|64)_t$/.test(d.returnType) ||
      d.size !== words.length * 4 || d.params.length !== proto.params?.length ||
      !d.params.every((t, i) => typeof t === 'string' && t === lp64IntegerName(proto.params[i]?.type) && /^(u?int)(8|16|32|64)_t$/.test(t))) return null;
  if (!elfCallerImageMatches(words, baseAddr, fileBytes)) return null;
  const h = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  if (![2, 3].includes(h.getUint16(16, true)) || h.getUint16(18, true) !== 183) return null;
  // Shared buffers cannot give a stable synchronous proof.
  if (typeof SharedArrayBuffer !== 'undefined' && fileBytes.buffer instanceof SharedArrayBuffer) return null;
  if (typeof d.imageDeclaration !== 'string' || !matchesCurrentElfFunction(h, baseAddr, d)) return null;
  const hash = currentDwarfImageHash(h);
  if (!hash || dwarfDigest(dwarfIntegerFormalKey(hash, baseAddr, d)) !== d.imageDeclaration) return null;
  return d.params.map(t => Number(t.match(/[0-9]+/)[0]) | (t.startsWith('u') ? 0 : 128));
}

function verifiedLinkedDwarfCalls(words, baseAddr, fileBytes, evidence, caller, allowGp, allowFp) {
  if (!evidence || words.length > 4096 || !(fileBytes instanceof Uint8Array) || fileBytes.length < 64) return null;
  const segs = parseElf64LoadSegments(fileBytes);
  if (!segs?.length) return null;
  const header = new DataView(fileBytes.buffer, fileBytes.byteOffset, fileBytes.byteLength);
  const format = header.getUint16(16, true);
  if ((format !== 2 && format !== 3) || header.getUint16(18, true) !== 183) return null;
  // Existing GP proofs require a static executable. A local direct BL to a
  // file-backed FP definition in a PIE has the same PC-relative semantics.
  const staticGp = allowGp && format === 2 && parseElf64LoadSegments(fileBytes, true)?.length;
  const elf = parseElf64SectionsAndSyms(fileBytes);
  if (!elf) return null;

  // REG-DWARF-CALL-ABI: require an exact named caller extent and unmodified
  // words for a mixed local / sibling return (tests/hex-ida-mcp.test.mjs).
  const size = words.length * 4;
  const endAddr = baseAddr + BigInt(size);
  const matched = segs.filter(s => s.vaddr < endAddr && baseAddr < s.vaddr + s.memsz);
  const [seg] = matched;
  if (matched.length !== 1 || (seg.flags & 7) !== 5 || baseAddr < seg.vaddr ||
      endAddr > seg.vaddr + seg.filesz || seg.filesz > seg.memsz ||
      seg.offset + seg.filesz > BigInt(fileBytes.length)) return null;
  const fileStart = Number(seg.offset + baseAddr - seg.vaddr);
  for (let k = 0; k < words.length; k++) {
    if (header.getUint32(fileStart + k * 4, true) !== (words[k] >>> 0)) return null;
  }
  const decl = caller?.dwarfIntResult;
  const signedCaller = caller?.returnType === 'int' && decl?.size === size &&
    elf.globalFuncSyms.get(baseAddr) === decl.name && elf.syms.get(baseAddr) === size;
  // Registering an ABI signature is keyed by callee VA, not by call site.
  // Never apply this BL-only preview to a sibling tail B for the same target.
  const tails = new Set();
  for (const { i, target } of directArm64Targets(words, baseAddr)) {
    if ((words[i] >>> 26) === 0b000101 && Object.hasOwn(evidence, target.toString())) tails.add(target);
  }
  const byTarget = new Map();
  for (const { i, target } of directArm64Targets(words, baseAddr)) {
    if (byTarget.has(target) || !Object.hasOwn(evidence, target.toString())) continue;
    const p = evidence[target.toString()];
    const scalarFp = p?.abi === 'scalar-float' || p?.abi === 'scalar-double';
    if (scalarFp) {
      if (!allowFp || (words[i] >>> 26) !== 0b100101 || tails.has(target)) continue;
    } else if (!staticGp) continue;
    else if (p?.abi === 'int-const-char-pointer') {
      if (p.argCount !== 1 || (tails.has(target) && !signedCaller)) continue;
    } else if (p?.abi != null || (words[i] >>> 26) !== 0b100101 || tails.has(target)) continue;
    if (!p || !Number.isInteger(p.argCount) || p.argCount < 1 || p.argCount > 8 ||
        !Number.isInteger(p.size) || p.size < 4 || p.size > 16384 || (p.size & 3) !== 0 ||
        typeof p.name !== 'string' || elf.globalFuncSyms.get(target) !== p.name ||
        elf.syms.get(target) !== p.size || (target & 3n) !== 0n) continue;
    const end = target + BigInt(p.size);
    const containing = segs.filter(s => s.vaddr < end && target < s.vaddr + s.memsz);
    if (containing.length !== 1) continue;
    const s = containing[0];
    if ((s.flags & 7) !== 5 || target < s.vaddr || end > s.vaddr + s.filesz ||
        s.filesz > s.memsz || s.offset + s.filesz > BigInt(fileBytes.length)) continue;
    byTarget.set(target, { ...p, signedTail:tails.has(target) });
    if (byTarget.size === 32) break;
  }
  return byTarget.size ? byTarget : null;
}

let arm64DecompileRejected = false;
let arm64DecompileStatus = 0;
/** Whether the last ARM64 decompile ended because the engine ran and declined the function. */
export function wasArm64DecompileRejected() { return arm64DecompileRejected; }
/** The limit that ended the last ARM64 decompile: 'memory', 'size' or null. */
export function arm64DecompileLimit() {
  return arm64DecompileStatus === HEX_ERR_OOM ? 'memory' : arm64DecompileStatus === HEX_ERR_RESOURCE_LIMIT ? 'size' : null;
}

export function wasmDecompileArm64Function({ signal = null, autoWasm = false, engineOnly = false, words = null, baseAddr = 0n, funcName = '', insns = null, arch = null, pointerSizeBytes = null, ilp32 = false, symbolFor = null, readBytes = null, fileBytes = null, sections = null, allowHelperInlining = true, functionPrototype = null, abiAdapter = null, userOverlayOpts = null, allowGeneralObjcWasm = false, allowLinkedStorageDisplay = false, globalDataDisplay = false, objcVoidMethod = false, objcDisplaySlots = userOverlayOpts?.objcDisplaySlots, dwarfGlobals = null, dwarfLinkedGpCalls = null } = {}) {
  autoWasm ||= !!userOverlayOpts?.autoWasm;
  arm64DecompileRejected = false;
  arm64DecompileStatus = 0;
  if (getEngineMode() === 'js') return noteFallback('decompile', 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  const hasTextPtr = Boolean(
    ex && (
      typeof ex.hex_engine_decompile_get_text_ptr === 'function'
      || typeof ex.hex_decomp_get_text_ptr === 'function'
    ),
  );
  const hasTextLen = Boolean(
    ex && (
      typeof ex.hex_engine_decompile_get_text_len === 'function'
      || typeof ex.hex_decomp_get_text_len === 'function'
    ),
  );
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_engine_decompile_arm64 !== 'function'
    || !hasTextPtr
    || !hasTextLen
  ) {
    return noteFallback('decompile', 'wasm_unavailable');
  }
  if (!words || typeof words.length !== 'number' || words.length === 0) {
    return noteFallback('decompile', 'empty_words');
  }

  // REG-MCP-ELF-PRINTF-TAIL: source identity and the actual instructions
  // passed to WASM must name the same canonical snapshot, even when an input
  // callback changes the caller's array while resolving a symbol.
  // REG-DWARF-GP-FORMAL-BITS: a getter returning MOV W0,W0 for the
  // image proof and LSR W0,W0,#1 for engine upload may not carry the
  // declaration across those different words. Snapshot once, including
  // normal and global-display requests, or decline this source witness.
  const allowLinkedPrintf = !globalDataDisplay && allowLinkedStorageDisplay === true;
  const elfProofWords = (!globalDataDisplay ||
    functionPrototype?.dwarfIntegerFormals != null) &&
    fileBytes instanceof Uint8Array && fileBytes.length >= 64 && fileBytes.length <= MAX_DISPLAY_ELF_BYTES &&
    fileBytes[0] === 0x7f && fileBytes[1] === 0x45 && fileBytes[2] === 0x4c && fileBytes[3] === 0x46
    ? snapshotElfProofWords(words) : null;
  if (elfProofWords) words = elfProofWords;

  // #10016 review 4927999941: readBytes may grow WASM memory while
  // fetching the first BL target. Keep the caller for both scans, even
  // when its source view was allocated in the same scratch arena.
  if (!elfProofWords && ArrayBuffer.isView(words) && words.buffer === ex.memory.buffer) {
    words = Uint32Array.from(words);
  }
  const count = words.length >>> 0;
  // REG-ARM64-TINY-DISPLAY (wasm-first-migration.test.mjs): ORR X0,X0,X1
  // and MOVN W0,#0 followed by RET have native emitters. Use the same
  // decoder as longer functions, including its reserved-encoding checks.
  for (let i = 0; i < count; i++) {
    const w = words[i];
    if (typeof w !== 'number' || !Number.isFinite(w)) {
      return noteFallback('decompile', 'invalid_word');
    }
  }

  // #10273 (large-function.test): mirror the unconditional input bound in
  // hex_engine_decompile_arm64_core before preparing symbols, binary reads
  // and WASM allocations that the rejected request can never consume.
  // Only preflight the interactive display. REG-AUTO-OBJC-C
  // (issue-bainary-L6-decompiler) requires a native rejection with
  // the original method name for non-display automatic requests.
  if (globalDataDisplay && count > ARM64_DECOMPILE_MAX_WORDS) {
    arm64DecompileRejected = true;
    arm64DecompileStatus = HEX_ERR_RESOURCE_LIMIT;
    return noteFallback('decompile', 'word_limit');
  }

  try {
    const rawName = typeof funcName === 'string' ? funcName : '';
    const rawProtoCc = String(functionPrototype?.callingConvention || functionPrototype?.convention || functionPrototype?.cc || '').trim().toLowerCase();
    const adapterId = String(abiAdapter?.id || '').trim().toLowerCase();
    const isSwiftAbiCall = /^_?\$[sSe]|^__?T0|^__swift/.test(rawName)
      || adapterId === 'darwin-swift-arm64'
      || rawProtoCc === 'swiftcall'
      || rawProtoCc === '__swiftcall'
      || rawProtoCc === 'swiftcc'
      || rawProtoCc === 'swiftasynccc'
      || rawProtoCc === 'swift-arm64'
      || rawProtoCc === 'darwin-swift-arm64';
    const integerFormals = elfProofWords && !ilp32 && pointerSizeBytes !== 4 && !isSwiftAbiCall
      ? verifiedIntegerFormals(words, BigInt(baseAddr), fileBytes, functionPrototype) : null;
    const provenDwarfCalls = (allowLinkedStorageDisplay || globalDataDisplay) && dwarfLinkedGpCalls &&
      !ilp32 && pointerSizeBytes !== 4 && !isSwiftAbiCall
      ? verifiedLinkedDwarfCalls(words, BigInt(baseAddr), fileBytes, dwarfLinkedGpCalls, functionPrototype,
        allowLinkedStorageDisplay, globalDataDisplay) : null;
    // Section classification and readBytes may reset engine scratch. Copy
    // bounded callee prefixes before allocating any caller data (#10016).
    const leafBodies = new Map();
    if (typeof ex.hex_engine_user_ctx_infer_arm64_leaf === 'function'
        && !ilp32 && pointerSizeBytes !== 4 && !isSwiftAbiCall
        && (typeof readBytes === 'function' || fileBytes instanceof Uint8Array)) {
      for (const { target } of directArm64Targets(words, BigInt(baseAddr))) {
        if (leafBodies.has(target)) continue;
        const bytes = readBinaryBytesAt(target, 256, { readBytes, fileBytes, sections });
        const size = Math.min(bytes?.length || 0, 256) & ~3;
        leafBodies.set(target, size >= 8 ? new Uint8Array(bytes.subarray(0, size)) : null);
        if (leafBodies.size >= 32) break;
      }
    }
    let nameStr = '';
    if (rawName.startsWith('-[') || rawName.startsWith('+[')) {
      nameStr = rawName;
    } else if (rawName.length > 0) {
      nameStr = rawName.replace(/^_+/, '').replace(/[^A-Za-z0-9_]/g, '_');
      if (nameStr.length === 0) {
        return noteFallback('decompile', 'unsupported_symbol_name');
      }
      if (/^[0-9]/.test(nameStr)) {
        nameStr = `fn_${nameStr}`;
      }
    }
    const isGeneralObjcMethod = allowGeneralObjcWasm && (rawName.startsWith('-[') || rawName.startsWith('+[' ));
    const hasObjcVarOrCxxOverlay = Boolean(
      isGeneralObjcMethod
      && userOverlayOpts
      && (
        userOverlayOpts.cxxEvidence
        || (userOverlayOpts.notes && (
          (userOverlayOpts.notes.vars && (userOverlayOpts.notes.vars instanceof Map ? userOverlayOpts.notes.vars.size > 0 : Object.keys(userOverlayOpts.notes.vars).length > 0))
          || (userOverlayOpts.notes.types && (userOverlayOpts.notes.types instanceof Map ? userOverlayOpts.notes.types.size > 0 : Object.keys(userOverlayOpts.notes.types).length > 0))
          || (userOverlayOpts.notes.functionVars && (userOverlayOpts.notes.functionVars instanceof Map ? userOverlayOpts.notes.functionVars.size > 0 : Object.keys(userOverlayOpts.notes.functionVars).length > 0))
          || (userOverlayOpts.notes.functionTypes && (userOverlayOpts.notes.functionTypes instanceof Map ? userOverlayOpts.notes.functionTypes.size > 0 : Object.keys(userOverlayOpts.notes.functionTypes).length > 0))
          || typeof userOverlayOpts.notes.getVar === 'function'
          || typeof userOverlayOpts.notes.getVars === 'function'
          || typeof userOverlayOpts.notes.getType === 'function'
          || typeof userOverlayOpts.notes.getTypes === 'function'
        ))
      )
    );
    const manualFormals = !autoWasm && integerFormals && !isGeneralObjcMethod &&
      manualIntegerFormalsAllowed(userOverlayOpts);
    const deferUserOverlayToJs = Boolean(userOverlayOpts && !autoWasm && !manualFormals &&
      (functionPrototype || hasObjcVarOrCxxOverlay));

    // #10195 (wasm-first-migration.test.mjs): resolving the BL in ADD;
    // BL; RET may decompile another function. Its scratch reset replaced
    // the caller with __builtin_trap() and cleared the caller's overlay.
    // Finish all direct symbol callbacks before taking either resource.
    function directSymbol(target) {
      let rawSym;
      try {
        rawSym = symbolFor?.(target);
      } catch (error) {
        if (error?.code === 'AUTO_WASM_REQUIRED' || error?.name === 'AbortError') throw error;
        recordFallback('decompile:symbol_for_error');
        return null;
      }
      const trimmed = typeof rawSym === 'string' ? rawSym.trim() : '';
      if (!trimmed) return '';
      let baseSym = trimmed.replace(/@[A-Za-z0-9_.-]+$/, '');
      // #10201 (decompile-engine-field.test.mjs): stripping @GLIBC_2.17
      // from imp___stubs___objc_msgSend$foo@GLIBC_2.17 would turn an
      // ordinary call into a selector stub and discard its x1 argument.
      if (baseSym !== trimmed && isObjcMsgSendStubName(baseSym)) {
        baseSym = baseSym.replace(/[$:]/g, '_');
      }
      if (!/^[A-Za-z_$~][A-Za-z0-9_$:<>~]*$/.test(baseSym)) return null;
      // REG-ELF-STACK-FAIL-PROTO and REG-ELF-GLIBC-PROTO. A manual
      // prototype can defer the user name map past WASM registration.
      if ((baseSym === '__stack_chk_fail' || ELF_GLIBC_IMPORT.test(baseSym)) &&
          deferUserOverlayToJs && userOverlayOpts.notes?.names instanceof Map) {
        for (const [addr, name] of userOverlayOpts.notes.names) {
          if (parseAddressBigIntForUserCtx(addr) === target && sanitizeSymbol(name)) return '';
        }
      }
      return baseSym;
    }
    let renamed;
    const directCalls = new Map();
    if ((typeof symbolFor === 'function' || leafBodies.size) && typeof ex.hex_engine_user_ctx_add_name === 'function') {
      const names = !deferUserOverlayToJs && userOverlayOpts?.notes?.names;
      for (const { i, target } of directArm64Targets(words, BigInt(baseAddr))) {
        if (directCalls.has(target)) continue;
        if (!renamed && names instanceof Map && names.size) {
          renamed = new Set();
          for (const [addr, name] of names) {
            if (sanitizeSymbol(name)) renamed.add(parseAddressBigIntForUserCtx(addr));
          }
        }
        const body = leafBodies.get(target);
        const baseSym = renamed?.has(target) ? undefined : directSymbol(target);
        if (baseSym === null || (baseSym === '' && !body)) continue;
        // Only the first eligible call site may supply an inferred prototype.
        directCalls.set(target, { i, body, baseSym });
      }
    }
    let hasIndirectBranch = false;
    for (let i = 0; i < count; i += 1) {
      const w = words[i];
      if (
        ((w & 0xFFFFFC1F) >>> 0) === 0xD61F0000
        || ((w & 0xFFFFF81F) >>> 0) === 0xD61F081F
        || ((w & 0xFFFFF800) >>> 0) === 0xD71F0800
      ) {
        hasIndirectBranch = true;
        break;
      }
    }
    const roSlice = hasIndirectBranch && typeof ex.hex_engine_decompile_set_rodata_slice === 'function'
      ? findRodataSlice({ fileBytes, sections, readBytes, words, baseAddr }) : null;
    // Validate the linked caller after symbol and read callbacks, before
    // borrowing scratch for the caller and the additional callee chunks.
    const mapCallees = autoWasm && globalDataDisplay === true && leafBodies.size;
    const displayText = mapCallees ? arm64DisplayText(fileBytes, sections, BigInt(baseAddr), words) : null;
    const calleeText = displayText ?? (mapCallees ? arm64ElfDisplayText(fileBytes, BigInt(baseAddr), words) : null);
    if (calleeText) {
      for (const op of ['hex_engine_callee_code_map', 'hex_engine_callee_code_clear']) {
        if (typeof ex[op] !== 'function') autoWasmRequired('decompile', op);
      }
    }
    function installRodata() {
      if (roSlice && roSlice.bytes.length > 0) {
        const roPtr = allocEngineScratch(ex, roSlice.bytes.length);
        if (roPtr) {
          new Uint8Array(ex.memory.buffer, roPtr, roSlice.bytes.length).set(roSlice.bytes);
          const roVa = BigInt(roSlice.vaLo);
          const roVaLo = Number(roVa & 0xFFFFFFFFn) >>> 0;
          const roVaHi = Number((roVa >> 32n) & 0xFFFFFFFFn) >>> 0;
          ex.hex_engine_decompile_set_rodata_slice(roVaLo, roVaHi, roPtr, roSlice.bytes.length);
          rodataSet = true;
        }
      }
    }
    let rodataSet = false;
    if (isRetiredEngine(ex)) return noteFallback('decompile', 'retired_during_symbol_lookup');
    resetEngineScratch(ex);
    // REG-GLOBAL-DISPLAY-ADDRESS: the reader needs the address of a global, not
    // the bytes that make the C link. A relocatable object has no address yet
    // (its ADRP holds 0), so it keeps the materializer's checks.
    const displayGlobals = globalDataDisplay === true && !isElfRelocatableObject(fileBytes);
    const emitFlags = (allowGeneralObjcWasm ? 0 : HEX_EMIT_FLAG_JS_PARITY) | (isSwiftAbiCall ? HEX_EMIT_FLAG_SWIFT_ABI : 0)
      | (displayGlobals ? HEX_EMIT_FLAG_FOLD_GLOBALS : 0)
      | (displayGlobals && objcVoidMethod === true && !ilp32 && !functionPrototype && !userOverlayOpts
        ? HEX_EMIT_FLAG_OBJC_VOID_METHOD : 0)
      | (engineOnly ? HEX_EMIT_FLAG_SOLE_RENDERER : 0);
    let userCtxState = { active: false, synced: true, dirty: false, namedAddrs: new Set() };
    let status;
    let userContextApplied = false;
    let cleanupOk = true;
    const mappedBodies = [];
    try {
      if (!renamed) installRodata();
      // #10212 (decompile-engine-field): a rename on another function
      // can defer the manual overlay. Sync verified IMP evidence separately
      // so the native call still sees its return and forwarded registers.
      // #10314 (REG-DWARF-GP-FORMAL-BITS): once the native override is
      // active the JS overlay will not convert [a1 description] back to C.
      const nativeContext = manualFormals ? {functionPrototype, integerFormals, objcSyntax:userOverlayOpts?.objcSyntax}
        : !deferUserOverlayToJs ? userOverlayOpts
        : displayGlobals && !functionPrototype && !userOverlayOpts.cxxEvidence && userOverlayOpts.objcMethod
          ? {objcMethod:userOverlayOpts.objcMethod} : null;
      userCtxState = syncUserContextToWasm(ex, autoWasm && integerFormals && nativeContext
        ? { ...nativeContext, integerFormals } : nativeContext, baseAddr, 'decompile', autoWasm);
      if (deferUserOverlayToJs) userCtxState.synced = false;
      if (autoWasm && !userCtxState.synced) autoWasmRequired('user_context', 'native_overlay');
      // A rejected manual overlay clears all native names. Resolve the
      // skipped addresses only then, before allocating caller memory.
      if (!userCtxState.synced && renamed) {
        for (const { i, target } of directArm64Targets(words, BigInt(baseAddr))) {
          if (!renamed.has(target) || directCalls.get(target)?.baseSym !== undefined) continue;
          const body = leafBodies.get(target);
          const baseSym = directSymbol(target);
          if (baseSym === null || (!baseSym && !body)) directCalls.delete(target);
          else directCalls.set(target, { i, body, baseSym });
        }
        if (isRetiredEngine(ex)) return noteFallback('decompile', 'retired_during_symbol_lookup');
        resetEngineScratch(ex);
      }
      const wordsPtr = allocEngineScratch(ex, count * 4);
      if (!wordsPtr) return noteFallback('decompile', 'oom');
      new Uint32Array(ex.memory.buffer, wordsPtr, count).set(words);

      const name = writeUtf8ToScratch(ex, nameStr);
      if (!name) return noteFallback('decompile', 'oom');

      if (renamed) installRodata();
      let verifiedPrintfImport = false;
      if (directCalls.size) {
        let bodyPtr = 0;
        let verifiedImports = null;
        for (const [target, { i, body, baseSym: resolved }] of directCalls) {
          // #10016 review 4927999954: a user rename of add(X0,X1)
          // takes precedence over symbolFor, but says nothing about X1.
          // The native inference API preserves existing prototypes.
          const userNamed = userCtxState.namedAddrs.has(target);
          if (userNamed && !body) continue;
          const baseSym = userNamed ? '' : resolved;
          if (!userCtxState.dirty && typeof ex.hex_engine_user_ctx_reset === 'function') {
            ex.hex_engine_user_ctx_reset();
            userCtxState.dirty = true;
          }
          if (baseSym) {
            const symBuf = writeUtf8ToScratch(ex, baseSym);
            if (symBuf) userCtxState.dirty = true;
            const infer = registerDecompileTarget(ex, target, symBuf, () => {
              // REG-IR-LIBC-PROTOTYPES: only a matching PLT jump slot proves
              // the import. A user or stale symbol name alone cannot do that.
              // REG-ELF-STACK-FAIL-PROTO (arm64-signature-recovery.test.mjs).
              // A name alone would give a user label the libc noreturn ABI.
              if (baseSym === '__stack_chk_fail') {
                return !ilp32 && pointerSizeBytes !== 4 && !isSwiftAbiCall && verifiedElfStackFailure(fileBytes, target);
              }
              if (ELF_GLIBC_IMPORT.test(baseSym)) {
                if (ilp32 || pointerSizeBytes === 4 || isSwiftAbiCall) return false;
              } else if (!/^(?:lgammaf_r|[jy][01]f|malloc|calloc|aligned_alloc|realloc|free|strlen|puts|printf|strcmp|strncmp|memcmp|memcpy|memmove|strcpy|strncpy)$/.test(baseSym)) return false;
              verifiedImports ??= verifiedElfPltImports(fileBytes);
              const verified = verifiedImports.get(target) === baseSym;
              if (verified && baseSym === 'printf') verifiedPrintfImport = true;
              return verified;
            });
            if (!infer) continue;
            // REG-OBJC-MULTI-CLASS: WASM proved one site per admitted target.
            // Recheck the caller and this exact stub before binding its ABI.
            const method = nativeContext?.objcMethod;
            const send = Array.isArray(method?.classCalls)
              ? method.classCalls.find(c => c?.target === target) : method?.classCall;
            if (displayText && !renamed && !userNamed && !functionPrototype && send &&
                send.target === target && send.symbol === baseSym && body?.length >= 20 &&
                (send.returnType === 'bool' || send.returnType === 'void' || send.returnType === 'id') &&
                Number.isInteger(send.argCount) && send.argCount >= 3 && send.argCount <= 8 &&
                send.words instanceof Uint32Array && send.stub instanceof Uint8Array &&
                send.words.length === count && send.words.every((w, j) => w === words[j]) &&
                send.stub.length === 20 && send.stub.every((byte, j) => byte === body[j])) {
              const argc = send.argCount;
              const kinds = allocEngineScratch(ex, argc);
              if (kinds) {
                new Uint8Array(ex.memory.buffer, kinds, argc).fill(4); // self, SEL, object pointers
                const bool = send.returnType === 'bool';
                const ret = bool ? 8 : send.returnType === 'id' ? 5 : 1; // RET_UINT, RET_PTR, RET_VOID
                if (ex.hex_engine_user_ctx_add_call_proto(target, argc, ret,
                    bool ? 8 : 0, kinds, argc) === HEX_OK) continue;
              }
            }
          }
          // REG-DWARF-CALL-ABI: a register mask for measure("tail")
          // cannot prove W0. Supply PK_PTR and RET_INT from the verified
          // static definition before trying either inference path.
          const declared = !userNamed && provenDwarfCalls?.get(target);
          if ((declared?.abi === 'scalar-float' || declared?.abi === 'scalar-double') && declared.name === baseSym) {
            const kinds = allocEngineScratch(ex, declared.argCount);
            if (kinds) {
              const isDouble = declared.abi === 'scalar-double';
              new Uint8Array(ex.memory.buffer, kinds, declared.argCount).fill(isDouble ? 5 : 6); // PK_DOUBLE/FLOAT
              if (ex.hex_engine_user_ctx_add_call_proto(target, declared.argCount, isDouble ? 6 : 7, 0,
                  kinds, declared.argCount) === HEX_OK) {
                userCtxState.dirty = true;
                continue;
              }
            }
          }
          if (declared?.abi === 'int-const-char-pointer' && declared.name === baseSym &&
              (!declared.signedTail || (!userCtxState.active && functionPrototype?.name === rawName))) {
            const kind = allocEngineScratch(ex, 1);
            if (kind) {
              new Uint8Array(ex.memory.buffer, kind, 1)[0] = 4; // PK_PTR
              const rt = declared.signedTail ? writeUtf8ToScratch(ex, 'int') : null;
              if ((!declared.signedTail || (rt && ex.hex_engine_user_ctx_set_func(0, 0, rt.ptr, rt.len) === HEX_OK)) &&
                  ex.hex_engine_user_ctx_add_call_proto(target, 1, 2, 0, kind, 1) === HEX_OK) {
                userCtxState.dirty = true;
                continue;
              }
            }
          }
          if (body && !/^_?\$[sSe]|^__?T0|^__swift/.test(baseSym)) {
            bodyPtr ||= allocEngineScratch(ex, 256);
            if (bodyPtr) {
              new Uint8Array(ex.memory.buffer, bodyPtr, body.length).set(body);
              userCtxState.dirty = true;
              if (ex.hex_engine_user_ctx_infer_arm64_leaf(target, bodyPtr, body.length / 4) === HEX_OK) continue;
              if (calleeText && mappedBodies.length < 32 && target >= calleeText.start &&
                  target + BigInt(body.length) <= calleeText.end) {
                mappedBodies.push(target);
              }
            }
          }
          if (baseSym) {
            let gpMask = 0;
            let fpMask = 0;
            const scanLo = Math.max(0, i - 16);
            for (let j = i - 1; j >= scanLo; j -= 1) {
              const pw = words[j] >>> 0;
              const pTop6 = (pw & 0xFC000000) >>> 0;
              if (
                pTop6 === 0x14000000 || pTop6 === 0x94000000
                || ((pw & 0xFE000000) >>> 0) === 0xD6000000
                || ((pw & 0xFF000010) >>> 0) === 0x54000000
                || ((pw & 0x7E000000) >>> 0) === 0x34000000
                || ((pw & 0x7E000000) >>> 0) === 0x36000000
              ) {
                break;
              }
              const rd = pw & 0x1F;
              if (rd < 8) {
                if (
                  ((pw & 0x1F800000) >>> 0) === 0x12800000
                  || ((pw & 0x1F000000) >>> 0) === 0x11000000
                  || ((pw & 0x1F000000) >>> 0) === 0x0A000000
                  || ((pw & 0x1F800000) >>> 0) === 0x12000000
                  || ((pw & 0x1F000000) >>> 0) === 0x0B000000
                  || ((pw & 0x1F000000) >>> 0) === 0x10000000
                  || ((pw & 0x3B400000) >>> 0) === 0x39400000
                  || ((pw & 0x3B000000) >>> 0) === 0x18000000
                  || ((pw & 0x3B600C00) >>> 0) === 0x38400000
                ) {
                  gpMask |= (1 << rd);
                } else if (((pw & 0x3A400000) >>> 0) === 0x28400000) {
                  gpMask |= (1 << rd);
                  const rt2 = (pw >>> 10) & 0x1F;
                  if (rt2 < 8) gpMask |= (1 << rt2);
                } else if (
                  ((pw & 0x5F201C00) >>> 0) === 0x1E201000
                  || ((pw & 0x3F400000) >>> 0) === 0x3D400000
                ) {
                  fpMask |= (1 << rd);
                }
              }
            }
            let intCount = 0;
            while (intCount < 8 && (gpMask & (1 << intCount))) intCount += 1;
            let fpCount = 0;
            while (fpCount < 8 && (fpMask & (1 << fpCount))) fpCount += 1;
            const totalArgs = intCount + fpCount;
            // The missing forwarded operands have no local register writes.
            // Preserve existing native inference/explicit argument output;
            // only replace its zero-argument fallback with verified metadata.
            const typed = totalArgs === 0 && !userNamed ? provenDwarfCalls?.get(target) : null;
            if (typed?.name === baseSym && typed.abi == null) {
              const typedKinds = allocEngineScratch(ex, typed.argCount);
              if (typedKinds) {
                new Uint8Array(ex.memory.buffer, typedKinds, typed.argCount).fill(8); // PK_UINT64
                if (ex.hex_engine_user_ctx_add_call_proto(target, typed.argCount,
                    HEX_KNOWN_SIG_RET_UINT64, 0, typedKinds, typed.argCount) === HEX_OK) {
                  userCtxState.dirty = true;
                  continue;
                }
              }
            }
            if (totalArgs <= 8) {
              let kindsPtr = 0;
              if (totalArgs > 0) {
                kindsPtr = allocEngineScratch(ex, totalArgs);
                if (kindsPtr) {
                  const kv = new Uint8Array(ex.memory.buffer, kindsPtr, totalArgs);
                  for (let k = 0; k < intCount; k += 1) kv[k] = 8; // PK_UINT64
                  for (let k = 0; k < fpCount; k += 1) kv[intCount + k] = 5; // PK_DOUBLE
                }
              }
              if (totalArgs === 0 || kindsPtr) {
                ex.hex_engine_user_ctx_add_call_proto(target, totalArgs, 9, 2, kindsPtr, totalArgs);
                userCtxState.dirty = true;
              }
            }
          }
        }
        if (displayGlobals && userCtxState.dirty && !ilp32 && pointerSizeBytes !== 4 &&
            !isSwiftAbiCall && objcDisplaySlots?.length) {
          // REG-VOID-SUPER-SELREF: only a nullary super message retains
          // the checked two-register declaration after native lowering.
          // Keep named operands in ordinary dispatches visible to that pass.
          const calls = objcVoidMethod ? [...directCalls.values()] : null;
          const eligible = !calls || (calls.some(c => /^_?objc_msgSendSuper2?$/.test(c.baseSym)) &&
            !calls.some(c => /^_?objc_msgSend(?:_fpret|_fp2ret)?$/.test(c.baseSym)));
          if (eligible && !installObjcSlots(ex, objcDisplaySlots, objcVoidMethod) && autoWasm)
            autoWasmRequired('user_context', 'selector_refs');
        }
      }
      // REG-ELF-DISPLAY-STRINGS: the native display pass checks the file
      // mapping, object and relocation evidence. Older engines keep addresses.
      let imagePtr = 0;
      // REG-ELF-BSS-OBJECT (wasm-ir-v2-unk-globals): lend the same bounded
      // image for native object validation only when the caller bytes match.
      // Keep REG-MCP-ELF-PRINTF-TAIL's opt-in for verified printf imports.
      const linkedPrintfEvidence = verifiedPrintfImport && allowLinkedPrintf;
      const linkedObjectEvidence = !verifiedPrintfImport && !userOverlayOpts?.objcMethod;
      const linkedImageEvidence = !displayGlobals && elfProofWords &&
        (linkedPrintfEvidence || linkedObjectEvidence) && !ilp32 && pointerSizeBytes !== 4 && !isSwiftAbiCall &&
        elfCallerImageMatches(elfProofWords, BigInt(baseAddr), fileBytes);
      if ((displayGlobals || linkedImageEvidence) && typeof ex.hex_engine_decompile_arm64_elf_display === 'function'
          && fileBytes instanceof Uint8Array && fileBytes.length <= MAX_DISPLAY_ELF_BYTES
          && fileBytes[0] === 0x7f && fileBytes[1] === 0x45 && fileBytes[2] === 0x4c && fileBytes[3] === 0x46) {
        imagePtr = allocEngineScratch(ex, fileBytes.length);
        if (imagePtr) new Uint8Array(ex.memory.buffer, imagePtr, fileBytes.length).set(fileBytes);
      }
      // REG-CALLEE-DISPLAY-MAP: bodyPtr is reused. Keep each borrowed
      // region live until decompile returns.
      if (mappedBodies.length) {
        mapArm64DisplayCode(ex, fileBytes, calleeText, mappedBodies, leafBodies, wordsPtr, count, BigInt(baseAddr));
      }
      // REG-MACHO-MIXED-CALL: local body prefixes and verified imports
      // belong to distinct targets. Keep both live through the native call.
      const macho = displayText && !renamed
        ? machoDisplayInput(ex, fileBytes, wordsPtr, count, BigInt(baseAddr)) : null;
      status = macho
        ? ex.hex_engine_decompile_arm64_macho_display(wordsPtr, count, BigInt(baseAddr), name.ptr, name.len,
            emitFlags, macho.head, fileBytes.length, macho.payload, macho.size)
        : imagePtr
          ? ex.hex_engine_decompile_arm64_elf_display(wordsPtr, count, BigInt(baseAddr), name.ptr, name.len, emitFlags, imagePtr, fileBytes.length)
          : ex.hex_engine_decompile_arm64(wordsPtr, count, BigInt(baseAddr), name.ptr, name.len, emitFlags);
      // REG-AUTO-OBJC-C (issue-bainary-L6-decompiler.test.mjs): 32769 words
      // exceed the engine limit. Preserve its failure without trying a JS alias.
      if (status !== HEX_OK && !autoWasm && allowGeneralObjcWasm && (rawName.startsWith('-[') || rawName.startsWith('+['))) {
        const fallbackIdent = `objc_${rawName.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'method'}`;
        const fallback = writeUtf8ToScratch(ex, fallbackIdent);
        if (fallback) {
          status = ex.hex_engine_decompile_arm64(
            wordsPtr,
            count,
            BigInt(baseAddr),
            fallback.ptr,
            fallback.len,
            emitFlags,
          );
        }
      }
      if (status === HEX_OK && userCtxState.active && userCtxState.synced) {
        userContextApplied = typeof ex.hex_engine_decompile_was_user_ctx_applied === 'function'
          ? ex.hex_engine_decompile_was_user_ctx_applied() === 1
          : false;
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED' || err?.name === 'AbortError') throw err;
      return noteWasmFailure('decompile', ex, err);
    } finally {
      if (mappedBodies.length) {
        cleanupOk = tryDecompileCleanup(ex, 'decompile', 'hex_engine_callee_code_clear', 'callee_code_clear');
      }
      if (userCtxState.active || userCtxState.dirty) {
        cleanupOk = tryDecompileCleanup(ex, 'decompile', 'hex_engine_user_ctx_reset', 'user_ctx_reset') && cleanupOk;
      }
      if (rodataSet) {
        cleanupOk = tryDecompileCleanup(ex, 'decompile', 'hex_engine_decompile_clear_rodata_slice', 'clear_rodata_slice') && cleanupOk;
      }
    }
    if (status !== HEX_OK) {
      arm64DecompileRejected = true;
      arm64DecompileStatus = status;
      return noteFallback('decompile', `wasm_status_${status}`);
    }
    if (!cleanupOk) return null; // The cleanup failure is recorded above.
    const rawLossFlags = typeof ex.hex_engine_decompile_get_loss_flags === 'function'
      ? ((ex.hex_engine_decompile_get_loss_flags() ?? 0) >>> 0)
      : 0;

    const rawCallPc = (rawLossFlags & 2) ? ex.hex_engine_decompile_get_uncertain_call_pc?.() : null;
    const uncertainCallPc = typeof rawCallPc === 'bigint' && rawCallPc !== -1n
      ? BigInt.asUintN(64, rawCallPc) : null;
    const getTP = ex.hex_engine_decompile_get_text_ptr || ex.hex_decomp_get_text_ptr;
    const getTL = ex.hex_engine_decompile_get_text_len || ex.hex_decomp_get_text_len;
    const textPtr = getTP();
    const textLen = getTL();
    if (!textPtr || !textLen) {
      return noteFallback('decompile', 'empty_wasm_output');
    }

    const mem = ex.memory.buffer;
    const rawPseudocode = textDecoder.decode(new Uint8Array(mem, textPtr, textLen));
    const readMap=()=>readDecompileLinemap(ex.memory.buffer,
      (ex.hex_engine_decompile_get_linemap_ptr ?? ex.hex_decomp_get_linemap_ptr)?.(),
      (ex.hex_engine_decompile_get_linemap_count ?? ex.hex_decomp_get_linemap_count)?.());
    const rawHadUnknownArgs = rawPseudocode.includes('/* arguments unknown */');
    // #10195 (wasm-first-migration.test.mjs): missing emitter metadata
    // cannot establish permission to run the legacy postprocessor.
    const wasmEmitterId = typeof ex.hex_engine_decompile_get_emitter_id === 'function'
      ? ex.hex_engine_decompile_get_emitter_id() : (autoWasm ? null : 0);
    if (wasmEmitterId !== 1 && (autoWasm || wasmEmitterId !== 0)) return noteFallback('decompile', 'invalid_emitter');
    const wasmEmitterKind = typeof ex.hex_engine_decompile_get_emitter_kind === 'function'
      ? (ex.hex_engine_decompile_get_emitter_kind() === 1 ? 'general' : 'simple')
      : null;
    // Legacy postprocessing can re-enter the emitter while inlining a helper.
    const legacyMap=wasmEmitterId===1 ? null : readMap();
    const post = postprocessWasmGeneralC(rawPseudocode, { autoWasm, baseAddr: BigInt(baseAddr), symbolFor, readBytes, fileBytes, sections, allowHelperInlining, functionPrototype, allowGeneralObjcWasm, rawName, preserveCustomObjcName: Boolean(userContextApplied && userCtxState.funcRenamed), emitterKind: wasmEmitterKind, emitterId: wasmEmitterId });
    // REG-IDA-DISPLAY. IR v2 returns the untouched emitter text. Capture
    // its plan before any external symbol or byte reader can reenter the
    // decompiler and invalidate that text. Edited output uses one upload.
    const resident=post.bypassedForIrV2;
    const originalPlan=resident ? decompileDisplayPlan(ex,post,post.lines,rawLossFlags,rawHadUnknownArgs,true,autoWasm) : null;
    if (resident && !originalPlan) return noteFallback('decompile','invalid_display_plan');
    const packed=!!(originalPlan?.[2]&4), rawCount=post.lines?.length;
    const ends=packed ? originalPlan.subarray(3+2*rawCount,3+3*rawCount) : null;
    const addresses=packed ? new BigUint64Array(originalPlan.buffer,((4+3*rawCount)&~1)*4) : null;
    const previous=packed ? null : legacyMap ?? readMap();
    // REG-GLOBAL-DISPLAY-REGISTER-INPUT: Swift passes self in X20 and outlined
    // code reads its caller's registers. `f(uint64_t a1, uint64_t* in_x20)` says
    // so to a reader; the JS text for the same code (corpus v1 #774) was only
    // `__hex_unresolved_external_branch();`. Other callers still need a signature
    // that the function's callers match.
    if (globalDataDisplay !== true && resident && (packed ? originalPlan[2]&8 : irV2SignatureLeaksCalleeSavedInputs(post.text))) return noteFallback('decompile', 'ir_v2_callee_saved_input');
    // #10195 (wasm-first-migration.test.mjs): a packed IR result came
    // from the current engine. A failed native operation is not permission
    // to re-scan that emission in JavaScript, even on an implicit request.
    const requireNative = autoWasm || packed;
    let linkedStorageTypeUnproven = false, sharedOutput;
    if (resident && post.text.includes('unk_')) {
      // REG-ELF-GOT-LOADER: the interactive view also consumes linked
      // images, never the manual materializer's section-only convention.
      const mat = displayGlobals ? rewriteIrV2StackGuardGotLoads(post.text, fileBytes,
        { autoWasm:requireNative, linkedImageStorage:true })
        : materializeIrV2UnkGlobals(post.text, { autoWasm: requireNative, fileBytes, sections, readBytes, signal, allowLinkedStorageDisplay, dwarfGlobals, linkedImageStorage: true });
      if (mat?.unresolvedRelocations || mat?.unresolvedUnkCount > 0) return noteFallback('decompile', mat.unresolvedRelocations ? 'ir_v2_unresolved_global_relocation' : 'ir_v2_unresolved_unk_global');
      sharedOutput = mat?.sharedOutput;
      linkedStorageTypeUnproven = mat?.linkedStorageTypeUnproven === true;
      // REG-ELF-GOT-LOADER: a rewrite changes the name packet's byte
      // count. Even a rejected guard check may have reused WASM scratch.
      const emission = packed && displayGlobals && !mat && !mayLoadIrV2StackGuard(rawPseudocode)
        ? { ex, ptr: textPtr, length: textLen } : null;
      const text = resolveIrV2Names(mat?.text ?? post.text, symbolFor, { display: displayGlobals, autoWasm: requireNative, signal }, emission);
      applyIrV2UnkMaterialization(post, { text, addedLines: mat?.addedLines ?? 0 });
    }
    if (isRetiredEngine(ex)) return noteFallback('decompile', 'retired_during_symbol_lookup');
    const pseudocode = post.text;
    if (!allowGeneralObjcWasm && (rawName.startsWith('-[') || rawName.startsWith('+[')) && !pseudocode.includes('typedef void * id;')) {
      return noteFallback('decompile', 'unsupported_objc_name');
    }

    const rawLinemap = previous && new Map();
    if (previous) {
      const threshold = post.rawBodyStartLine >= 0 ? post.rawBodyStartLine : post.rawSigLine >= 0 ? post.rawSigLine + 2 : Infinity;
      for (const [raw,set] of previous) {
        const line=raw+post.addedLines+(raw>threshold ? post.bodyAddedLines||0 : 0);
        const old=rawLinemap.get(line);
        if (old) for (const addr of set) old.add(addr);
        else rawLinemap.set(line,set);
      }
    }

    const rawLines = post.lines || pseudocode.split('\n');
    const plan=originalPlan && pseudocode===rawPseudocode ? originalPlan :
      decompileDisplayPlan(ex,post,rawLines,rawLossFlags,rawHadUnknownArgs,false,requireNative);
    if (!plan) return noteFallback('decompile','invalid_display_plan');
    // REG-RETURN-REASON (decompile-engine-field.test.mjs). Bit 3 was an
    // aggregate. The display plan handles the low bits only. Prefer native
    // details, retaining the explicit printer diagnostic on pre-update builds.
    const details = rawLossFlags & 0x780;
    const legacyReturn = !details && (plan[1] & 8) && rawPseudocode.includes('/* unresolved GP/FP return */');
    const isLegacyOutput = !!plan[0];
    let lossFlags = plan[1] | details;
    if (details && !(details & 256)) lossFlags &= ~8;
    if (legacyReturn) {
      lossFlags |= 128;
      if (!rawPseudocode.includes('unresolved: ')) lossFlags &= ~8;
    }
    const baseAddrBig = BigInt(baseAddr);
    let addrToRow = null;
    if (Array.isArray(insns)) {
      addrToRow = new Map();
      for (let i = 0; i < insns.length; i += 1) {
        if (insns[i]?.address != null) addrToRow.set(BigInt(insns[i].address), i);
      }
    }
    const lookupRow = addrToRow
      ? (addr) => addrToRow.get(addr)
      : (addr) => {
          if (typeof addr !== 'bigint' || addr < baseAddrBig) return undefined;
          const delta = addr - baseAddrBig;
          if ((delta & 3n) !== 0n) return undefined;
          const row = Number(delta >> 2n);
          return row < count ? row : undefined;
        };

    const lines = [], sourceMap = [];
    const kinds=['blank','decl','sig','ctrl','comment','stmt'];
    let bodyLineNo=0;
    for (let idx=0;idx<rawLines.length;++idx) {
      const flags=plan[3+2*idx], prefix=plan[4+2*idx];
      const kind=kinds[flags&7], text=rawLines[idx];
      const origin=(flags>>>9)&3, first=(flags>>>11)&3;
      if (!kind || prefix>text.length || flags>8191 || origin===3 || first===3)
        return noteFallback('decompile','invalid_display_row');
      const trimmed=text.slice(prefix), indent=trimmed.length ? Math.floor(prefix/4) : 0;
      // IR v2 edits only shift the prelude. Keep the packed map even
      // when an overlay required reclassification of the edited text.
      const raw=idx-post.addedLines;
      const mappedSet=packed
        ? (raw>=0 && raw<rawCount && ends[raw]>(ends[raw-1]??0)
          ? addresses.subarray(ends[raw-1]??0,ends[raw]) : null)
        : rawLinemap.get(idx+1);
      const lineAddresses=origin===1 ? [baseAddrBig] : origin===2 && mappedSet ? Array.from(mappedSet) : [];
      const firstAddr=first===1 ? baseAddrBig : first===2 ? (mappedSet?.values().next().value ?? null) : null;
      const lineRows=lineAddresses.map(lookupRow).filter(r=>r!==undefined);
      lines.push({
        kind,
        indent,
        text: trimmed,
        row: firstAddr != null ? (lookupRow(firstAddr) ?? null) : null,
        addr: firstAddr,
        address: firstAddr,
        source: { addresses: lineAddresses, rows: lineRows },
        note: null,
      });

      if (flags&128) {
        bodyLineNo+=1;
        const foldedExtra=flags&256 ? 2 : 0;
        const addresses=lineAddresses.slice(), rows=lineRows.slice();
        sourceMap.push({
          outputStartLine: bodyLineNo,
          outputEndLine: bodyLineNo + foldedExtra,
          source: {
            addresses,
            rows,
            ir: [],
            ssaDefs: [],
            ssaUses: [],
            evidence: [],
          },
          kind,
        });
        bodyLineNo += foldedExtra;
      }
    }

    const lossReasonSet = new Set();
    if (linkedStorageTypeUnproven) lossReasonSet.add('linked-storage-source-type-unproven');
    const reasons=['unresolved-indirect-branch','unknown-call-arguments','dropped-tail-call',
      'unsupported-instruction','unresolved-indirect-call','cfg-incomplete','output-truncated',
      'ambiguous-return','unsupported-instruction','unresolved-post-call-value','unresolved-jump-table'];
    for (let i=0;i<reasons.length;++i) if (lossFlags&(1<<i)) lossReasonSet.add(reasons[i]);
    const lossReasons = Array.from(lossReasonSet);
    const partial = lossReasons.length > 0;
    const completeness = partial ? 'partial' : 'complete';

    recordWasmCall('decompile');
    return isLegacyOutput
      ? { pseudocode, lines, sourceMap: undefined, lossFlags, lossReasons, partial, completeness, uncertainCallPc, userContextApplied, emitterId: wasmEmitterId }
      : { pseudocode, lines, sourceMap, lossFlags, lossReasons, partial, completeness, uncertainCallPc, userContextApplied, emitterId: wasmEmitterId, ...(sharedOutput ? {sharedOutput} : {}) };
  } catch (err) {
    if (err?.code === 'AUTO_WASM_REQUIRED' || err?.name === 'AbortError') throw err;
    return noteWasmFailure('decompile', ex, err);
  }
}

// ---------------------------------------------------------------------------
// Shared Engine Scratch + Decompiler Output Helpers (Wave 8)
// ---------------------------------------------------------------------------
// REG-IDA-DISPLAY-COMPAT. A source-only update can still be paired with
// the preceding engine until the generated release lands. Keep that
// engine's manual line metadata. Automatic requests require native op 24.
function previousDisplayPlan(post,lines,raw,hadUnknown) {
  const plan=new Uint32Array(3+2*lines.length);
  const legacy=!lines.some(t=>/^\s*uint128\s+q\d+\s*=\s*0;/.test(t)) && lines.some(t=>
    t.includes('// … ほかに ') || t.includes('*(uint128 *)') || t.includes('__builtin_trap();   // ここに来たら異常') ||
    /^\s*(?:u?int(?:8|16|32|64|128)(?:_t)?|float|double)\s+[xw]\d+;/.test(t));
  plan[0]=Number(legacy);
  plan[1]=raw&(1|4|8|32|64);
  if (post.text.includes('/* unresolved indirect branch')) plan[1]|=1;
  if (((raw&2) && !hadUnknown) || post.hasUnprovenCallArgs===true || post.text.includes('/* arguments unknown */')) plan[1]|=2;
  if ((raw&16) && /\/\*\s*(?:unresolved\s+indirect|indirect\s+call|blr\b)/i.test(post.text)) plan[1]|=16;
  const masked=maskCCodeForUnkScan(post.text).split('\n');
  const declaration=/^(?:const\s+)?(?:u?int(?:8|16|32|64|128)(?:_t)?|float|double|vector128|void\s*\*|id|int|unsigned\s+int|long|char)\s+\*?[A-Za-z_]\w*(?:\s*\[[^\]]*\])?(?:\s*,\s*\*?[A-Za-z_]\w*(?:\s*\[[^\]]*\])?)*(?:\s*=\s*[^;]+)?\s*;$/;
  let depth=0,seen=false,pending=false,helper=false;
  for (let i=0;i<lines.length;++i) {
    const t=lines[i].trimStart(), code=masked[i] || '';
    const open=code.split('{').length-1, close=code.split('}').length-1;
    const pre=!seen && (helper || pending || depth>0 || i<post.outerSigLine ||
      /^(?:\/\*|typedef |#|static |extern |_Alignas\()/.test(t) || t.endsWith(';'));
    let kind;
    if (pre && !helper && /^static\s+inline\b/.test(t)) {
      kind=1;
      if (open) { helper=true; pending=false; }
      else if (!t.endsWith(';')) pending=true;
    } else if (pre && pending) {
      kind=open ? 3 : t ? 1 : 0;
      if (open) helper=true;
      if (open || t.endsWith(';')) pending=false;
    } else if (pre && !helper) kind=1;
    else if (!pre && !seen) { kind=2; seen=true; }
    else if (!t) kind=0;
    else if (/^(?:[{}]$|(?:if|while|for|switch)[ (]|} else|else|continue;$|break;$|goto |do )/.test(t) ||
        (!pre && legacy && /^(?:return;$|return |__builtin_trap\(\))/.test(t))) kind=3;
    else if (/^\/[/*]/.test(t)) kind=4;
    else kind=depth===1 && !open && !close && declaration.test(t) ? 1 : 5;
    depth=Math.max(0,depth+open-close);
    if (!depth) helper=false;
    const brace=kind===3 && ['{','}','} else {','else {'].includes(t);
    const synth=legacy && kind===5 && /^x\d+\s*=\s*a\d+;$/.test(t);
    const excluded=pre || kind===1 || kind===4 || !kind || brace || synth;
    const origin=pre || (legacy ? kind===1 && !/\bvar_/.test(t) : kind===2) ? 1 :
      !legacy && kind!==4 && kind && !brace ? 2 : 0;
    const mapped=!legacy && !pre && (kind!==1 || /^uint64\s+x\d+\s*=\s*a[1-8];$/.test(t) ||
      !/\b(?:local_|var_|call_|self\b|a[1-8]\b)/.test(t));
    const folded=kind===5 && /^\*\([^)]+\)\(.*\)\s*[-+]=\s*/.test(t);
    plan[3+2*i]=kind | (origin<<9) | ((excluded?0:kind===2?1:2)<<11) | (mapped?128:0) | (folded?256:0);
    plan[4+2*i]=lines[i].length-t.length;
  }
  return plan;
}

function decompileDisplayPlan(ex,post,lines,rawLossFlags,hadUnknown,resident,autoWasm) {
  const domain='ida_display';
  if (isRetiredEngine(ex) || typeof ex.hex_ida_cleanup!=='function') return null;
  const n=lines.length, prefix=12+8*n;
  const text=resident ? '' : post.text;
  const count=resident ? ex.hex_engine_decompile_get_linemap_count?.() ?? 0 : 0;
  const size=resident ? 16+12*n+16*count : Math.min(8388608,prefix+3*text.length);
  if (size>8388608 || count<0 || count>32768) return null;
  if (!n || prefix+text.length>size || !resetScratchSafe(ex,domain)) return null;
  let result=null;
  try {
    const ptr=allocEngineScratch(ex,size);
    if (!ptr) return null;
    const buffer=ex.memory.buffer, plan=new Uint32Array(buffer,ptr,prefix/4);
    plan[0]=Math.max(0,post.outerSigLine || 0);
    plan[1]=rawLossFlags;
    const options=Number(hadUnknown) | (post.hasUnprovenCallArgs===true ? 2 : 0);
    plan[2]=options | (resident ? 4 : 0);
    let length=0xffffffff;
    if (!resident) {
      const encoded=textEncoder.encodeInto(text,new Uint8Array(buffer,ptr+prefix,size-prefix));
      if (encoded.read!==text.length) return null;
      length=encoded.written;
    }
    const used=ex.hex_ida_cleanup(ptr,size,n,length,24);
    if (used===n && (plan[0]>1 || plan[1]>127)) return null;
    if (used===n && resident) {
      // #10195 (wasm-first-migration.test.mjs): a line count without
      // packed metadata used to trigger JS map and signature reconstruction.
      if ((plan[2]&~8)!==(options|4)) return null;
      const ends=new Uint32Array(buffer,ptr+prefix,n);
      let last=0;
      for (const end of ends) {
        if (end<last || end>count) return null;
        last=end;
      }
      if (count && !last) return null;
      result=new Uint32Array(buffer,ptr,((4+3*n)&~1)+2*last).slice();
    } else if (used===n) result=plan.slice();
    else if (!autoWasm && used===-1) {
      // Distinguish an older engine from a rejected source packet. An
      // empty single line always fits in the first 20 bytes of the lease.
      plan.fill(0,0,5);
      const probe=ex.hex_ida_cleanup(ptr,20,1,0,24);
      if (probe===-1) result=false;
      else if (resident && probe===1 && plan[2]===0) {
        // The intermediate engine can classify lines but has no packed
        // source map. Retry its native plan only on the manual path.
        plan[0]=Math.max(0,post.outerSigLine || 0);
        plan[1]=rawLossFlags;
        plan[2]=options;
        if (ex.hex_ida_cleanup(ptr,size,n,length,24)===n) result=plan.slice();
      }
    }
  } catch (error) {
    // Retire trapped exports before the reset guard can call them again.
    return noteWasmFailure(domain,ex,error);
  } finally {
    if (!resetScratchSafe(ex,domain)) result=null;
  }
  if (result===false) return previousDisplayPlan(post,lines,rawLossFlags,hadUnknown);
  if (result) recordWasmCall(domain);
  return result;
}

function allocEngineScratch(ex, bytes) {
  if (typeof ex.hex_engine_scratch_alloc === 'function') return ex.hex_engine_scratch_alloc(bytes);
  return allocScratch(ex, bytes);
}

function resetEngineScratch(ex) {
  if (typeof ex.hex_engine_scratch_reset === 'function') ex.hex_engine_scratch_reset();
  else resetScratch(ex);
}

export const MAX_DISPLAY_ELF_BYTES = 1024 * 1024;

// REG-ELF-LOCAL-BSS (wasm-ir-v2-unk-globals): one bounded request per
// standalone function. Never infer object size from a section or its name.
export function wasmElfLocalBssSizes(file, addresses, options = {}) {
  if (!(file instanceof Uint8Array) || file.length < 64 || file.length > MAX_DISPLAY_ELF_BYTES ||
      !Array.isArray(addresses) || !addresses.length || addresses.length > 32 ||
      addresses.some(a => typeof a !== 'bigint' || a <= 0n || a > 0xffffffffffffffffn)) return null;
  const unavailable = () => {
    if (options.autoWasm || options.engineOnly) autoWasmRequired('decompile', 'hex_engine_elf_local_bss_sizes');
    return null;
  };
  // #10308: disabling WASM for a valid automatic request is an engine
  // refusal, not evidence that the object has no size (bridge parity test).
  if (getEngineMode(options) === 'js') return unavailable();
  const ex = getHexEngineExportsSafe(options);
  if (!ex?.hex_engine_elf_local_bss_sizes) {
    noteFallback('decompile', 'elf_bss_unavailable');
    return unavailable();
  }
  let result = null;
  try {
    resetEngineScratch(ex);
    const count = addresses.length;
    const rows = allocEngineScratch(ex, count * 8);
    const image = allocEngineScratch(ex, file.length);
    if (!rows || !image) {
      noteFallback('decompile', 'elf_bss_oom');
      return unavailable();
    }
    new Uint8Array(ex.memory.buffer, image, file.length).set(file);
    const view = new DataView(ex.memory.buffer);
    for (let i = 0; i < count; ++i) view.setBigUint64(rows + i * 8, addresses[i], true);
    if (ex.hex_engine_elf_local_bss_sizes(image, file.length, rows, count) !== HEX_OK) {
      noteFallback('decompile', 'elf_bss_status');
      return unavailable();
    }
    result = new Map();
    for (let i = 0; i < count; ++i) {
      const size = view.getBigUint64(rows + i * 8, true);
      if (size && size <= 65536n) result.set(addresses[i], Number(size));
    }
  } catch (error) {
    noteWasmFailure('decompile', ex, error);
    return unavailable();
  } finally {
    // #10308 PR10308-BSS-CLEANUP: a reset failure retires the result,
    // even if the engine had already reported an otherwise valid extent.
    if (!resetScratchSafe(ex, 'decompile')) result = null;
  }
  if (!result) return unavailable();
  recordWasmCall('decompile');
  return result;
}

// REG-ELF-DISPLAY-STRINGS: ask the AST display resolver for both legacy
// global_ operands and line notes. Never guess a string on a failed lookup.
const DISPLAY_BATCH = 512;
const DISPLAY_RANGES = 1024;

function queryElfDisplayStrings(file, addresses, size, windows, contexts) {
  const ex = getHexEngineExportsSafe();
  if (!ex?.hex_engine_elf_display_strings) return noteFallback('decompile', 'elf_display_unavailable');
  if (!(file instanceof Uint8Array) || !file.length || file.length > MAX_DISPLAY_ELF_BYTES ||
      !Array.isArray(addresses) || !addresses.length) return null;
  try {
    resetEngineScratch(ex);
    const image = allocEngineScratch(ex, file.length);
    const count = Math.min(addresses.length, DISPLAY_BATCH);
    const rows = allocEngineScratch(ex, count * 8);
    const ranges = windows ? allocEngineScratch(ex, 8 + DISPLAY_RANGES * 16) : 0;
    const uses = contexts?.length ? allocEngineScratch(ex, contexts.length) : 0;
    if (uses) new Uint8Array(ex.memory.buffer, uses, contexts.length).set(contexts);
    if (!image || !rows || (windows && !ranges)) return noteFallback('decompile', 'elf_display_oom');
    new Uint8Array(ex.memory.buffer, image, file.length).set(file);
    const view = new DataView(ex.memory.buffer);
    if (windows) {
      view.setUint32(ranges, windows.length, true);
      for (const [i, { offset, length, packed }] of windows.entries()) {
        const at = ranges + 8 + i * 16;
        view.setBigUint64(at, BigInt(offset), true);
        view.setUint32(at + 8, length, true);
        view.setUint32(at + 12, packed, true);
      }
    }
    const result = new Map();
    const missing = new Map();
    const tables = [];
    const spans = [];
    for (let i = 0; i < count; ++i) view.setBigUint64(rows + i * 8, addresses[i], true);
    if (ex.hex_engine_elf_display_strings(image, file.length, rows, count, BigInt(size), ranges,
        uses, uses ? contexts.length : 0) !== HEX_OK) return null;
    recordWasmCall('decompile');
    if (windows) {
      const want = view.getUint32(ranges + 4, true);
      if (want > DISPLAY_RANGES) return null;
      for (let i = windows.length; i < want; ++i) {
        const at = ranges + 8 + i * 16;
        const offset = Number(view.getBigUint64(at, true));
        const length = view.getUint32(at + 8, true);
        if (!Number.isSafeInteger(offset) || !length || offset > size - length) return null;
        const kind = view.getUint32(at + 12, true);
        if (!kind) missing.set(offset, Math.max(missing.get(offset) ?? 0, length));
        else tables.push({ offset, length, kind });
      }
    }
    if (missing.size) return { result, missing, tables, spans };
    for (let i = 0; i < count; ++i) {
      const offset = view.getUint32(rows + i * 8, true);
      const length = view.getUint32(rows + i * 8 + 4, true);
      if (length && offset + length <= file.length) {
        result.set(addresses[i], textDecoder.decode(file.subarray(offset, offset + length)));
        if (windows) spans.push(addresses[i], BigInt(length + 1));
      }
    }
    return { result, missing, tables, spans };
  } catch (err) {
    return noteWasmFailure('decompile', ex, err);
  }
}

// 48 KiB is divisible by both ELF64 record sizes (16 and 24).
// The native plan caps all tables together at 262144 records. Copy
// each filtered result back before another asynchronous read.
async function filterElfDisplayStrings(file, query, cancelled) {
  const { result, tables, spans } = query;
  if (!tables.length || !result.size) return result;
  const ex = getHexEngineExportsSafe();
  if (!ex?.hex_engine_elf_display_filter) return null;
  // Keep the little-endian pairs outside scratch across asynchronous reads.
  const rows = new Uint8Array(spans.length * 8);
  const pairsView = new DataView(rows.buffer);
  for (let i = 0; i < spans.length; ++i) pairsView.setBigUint64(i * 8, spans[i], true);
  for (const { offset, length, kind } of tables) {
    for (let pos = offset; pos < offset + length; pos += 49152) {
      if (cancelled()) return null;
      const end = Math.min(pos + 49152, offset + length);
      const bytes = file instanceof Uint8Array ? file.subarray(pos, end)
        : new Uint8Array(await file.slice(pos, end).arrayBuffer());
      if (cancelled() || bytes.length !== end - pos) return null;
      resetEngineScratch(ex);
      const data = allocEngineScratch(ex, bytes.length);
      const pairs = allocEngineScratch(ex, rows.byteLength);
      if (!data || !pairs) return noteFallback('decompile', 'elf_display_filter_oom');
      new Uint8Array(ex.memory.buffer, data, bytes.length).set(bytes);
      new Uint8Array(ex.memory.buffer, pairs, rows.byteLength).set(rows);
      if (ex.hex_engine_elf_display_filter(data, bytes.length, kind, pairs, spans.length / 2) !== HEX_OK) return null;
      rows.set(new Uint8Array(ex.memory.buffer, pairs, rows.byteLength));
      recordWasmCall('decompile');
    }
  }
  for (let i = 0; i < spans.length; i += 2) {
    if (!pairsView.getBigUint64((i + 1) * 8, true)) result.delete(spans[i]);
  }
  return result;
}

export function wasmElfDisplayStrings(file, addresses) {
  return queryElfDisplayStrings(file, addresses, file?.length, null)?.result ?? null;
}

// A large File never crosses the bridge in full. The engine requests
// metadata and string spans by file offset. Copy out each plan before
// awaiting I/O since the shared scratch arena can be reused in between.
export async function wasmReadElfDisplayStrings(file, addresses, cancelled, uses = null) {
  const buffer = file instanceof Uint8Array;
  const size = buffer ? file.length : file.size;
  if (!Number.isSafeInteger(size) || size < 64 || !addresses.length || cancelled()) return null;
  const encoded = uses?.size ? textEncoder.encode(addresses.map(addr => {
    const sites = uses.get(addr);
    return sites && sites.size <= 64 && !sites.has('') ? [...sites].join('\x02') : '';
  }).join('\0') + '\0') : null;
  const contexts = encoded?.length <= 131072 ? encoded : null;
  if (size <= MAX_DISPLAY_ELF_BYTES) {
    const bytes = buffer ? file : new Uint8Array(await file.slice(0, size).arrayBuffer());
    if (cancelled() || bytes.length !== size) return null;
    return queryElfDisplayStrings(bytes, addresses, size, null, contexts)?.result ?? null;
  }
  const packed = new Uint8Array(MAX_DISPLAY_ELF_BYTES);
  const windows = [];
  let used = 0;
  let requests = new Map([[0, 64]]);
  // Header, program/section tables, names, dynamic segment, then text.
  for (let round = 0; round < 5; ++round) {
    for (const [offset, length] of requests) {
      if (cancelled() || length > packed.length - used || windows.length >= DISPLAY_RANGES) return null;
      const bytes = buffer ? file.subarray(offset, offset + length)
        : new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      if (cancelled() || bytes.length !== length) return null;
      windows.push({ offset, length, packed: used });
      packed.set(bytes, used);
      used += length;
    }
    const query = queryElfDisplayStrings(packed.subarray(0, used), addresses, size, windows, contexts);
    if (!query) return null;
    if (!query.missing.size) return filterElfDisplayStrings(file, query, cancelled);
    requests = query.missing;
  }
  return null;
}

function normalizeDecompileSymbolName(funcName, domain) {
  const rawName = typeof funcName === 'string' ? funcName : '';
  if (rawName.startsWith('-[') || rawName.startsWith('+[')) {
    return { ok: false, reason: 'unsupported_objc_name', name: '' };
  }
  if (rawName.length === 0) {
    return { ok: true, reason: null, name: '' };
  }
  const nameStr = rawName.replace(/^_+/, '').replace(/[^A-Za-z0-9_]/g, '_');
  if (nameStr.length === 0 || /^[0-9]/.test(nameStr)) {
    return { ok: false, reason: 'unsupported_symbol_name', name: '' };
  }
  return { ok: true, reason: null, name: nameStr, domain };
}

function readDecompileLinemap(mem, lmPtr, lmCount) {
  const rawLinemap = new Map();
  if (lmPtr && lmCount > 0) {
    const dv = new DataView(mem);
    for (let i = 0; i < lmCount; i += 1) {
      const off = lmPtr + i * SIZEOF_HEX_LINEMAP_ENTRY;
      const lineNo = dv.getUint32(off, true);
      const address = dv.getBigUint64(off + 8, true);
      let set = rawLinemap.get(lineNo);
      if (!set) {
        set = new Set();
        rawLinemap.set(lineNo, set);
      }
      set.add(address);
    }
  }
  return rawLinemap;
}

function buildDecompiledLinesAndSourceMap(pseudocode, rawLinemap, baseAddrBig, addrToRow) {
  const rawLines = pseudocode.split('\n');
  const lines = [];
  const sourceMap = [];
  let bodyLineNo = 0;
  let seenSig = false;
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const text = rawLines[idx];
    const trimmed = text.trimStart();
    const indent = Math.floor((text.length - trimmed.length) / 4);
    const isPrelude = !seenSig && (trimmed.startsWith('/*') || trimmed.startsWith('typedef ') || trimmed.startsWith('#'));
    let kind;
    if (isPrelude) {
      kind = 'decl';
    } else if (!seenSig) {
      kind = 'sig';
      seenSig = true;
    } else if (
      trimmed === '{' || trimmed === '}' || trimmed.startsWith('if ')
      || trimmed.startsWith('while ') || trimmed.startsWith('} else')
    ) {
      kind = 'ctrl';
    } else {
      kind = 'stmt';
    }

    const mappedEntry = rawLinemap.get(idx + 1);
    const mappedAddrs = mappedEntry ? (Array.isArray(mappedEntry) ? mappedEntry : Array.from(mappedEntry)) : [];
    const firstAddr = isPrelude || kind === 'decl' ? null : (kind === 'sig' ? baseAddrBig : (mappedAddrs[0] ?? null));
    const lineAddresses = isPrelude || kind === 'sig'
      ? [baseAddrBig]
      : (kind === 'ctrl' && (trimmed === '{' || trimmed === '}'))
        ? []
        : mappedAddrs.slice();
    const lineRows = lineAddresses
      .map((a) => addrToRow.get(a))
      .filter((r) => r !== undefined);
    lines.push({
      kind,
      indent,
      text: trimmed,
      row: firstAddr != null ? (addrToRow.get(firstAddr) ?? null) : null,
      addr: firstAddr,
      address: firstAddr,
      source: { addresses: lineAddresses, rows: lineRows },
      note: null,
    });

    if (!isPrelude) {
      bodyLineNo += 1;
      const addresses = kind === 'sig'
        ? [baseAddrBig]
        : (kind === 'ctrl' && (trimmed === '{' || trimmed === '}'))
          ? []
          : mappedAddrs.slice();
      const rows = addresses
        .map((a) => addrToRow.get(a))
        .filter((r) => r !== undefined);
      sourceMap.push({
        outputStartLine: bodyLineNo,
        outputEndLine: bodyLineNo,
        source: {
          addresses,
          rows,
          ir: [],
          ssaDefs: [],
          ssaUses: [],
          evidence: [],
        },
        kind,
      });
    }
  }
  return { lines, sourceMap };
}

// ---------------------------------------------------------------------------
// x86_64 Decompiler WASM Bridge (Wave 8)
// ---------------------------------------------------------------------------
function resolveX86_64AbiId(abiId, abi) {
  const parseHint = (v) => {
    if (v == null || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v)) return (v >>> 0) === 1 ? 1 : 0;
    const norm = String(v).trim().toLowerCase();
    if (norm === '') return null;
    if (norm === '1') return 1;
    if (norm === '0') return 0;
    if (
      norm === 'microsoft-x64'
      || norm === 'microsoft-vectorcall'
      || norm === 'win64'
      || norm === 'ms64'
      || norm === 'windows'
      || norm === 'pe'
      || norm === 'pe32+'
      || norm === 'coff'
      || norm === 'msvc'
      || norm === 'mingw64'
      || norm === 'mingw'
      || norm === 'ms_x64'
      || norm === 'ms-x64'
    ) {
      return 1;
    }
    return 0;
  };
  const fromId = parseHint(abiId);
  if (fromId != null) return fromId;
  const fromAbi = parseHint(abi);
  return fromAbi != null ? fromAbi : 0;
}

export const X86_64_DECOMPILE_MAX_BYTES = 32768;

function cleanX86_64SymbolName(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s) return '';
  if (s.endsWith('@plt')) s = s.slice(0, -4);
  if (s.startsWith('imp.')) s = s.slice(4);
  else if (s.startsWith('__imp_')) s = s.slice(6);
  else if (s.startsWith('j_')) s = s.slice(2);
  const atIdx = s.indexOf('@@');
  if (atIdx > 0) s = s.slice(0, atIdx);
  return s.trim();
}

function collectX86_64ExternalContext(ex, {
  autoWasm,
  bytes,
  baseAddrBig,
  funcName = '',
  resolvedAbiId,
  symbolFor,
  readBytes,
  fileBytes,
  sections,
}) {
  if (typeof ex.hex_x86_64_ctx_reset !== 'function') return null;
  const decoded = wasmDecodeX86_64Batch(bytes, baseAddrBig);
  if (!Array.isArray(decoded) || decoded.length === 0) return null;

  const callTargets = new Set();
  const directCallTargets = new Set();
  const ripTargets = new Set();
  const rodataTargets = new Set();
  const fnEnd = baseAddrBig + BigInt(bytes.length);

  for (let i = 0; i < decoded.length; i += 1) {
    const d = decoded[i];
    if (!d || !d.valid) continue;
    const isCallOrJmp = d.kind === 11 || d.kind === 9;
    if (isCallOrJmp && (d.flags & 128) !== 0 && d.target > 0n) {
      if (d.kind === 11 || d.target < baseAddrBig || d.target >= fnEnd) {
        callTargets.add(d.target);
        directCallTargets.add(d.target);
      }
    }
    if ((d.flags & 16) !== 0) {
      const ripTarget = BigInt.asUintN(64, d.pc + BigInt(d.length) + d.disp);
      if (ripTarget > 0n) {
        ripTargets.add(ripTarget);
        if (isCallOrJmp) callTargets.add(ripTarget);
        rodataTargets.add(ripTarget);
      }
    }
  }

  // REG-X86-EDIT: the same editable byte view may now contain a different
  // RELA addend, symbol or section layout. Read the current call's dynamic
  // records and RIP slots without building the static function index.
  const elfInfo = parseElf64SectionsAndRelocs(fileBytes, { x86:{ base:baseAddrBig, ripTargets }, options:{autoWasm} });
  const binCtx = { readBytes, fileBytes, sections, elfInfo };
  const symbols = [];
  const seenSym = new Set();

  const tryInferArity = (targetAddr) => {
    if (typeof ex.hex_x86_64_infer_arity !== 'function') return -1;
    const calleeBytes = readBinaryBytesAt(targetAddr, 512, binCtx);
    if (!calleeBytes || calleeBytes.length === 0) return -1;
    try {
      resetEngineScratch(ex);
      const ptr = allocEngineScratch(ex, calleeBytes.length);
      if (!ptr) return -1;
      new Uint8Array(ex.memory.buffer, ptr, calleeBytes.length).set(calleeBytes);
      return ex.hex_x86_64_infer_arity(ptr, calleeBytes.length, resolvedAbiId);
    } catch {
      recordFallback('x86_64_decompile:infer_arity');
      return -1;
    }
  };

  const cleanSelfName = cleanX86_64SymbolName(funcName || '');
  let baseSymName = '';
  if (typeof symbolFor === 'function') {
    try { baseSymName = cleanX86_64SymbolName(symbolFor(baseAddrBig) || ''); } catch { recordFallback('x86_64_decompile:ctx_lookup'); }
  }
  if (!baseSymName && elfInfo?.dynsymAddrToName?.has(baseAddrBig)) {
    baseSymName = cleanX86_64SymbolName(elfInfo.dynsymAddrToName.get(baseAddrBig));
  }
  const isPltStubBytes = (b) => {
    if (!b || b.length < 2) return false;
    if (b[0] === 0xff && b[1] === 0x25) return true;
    if (b.length >= 3 && b[0] === 0xf2 && b[1] === 0xff && b[2] === 0x25) return true;
    if (b.length >= 6 && b[0] === 0xf3 && b[1] === 0x0f && b[2] === 0x1e && b[3] === 0xfa) {
      if (b[4] === 0xff && b[5] === 0x25) return true;
      if (b.length >= 7 && b[4] === 0xf2 && b[5] === 0xff && b[6] === 0x25) return true;
    }
    return false;
  };
  for (const addr of callTargets) {
    if (seenSym.has(addr)) continue;
    let rawName = '';
    if (typeof symbolFor === 'function') {
      try { rawName = symbolFor(addr) || ''; } catch { recordFallback('x86_64_decompile:ctx_lookup'); }
    }
    const cleanName = rawName.startsWith('.') ? '' : cleanX86_64SymbolName(rawName);
    const isPltName = /@plt$/i.test(rawName) || /^(imp\.|__imp_|j_)/i.test(rawName);
    const isSelfPlt = Boolean(
      cleanName && (
        (cleanSelfName && cleanName === cleanSelfName)
        || (baseSymName && cleanName === baseSymName)
      )
    );
    let arity = -1;
    const flags = isSelfPlt ? HEX_X86_SYM_FLAG_SELF : 0;
    if (!isSelfPlt && !isPltName && directCallTargets.has(addr) && addr !== baseAddrBig && (!cleanName || !/^(puts|printf|fprintf|sprintf|snprintf|strlen|strcmp|strncmp|strcpy|strncpy|memcpy|memmove|memset|memcmp|malloc|calloc|realloc|free|exit|_exit|abort|atoi|atol|strtol|strtoul|putchar|getchar|fopen|fclose|fread|fwrite|qsort|bsearch)$/.test(cleanName))) {
      const peek = readBinaryBytesAt(addr, 8, binCtx);
      if (!isPltStubBytes(peek)) {
        arity = tryInferArity(addr);
      }
    }
    if (cleanName || flags !== 0 || arity >= 0) {
      seenSym.add(addr);
      symbols.push({ addr, name: cleanName || `sub_${addr.toString(16)}`, arity, flags });
    }
  }

  const strings = [];
  const seenStrAddr = new Set();
  const isReadOnlyDataAddr = (addr) => {
    if (elfInfo && Array.isArray(elfInfo.secs) && elfInfo.secs.length > 0) {
      for (const sec of elfInfo.secs) {
        if (sec.size > 0n && addr >= sec.addr && addr < sec.addr + sec.size) {
          const writable = (sec.flags & 1n) !== 0n;
          const nm = sec.name || '';
          if (writable || nm.startsWith('.got') || nm.startsWith('.data') || nm.startsWith('.bss')) {
            return false;
          }
          return true;
        }
      }
      return false;
    }
    if (Array.isArray(sections) && sections.length > 0) {
      for (const sec of sections) {
        const va = BigInt(sec.vaddr ?? sec.vmAddr ?? sec.address ?? sec.addr ?? 0);
        const sz = BigInt(sec.size ?? sec.fileSize ?? 0);
        if (sz > 0n && addr >= va && addr < va + sz) {
          const nm = String(sec.name || '').toLowerCase();
          if (nm.includes('got') || nm.includes('bss') || (nm.includes('data') && !nm.includes('rodata') && !nm.includes('rdata'))) {
            return false;
          }
          return true;
        }
      }
    }
    return false;
  };
  const relOffsetSet = new Set();
  if (elfInfo && Array.isArray(elfInfo.relativeRelocs)) {
    for (const rr of elfInfo.relativeRelocs) relOffsetSet.add(rr.offset);
  }
  const rodata = [];
  for (const addr of ripTargets) {
    const gotRel = elfInfo?.symbolRelocs?.get(addr) || null;
    const isRo = !gotRel && !relOffsetSet.has(addr) && isReadOnlyDataAddr(addr);
    if (!seenSym.has(addr) && gotRel && gotRel.name) {
      const cleanGot = cleanX86_64SymbolName(gotRel.name);
      if (cleanGot) {
        seenSym.add(addr);
        // Only R_X86_64_64 uses S + A. GLOB_DAT and JUMP_SLOT use S.
        const addend = gotRel.type === 1 ? gotRel.addend : 0n;
        symbols.push({ addr, name: cleanGot, arity: -1, flags: HEX_X86_SYM_FLAG_DATA, addend });
      }
    } else if (!seenSym.has(addr) && typeof symbolFor === 'function') {
      let rawName = '';
      try { rawName = symbolFor(addr) || ''; } catch { recordFallback('x86_64_decompile:ctx_lookup'); }
      const cleanName = rawName.startsWith('.') ? '' : cleanX86_64SymbolName(rawName);
      if (cleanName) {
        seenSym.add(addr);
        const isLocalRo = isRo && elfInfo && !elfInfo.dynsymExportedAddrs.has(addr);
        symbols.push({ addr, name: cleanName, arity: -1, flags: isLocalRo ? HEX_X86_SYM_FLAG_RODATA : 0 });
      }
    }
    if (isRo) {
      const str = readCStringFromBinary(addr, { fileBytes, elfInfo, sections, readBytes, escape: false });
      if (typeof str === 'string' && (str.length >= 2 || (str.length === 1 && str.charCodeAt(0) >= 0x20 && str.charCodeAt(0) <= 0x7e))) {
        if (!seenStrAddr.has(addr)) {
          seenStrAddr.add(addr);
          strings.push({ addr, str });
        }
      }
      if (rodataTargets.has(addr)) {
        const raw = readBinaryBytesAt(addr, 256, binCtx);
        if (raw && raw.length >= 1) {
          const rawCopy = new Uint8Array(raw);
          rodata.push({ addr, bytes: rawCopy });
          if (rawCopy.length >= 8) {
            const dv = new DataView(rawCopy.buffer, rawCopy.byteOffset, rawCopy.byteLength);
            const nq = Math.min(32, Math.floor(rawCopy.length / 8));
            for (let qi = 0; qi < nq && strings.length < 128; qi += 1) {
              const pv = dv.getBigUint64(qi * 8, true);
              if (pv < 0x10000n || seenStrAddr.has(pv) || !isReadOnlyDataAddr(pv)) continue;
              const pstr = readCStringFromBinary(pv, { fileBytes, elfInfo, sections, readBytes, escape: false });
              if (typeof pstr === 'string' && (pstr.length >= 2 || (pstr.length === 1 && pstr.charCodeAt(0) >= 0x20 && pstr.charCodeAt(0) <= 0x7e))) {
                seenStrAddr.add(pv);
                strings.push({ addr: pv, str: pstr });
              }
            }
          }
        }
      }
    }
  }

  const coldBranchTargets = new Set();
  for (let i = 0; i < decoded.length; i += 1) {
    const d = decoded[i];
    if (!d || !d.valid) continue;
    if ((d.kind === 9 || d.kind === 10) && (d.flags & 128) !== 0 && d.target > 0n) {
      if (d.target < baseAddrBig || d.target >= fnEnd) {
        coldBranchTargets.add(d.target);
      }
    }
  }

  return { symbols, strings, rodata, coldBranchTargets, elfInfo };
}

function tryResolveColdReturnStub(targetAddr, binCtx) {
  const b = readBinaryBytesAt(targetAddr, 16, binCtx);
  if (!b || b.length < 2) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // mov eax, imm32; ret
  if (b.length >= 6 && b[0] === 0xb8 && b[5] === 0xc3) {
    const val = view.getUint32(1, true);
    return `0x${val.toString(16)}ULL`;
  }
  // or eax, -1 (imm8 0xff); ret
  if (b.length >= 4 && b[0] === 0x83 && b[1] === 0xc8 && b[2] === 0xff && b[3] === 0xc3) {
    return '0xffffffffULL';
  }
  // or rax, -1 (imm8 0xff); ret
  if (b.length >= 5 && b[0] === 0x48 && b[1] === 0x83 && b[2] === 0xc8 && b[3] === 0xff && b[4] === 0xc3) {
    return '0xffffffffffffffffULL';
  }
  // xor eax, eax; ret
  if (b.length >= 3 && b[0] === 0x31 && b[1] === 0xc0 && b[2] === 0xc3) {
    return '0ULL';
  }
  // xor rax, rax; ret
  if (b.length >= 4 && b[0] === 0x48 && b[1] === 0x31 && b[2] === 0xc0 && b[3] === 0xc3) {
    return '0ULL';
  }
  // mov rax, imm32 (sign-extended); ret
  if (b.length >= 8 && b[0] === 0x48 && b[1] === 0xc7 && b[2] === 0xc0 && b[7] === 0xc3) {
    const val = BigInt.asUintN(64, BigInt(view.getInt32(3, true)));
    return `0x${val.toString(16)}ULL`;
  }
  // mov rax, imm64; ret
  if (b.length >= 11 && b[0] === 0x48 && b[1] === 0xb8 && b[10] === 0xc3) {
    const val = view.getBigUint64(2, true);
    return `0x${val.toString(16)}ULL`;
  }
  return null;
}

function inlineColdReturnStubs(pseudocode, extCtx, binCtx) {
  if (!pseudocode || !extCtx?.coldBranchTargets || extCtx.coldBranchTargets.size === 0) {
    return pseudocode;
  }
  if (!pseudocode.includes('extern uint64 sub_')) return pseudocode;
  return pseudocode.replace(
    /^extern uint64 (sub_([0-9A-Fa-f]+))\(void\);$/gm,
    (full, symName, hex) => {
      const addr = BigInt(`0x${hex}`);
      if (!extCtx.coldBranchTargets.has(addr)) return full;
      const retExpr = tryResolveColdReturnStub(addr, binCtx);
      if (!retExpr) return full;
      return `static uint64 ${symName}(void) { return ${retExpr}; }`;
    },
  );
}

export function wasmDecompileX86_64Function({
  bytes,
  autoWasm = false,
  baseAddr = 0n,
  funcName = '',
  abiId = null,
  abi = null,
  insns = null,
  symbolFor = null,
  readBytes = null,
  fileBytes = null,
  sections = null,
  functionPrototype = null,
  userOverlayOpts = null,
  _engine = null,
} = {}) {
  autoWasm ||= !!userOverlayOpts?.autoWasm;
  if (getEngineMode({ _engine }) === 'js') return noteFallback('x86_64_decompile', 'wasm_disabled');
  const ex = getHexEngineExportsSafe({ _engine });
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_engine_decompile_x86_64 !== 'function'
    || typeof ex.hex_x86_64_decomp_get_text_ptr !== 'function'
    || typeof ex.hex_x86_64_decomp_get_text_len !== 'function'
  ) {
    return noteFallback('x86_64_decompile', 'wasm_unavailable');
  }
  if (!(bytes instanceof Uint8Array)) {
    return noteFallback('x86_64_decompile', 'invalid_bytes');
  }
  if (bytes.length === 0) {
    return noteFallback('x86_64_decompile', 'empty_bytes');
  }
  if (bytes.length > X86_64_DECOMPILE_MAX_BYTES) {
    return noteFallback('x86_64_decompile', 'too_large');
  }

  const norm = normalizeDecompileSymbolName(funcName, 'x86_64_decompile');
  if (!norm.ok) {
    return noteFallback('x86_64_decompile', norm.reason);
  }

  const resolvedAbiId = resolveX86_64AbiId(abiId, abi);

  let x86CtxActive = false;
  try {
    const baseAddrBig = BigInt(baseAddr);
    const extCtx = collectX86_64ExternalContext(ex, {
      autoWasm,
      bytes,
      baseAddrBig,
      funcName,
      resolvedAbiId,
      symbolFor,
      readBytes,
      fileBytes,
      sections,
    });

    if (extCtx && typeof ex.hex_x86_64_ctx_reset === 'function') {
      ex.hex_x86_64_ctx_reset();
      x86CtxActive = true;
      if (typeof ex.hex_x86_64_ctx_add_symbol === 'function') {
        for (let i = 0; i < extCtx.symbols.length; i += 1) {
          resetEngineScratch(ex);
          const sym = extCtx.symbols[i];
          const sBuf = writeUtf8ToScratch(ex, sym.name);
          if (!sBuf) break;
          if (sym.addend) {
            // Older engines cannot represent this initializer. Keep the slot external.
            ex.hex_x86_64_ctx_add_data_relocation?.(sym.addr, sBuf.ptr, sBuf.len, sym.addend);
          } else {
            ex.hex_x86_64_ctx_add_symbol(sym.addr, sBuf.ptr, sBuf.len, sym.arity, sym.flags);
          }
        }
      }
      if (typeof ex.hex_x86_64_ctx_add_string === 'function') {
        for (let i = 0; i < extCtx.strings.length; i += 1) {
          resetEngineScratch(ex);
          const st = extCtx.strings[i];
          const sBuf = writeUtf8ToScratch(ex, st.str);
          if (!sBuf) break;
          ex.hex_x86_64_ctx_add_string(st.addr, sBuf.ptr, sBuf.len);
        }
      }
      if (typeof ex.hex_x86_64_ctx_add_rodata === 'function') {
        for (let i = 0; i < extCtx.rodata.length; i += 1) {
          resetEngineScratch(ex);
          const rd = extCtx.rodata[i];
          const rPtr = allocEngineScratch(ex, rd.bytes.length);
          if (!rPtr) break;
          new Uint8Array(ex.memory.buffer, rPtr, rd.bytes.length).set(rd.bytes);
          ex.hex_x86_64_ctx_add_rodata(rd.addr, rPtr, rd.bytes.length);
        }
      }
    }

    resetEngineScratch(ex);
    const bytesPtr = allocEngineScratch(ex, bytes.length);
    if (!bytesPtr) {
      return noteFallback('x86_64_decompile', 'oom');
    }
    new Uint8Array(ex.memory.buffer, bytesPtr, bytes.length).set(bytes);

    const name = writeUtf8ToScratch(ex, norm.name);
    if (!name) {
      return noteFallback('x86_64_decompile', 'oom');
    }

    let userCtxState = { active: false, synced: true, dirty: false };
    let status;
    let userContextApplied = false;
    let cleanupOk = true;
    try {
      userCtxState = syncUserContextToWasm(ex, userOverlayOpts, baseAddrBig, 'x86_64_decompile', autoWasm);
      if (autoWasm && !userCtxState.synced) autoWasmRequired('user_context', 'native_overlay');
      const hasBinaryContext = Boolean(symbolFor || readBytes || fileBytes || sections || autoWasm);
      const emitFlags = HEX_EMIT_FLAG_JS_PARITY | (hasBinaryContext ? HEX_X86_EMIT_FLAG_CLEAN_C : 0);
      status = ex.hex_engine_decompile_x86_64(
        bytesPtr,
        bytes.length,
        baseAddrBig,
        name.ptr,
        name.len,
        resolvedAbiId,
        emitFlags,
      );
      if (status === HEX_OK && userCtxState.active && userCtxState.synced) {
        userContextApplied = typeof ex.hex_x86_64_decomp_was_user_ctx_applied === 'function'
          ? ex.hex_x86_64_decomp_was_user_ctx_applied() === 1
          : false;
      }
    } catch (err) {
      return noteWasmFailure('x86_64_decompile', ex, err);
    } finally {
      if (x86CtxActive && typeof ex.hex_x86_64_ctx_reset === 'function') {
        cleanupOk = tryDecompileCleanup(ex, 'x86_64_decompile', 'hex_x86_64_ctx_reset', 'x86_64_ctx_reset');
        x86CtxActive = false;
      }
      if (userCtxState.active || userCtxState.dirty) {
        cleanupOk = tryDecompileCleanup(ex, 'x86_64_decompile', 'hex_engine_user_ctx_reset', 'user_ctx_reset') && cleanupOk;
      }
    }
    if (status !== HEX_OK) {
      return noteFallback('x86_64_decompile', `wasm_status_${status}`);
    }
    if (!cleanupOk) return null; // The cleanup failure is recorded above.

    const textPtr = ex.hex_x86_64_decomp_get_text_ptr();
    const textLen = ex.hex_x86_64_decomp_get_text_len();
    if (!textPtr || !textLen) {
      return noteFallback('x86_64_decompile', 'empty_wasm_output');
    }

    const mem = ex.memory.buffer;
    const rawPseudocode = textDecoder.decode(new Uint8Array(mem, textPtr, textLen));
    const pseudocode = autoWasm ? rawPseudocode : inlineColdReturnStubs(rawPseudocode, extCtx, { readBytes, fileBytes, sections, elfInfo:extCtx?.elfInfo });

    const rawLinemap = (
      typeof ex.hex_x86_64_decomp_get_linemap_ptr === 'function'
      && typeof ex.hex_x86_64_decomp_get_linemap_count === 'function'
    )
      ? readDecompileLinemap(
        mem,
        ex.hex_x86_64_decomp_get_linemap_ptr(),
        ex.hex_x86_64_decomp_get_linemap_count(),
      )
      : new Map();

    const addrToRow = new Map();
    if (Array.isArray(insns)) {
      for (let i = 0; i < insns.length; i += 1) {
        if (insns[i]?.address != null) addrToRow.set(BigInt(insns[i].address), i);
      }
    }

    const { lines, sourceMap } = buildDecompiledLinesAndSourceMap(
      pseudocode,
      rawLinemap,
      baseAddrBig,
      addrToRow,
    );

    recordWasmCall('x86_64_decompile');
    return { pseudocode, lines, sourceMap, userContextApplied };
  } catch (err) {
    return noteWasmFailure('x86_64_decompile', ex, err);
  } finally {
    // Scratch allocation and context writes can fail before the engine call.
    if (x86CtxActive) tryDecompileCleanup(ex, 'x86_64_decompile', 'hex_x86_64_ctx_reset', 'x86_64_ctx_reset');
  }
}

// ---------------------------------------------------------------------------
// x86_64 Semantic Decompiler WASM Bridge (Wave 12)
// ---------------------------------------------------------------------------
export function wasmDecompileX86_64SemanticFunction({
  bytes,
  baseAddr = 0n,
  abiId = 0,
  insns = null,
  _engine = null,
} = {}) {
  if (getEngineMode({ _engine }) === 'js') return noteFallback('x86_64_decompile', 'wasm_disabled');
  const ex = getHexEngineExportsSafe({ _engine });
  const getTextPtr = ex && typeof ex.hex_x86_64_semantic_get_text_ptr === 'function'
    ? ex.hex_x86_64_semantic_get_text_ptr
    : ex?.hex_x86_64_decomp_get_text_ptr;
  const getTextLen = ex && typeof ex.hex_x86_64_semantic_get_text_len === 'function'
    ? ex.hex_x86_64_semantic_get_text_len
    : ex?.hex_x86_64_decomp_get_text_len;
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_engine_decompile_x86_64_semantic !== 'function'
    || typeof getTextPtr !== 'function'
    || typeof getTextLen !== 'function'
  ) {
    return noteFallback('x86_64_decompile', 'wasm_unavailable');
  }
  if (!(bytes instanceof Uint8Array)) {
    return noteFallback('x86_64_decompile', 'invalid_bytes');
  }
  if (bytes.length === 0) {
    return noteFallback('x86_64_decompile', 'empty_bytes');
  }

  try {
    resetEngineScratch(ex);
    const bytesPtr = allocEngineScratch(ex, bytes.length);
    if (!bytesPtr) return noteFallback('x86_64_decompile', 'oom');
    new Uint8Array(ex.memory.buffer, bytesPtr, bytes.length).set(bytes);

    const baseAddrBig = BigInt(baseAddr);
    const status = ex.hex_engine_decompile_x86_64_semantic(
      bytesPtr,
      bytes.length,
      baseAddrBig,
      abiId >>> 0,
      0,
    );
    if (status !== HEX_OK) {
      return noteFallback('x86_64_decompile', `wasm_status_${status}`);
    }

    const textPtr = getTextPtr();
    const textLen = getTextLen();
    if (!textPtr || !textLen) {
      return noteFallback('x86_64_decompile', 'empty_wasm_output');
    }

    const mem = ex.memory.buffer;
    const pseudocode = textDecoder.decode(new Uint8Array(mem, textPtr, textLen));

    const getLinemapPtr = typeof ex.hex_x86_64_semantic_get_linemap_ptr === 'function'
      ? ex.hex_x86_64_semantic_get_linemap_ptr
      : ex.hex_x86_64_decomp_get_linemap_ptr;
    const getLinemapCount = typeof ex.hex_x86_64_semantic_get_linemap_count === 'function'
      ? ex.hex_x86_64_semantic_get_linemap_count
      : ex.hex_x86_64_decomp_get_linemap_count;
    const rawLinemap = (
      typeof getLinemapPtr === 'function'
      && typeof getLinemapCount === 'function'
    )
      ? readDecompileLinemap(mem, getLinemapPtr(), getLinemapCount())
      : new Map();

    const addrToRow = new Map();
    if (Array.isArray(insns)) {
      for (let i = 0; i < insns.length; i += 1) {
        if (insns[i]?.address != null) addrToRow.set(BigInt(insns[i].address), i);
      }
    }

    const { lines, sourceMap } = buildDecompiledLinesAndSourceMap(
      pseudocode,
      rawLinemap,
      baseAddrBig,
      addrToRow,
    );

    recordWasmCall('x86_64_decompile');
    return { pseudocode, lines, sourceMap };
  } catch (err) {
    return noteWasmFailure('x86_64_decompile', ex, err);
  }
}

// ---------------------------------------------------------------------------
// Resident IR + SSA Optimizer WASM Bridge (Wave 8)
// ---------------------------------------------------------------------------
export function wasmRunResidentIrAndOptimize({
  blocks,
  edges = [],
  insts = [],
  entryBlock = 0,
  maxIters = 16,
} = {}) {
  if (getEngineMode() === 'js') return noteFallback('resident_ir', 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_ir_create !== 'function'
    || typeof ex.hex_ir_release !== 'function'
    || typeof ex.hex_ir_add_block !== 'function'
    || typeof ex.hex_ir_add_edge !== 'function'
    || typeof ex.hex_ir_add_inst !== 'function'
    || typeof ex.hex_ir_run_cfg_and_ssa !== 'function'
    || typeof ex.hex_ir_get_stats !== 'function'
    || typeof ex.hex_decomp_optimize_ir !== 'function'
  ) {
    return noteFallback('resident_ir', 'wasm_unavailable');
  }

  const blockCount = typeof blocks === 'number'
    ? (blocks >>> 0)
    : (Array.isArray(blocks) ? blocks.length : 0);
  if (blockCount === 0) {
    return noteFallback('resident_ir', 'empty_blocks');
  }
  const edgeList = Array.isArray(edges) ? edges : [];
  const instList = Array.isArray(insts) ? insts : [];

  let handle = 0;
  try {
    resetEngineScratch(ex);
    const outHandlePtr = allocEngineScratch(ex, 8);
    const outIdPtr = allocEngineScratch(ex, 8);
    const outChangedPtr = allocEngineScratch(ex, 8);
    const outStatsPtr = allocEngineScratch(ex, SIZEOF_HEX_IR_STATS);
    if (!outHandlePtr || !outIdPtr || !outChangedPtr || !outStatsPtr) {
      return noteFallback('resident_ir', 'oom');
    }

    const createStatus = ex.hex_ir_create(entryBlock >>> 0, outHandlePtr);
    if (createStatus !== HEX_OK) {
      return noteFallback('resident_ir', `create_status_${createStatus}`);
    }
    handle = new DataView(ex.memory.buffer).getUint32(outHandlePtr, true);
    if (!handle) {
      return noteFallback('resident_ir', 'invalid_handle');
    }

    for (let i = 0; i < blockCount; i += 1) {
      const st = ex.hex_ir_add_block(handle, outIdPtr);
      if (st !== HEX_OK) return noteFallback('resident_ir', `add_block_status_${st}`);
    }

    for (let i = 0; i < edgeList.length; i += 1) {
      const e = edgeList[i];
      const from = Array.isArray(e) ? e[0] : (e?.from ?? e?.fromBlock ?? e?.from_block);
      const to = Array.isArray(e) ? e[1] : (e?.to ?? e?.toBlock ?? e?.to_block);
      const st = ex.hex_ir_add_edge(handle, from >>> 0, to >>> 0);
      if (st !== HEX_OK) return noteFallback('resident_ir', `add_edge_status_${st}`);
    }

    for (let i = 0; i < instList.length; i += 1) {
      const ins = instList[i];
      const blockId = (ins?.blockId ?? ins?.block_id ?? ins?.block ?? 0) >>> 0;
      const op = (ins?.op ?? 0) & 0xffff;
      const flags = (ins?.flags ?? 0) & 0xffff;
      const dstVal = (ins?.dstVal ?? ins?.dst_val ?? ins?.dst ?? HEX_IR_NONE) >>> 0;
      const arg0 = (ins?.arg0 ?? HEX_IR_NONE) >>> 0;
      const arg1 = (ins?.arg1 ?? HEX_IR_NONE) >>> 0;
      const arg2 = (ins?.arg2 ?? HEX_IR_NONE) >>> 0;
      const imm = BigInt(ins?.imm64 ?? ins?.imm64_or_sym ?? ins?.imm ?? 0n);
      const st = ex.hex_ir_add_inst(handle, blockId, op, flags, dstVal, arg0, arg1, arg2, imm, outIdPtr);
      if (st !== HEX_OK) return noteFallback('resident_ir', `add_inst_status_${st}`);
    }

    const ssaStatus = ex.hex_ir_run_cfg_and_ssa(handle);
    if (ssaStatus !== HEX_OK) {
      return noteFallback('resident_ir', `ssa_status_${ssaStatus}`);
    }

    const optStatus = ex.hex_decomp_optimize_ir(handle, maxIters >>> 0, outChangedPtr);
    if (optStatus !== HEX_OK) {
      return noteFallback('ir_optimizer', `opt_status_${optStatus}`);
    }
    const changedCount = new DataView(ex.memory.buffer).getUint32(outChangedPtr, true);

    const statsStatus = ex.hex_ir_get_stats(handle, outStatsPtr);
    if (statsStatus !== HEX_OK) {
      return noteFallback('resident_ir', `stats_status_${statsStatus}`);
    }
    const dv = new DataView(ex.memory.buffer, outStatsPtr, SIZEOF_HEX_IR_STATS);
    const stats = {
      blockCount: dv.getUint32(0, true),
      edgeCount: dv.getUint32(4, true),
      instCount: dv.getUint32(8, true),
      valueCount: dv.getUint32(12, true),
      phiCount: dv.getUint32(16, true),
      useCount: dv.getUint32(20, true),
      reachableBlockCount: dv.getUint32(24, true),
      sccCount: dv.getUint32(28, true),
      cfgReady: dv.getUint8(32) !== 0,
      ssaReady: dv.getUint8(33) !== 0,
      memssaReady: dv.getUint8(34) !== 0,
      digestLo64: dv.getBigUint64(40, true),
      digestHi64: dv.getBigUint64(48, true),
    };

    recordWasmCall('resident_ir');
    recordWasmCall('ir_optimizer');
    return { stats, changedCount };
  } catch (err) {
    return noteWasmFailure('resident_ir', ex, err);
  } finally {
    if (handle && !isRetiredEngine(ex)) {
      try {
        ex.hex_ir_release(handle);
      } catch (error) {
        recordBridgeFailure(ex, 'resident_ir:release', error);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// RISC-V 64 Decode API (Wave 8 pre-wired)
// ---------------------------------------------------------------------------
export function wasmDecodeRiscv64Batch(bytes, basePc = 0n) {
  if (getEngineMode() === 'js') return noteFallback('riscv64_decode', 'wasm_disabled');
  if (!(bytes instanceof Uint8Array)) return noteFallback('riscv64_decode', 'invalid_bytes');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex || typeof ex.hex_riscv64_decode_batch !== 'function') {
    return noteFallback('riscv64_decode', 'wasm_unavailable');
  }
  if (bytes.length === 0) {
    return [];
  }
  try {
    const CHUNK_BYTES = 4096;
    const basePcBig = BigInt(basePc);
    const out = [];
    let offset = 0;
    while (offset < bytes.length) {
      const chunkLen = Math.min(CHUNK_BYTES, bytes.length - offset);
      const maxInsns = Math.ceil(chunkLen / 2);
      resetEngineScratch(ex);
      const inPtr = allocEngineScratch(ex, chunkLen);
      const outPtr = allocEngineScratch(ex, maxInsns * SIZEOF_HEX_RISCV64_DECODED);
      if (!inPtr || !outPtr) return noteFallback('riscv64_decode', 'oom');
      new Uint8Array(ex.memory.buffer, inPtr, chunkLen).set(bytes.subarray(offset, offset + chunkLen));
      const count = ex.hex_riscv64_decode_batch(inPtr, chunkLen, basePcBig + BigInt(offset), outPtr, maxInsns) >>> 0;
      const { dv, bytes: memBytes } = memoryViews(ex);
      let consumed = 0;
      for (let i = 0; i < count; i += 1) {
        const base = outPtr + i * SIZEOF_HEX_RISCV64_DECODED;
        const ilen = dv.getUint8(base + 28);
        out.push({
          pc: dv.getBigUint64(base, true),
          target: dv.getBigUint64(base + 8, true),
          imm: dv.getBigInt64(base + 16, true),
          raw: dv.getUint32(base + 24, true),
          length: ilen,
          kind: dv.getUint8(base + 29),
          rd: dv.getUint8(base + 34),
          rs1: dv.getUint8(base + 35),
          rs2: dv.getUint8(base + 36),
          valid: dv.getUint8(base + 41) !== 0,
          mn: readCString(memBytes, base + 42, 16),
        });
        consumed += ilen;
      }
      if (consumed === 0 || count === 0) break;
      offset += consumed;
    }
    recordWasmCall('riscv64_decode');
    return out;
  } catch (err) {
    return noteWasmFailure('riscv64_decode', ex, err);
  }
}

// ---------------------------------------------------------------------------
// Wave 13: String Scanner & Byte Search WASM Bridges
// ---------------------------------------------------------------------------
const STRING_SCAN_MAX_SPANS = 65536;
const STRING_SCAN_ARENA_BUDGET = 1_500_000;
const STRING_SCAN_CHUNK_BYTES = 524288;
const STRING_SCAN_MIN_CHUNK_BYTES = 16384;
const STRING_SCAN_ENCODINGS = Object.freeze(['utf8', 'utf16le', 'utf16be']);
const BYTE_SEARCH_CHUNK_BYTES = 262144;
const BYTE_SEARCH_NOT_FOUND = 0xffffffff;

function runChunkedWasmStringScan(ex, bytes, ranges, {
  minLength,
  maxLength,
  limit,
  utf8,
  utf16le,
  utf16be,
  flags,
}) {
  const bytesLen = bytes.length;
  if (bytesLen > 0xffffffff) return noteFallback('strings', 'input_too_large');
  const normalizedRanges = new Array(ranges.length);
  let prevEnd = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const r = ranges[i];
    if (!r || typeof r !== 'object') return noteFallback('strings', 'invalid_range');
    const startNum = Number(r.start ?? 0);
    const endNum = r.size != null ? startNum + Number(r.size) : Number(r.end ?? startNum);
    if (!Number.isFinite(startNum) || !Number.isFinite(endNum) || startNum < 0 || endNum < startNum) {
      return noteFallback('strings', 'invalid_range');
    }
    const start = Math.min(bytesLen, Math.floor(startNum));
    const end = Math.min(bytesLen, Math.floor(endNum));
    if (i > 0 && start < prevEnd) {
      return noteFallback('strings', 'overlapping_large_ranges');
    }
    prevEnd = end;
    normalizedRanges[i] = { start, end, idx: i };
  }

  const encFlagsList = [];
  if (utf8) encFlagsList.push(1);
  if (utf16le) encFlagsList.push(2);
  if (utf16be) encFlagsList.push(4);

  const chunks = [];
  let totalSpans = 0;
  try {
    for (let ri = 0; ri < normalizedRanges.length && totalSpans < limit; ri += 1) {
      const { start: rStart, end: rEnd, idx: rangeIdx } = normalizedRanges[ri];
      if (rEnd <= rStart) continue;
      const needSplit = (rEnd - rStart) > STRING_SCAN_CHUNK_BYTES;
      const needParityFix = (rStart & 1) !== 0 && (flags & 6) !== 0;
      const passes = (needSplit || needParityFix || encFlagsList.length > 1) ? encFlagsList : [flags];

      for (let pi = 0; pi < passes.length && totalSpans < limit; pi += 1) {
        const passFlags = passes[pi];
        const isUtf16Pass = (passFlags & 6) !== 0;
        const splitUtf16Parity = isUtf16Pass;
        const evenChunks = splitUtf16Parity ? [] : null;
        const oddChunks = splitUtf16Parity ? [] : null;
        let evenCount = 0;
        let pos = rStart;
        let attemptChunkBytes = STRING_SCAN_CHUNK_BYTES;
        while (pos < rEnd && (splitUtf16Parity ? (totalSpans + evenCount < limit) : (totalSpans < limit))) {
          let cut = Math.min(rEnd, pos + attemptChunkBytes);
          if (cut < rEnd) {
            if (isUtf16Pass) {
              // Ensure 2-byte alignment relative to rStart AND require 4 consecutive NULs so both
              // parity 0 and parity 1 UTF-16 code units terminate cleanly before cut.
              if (((cut - rStart) & 1) !== 0) cut -= 1;
              let found = -1;
              const maxC = cut + 1 < rEnd ? cut : cut - 2;
              for (let c = maxC; c >= pos + 4; c -= 2) {
                if (bytes[c - 2] === 0 && bytes[c - 1] === 0 && bytes[c] === 0 && bytes[c + 1] === 0) {
                  found = c;
                  break;
                }
              }
              if (found >= 0) {
                cut = found;
              } else {
                return noteFallback('strings', 'chunk_no_boundary');
              }
            } else {
              let found = -1;
              for (let c = cut; c >= pos + 4; c -= 1) {
                const b = bytes[c - 1];
                if (b === 0 || (b !== 9 && (b < 0x20 || b === 0x7f)) || b === 0xc0 || b === 0xc1 || b >= 0xf5) {
                  found = c;
                  break;
                }
              }
              if (found >= 0) {
                cut = found;
              } else {
                return noteFallback('strings', 'chunk_no_boundary');
              }
            }
          }
          const chunkLen = cut - pos;
          const remainingLimit = splitUtf16Parity
            ? Math.max(1, limit - totalSpans)
            : (limit - totalSpans);
          // When splitting UTF-16 parity across chunks, allow up to full chunk capacity so
          // odd spans from earlier chunks cannot crowd out even spans inside a single chunk.
          const maxWanted = splitUtf16Parity ? STRING_SCAN_MAX_SPANS : remainingLimit;
          let chunkSpanCap = Math.min(
            maxWanted,
            STRING_SCAN_MAX_SPANS,
            Math.floor((STRING_SCAN_ARENA_BUDGET - chunkLen - 16 - 256) / 16),
          );
          if (chunkSpanCap < 1) return noteFallback('strings', 'input_too_large');

          ex.hex_identity_reset();
          const bytesPtr = ex.hex_identity_alloc(chunkLen);
          const rangesPtr = ex.hex_identity_alloc(16);
          const outCountPtr = ex.hex_identity_alloc(4);
          if (!bytesPtr || !rangesPtr || !outCountPtr) return noteFallback('strings', 'oom');
          let outSpansPtr = ex.hex_identity_alloc(chunkSpanCap * 16);
          while (!outSpansPtr && chunkSpanCap > 1) {
            chunkSpanCap = chunkSpanCap >>> 1;
            outSpansPtr = ex.hex_identity_alloc(chunkSpanCap * 16);
          }
          if (!outSpansPtr) return noteFallback('strings', 'oom');

          new Uint8Array(ex.memory.buffer, bytesPtr, chunkLen).set(bytes.subarray(pos, cut));
          const rdv = new DataView(ex.memory.buffer, rangesPtr, 16);
          rdv.setUint32(0, 0, true);
          rdv.setUint32(4, chunkLen >>> 0, true);
          rdv.setUint32(8, rangeIdx >>> 0, true);
          rdv.setUint32(12, 0, true);

          const status = ex.hex_string_scan_ranges(
            bytesPtr,
            chunkLen >>> 0,
            rangesPtr,
            1,
            minLength >>> 0,
            maxLength >>> 0,
            passFlags >>> 0,
            chunkSpanCap >>> 0,
            outSpansPtr,
            outCountPtr,
          );
          if (status !== HEX_OK) return noteFallback('strings', `wasm_status_${status}`);

          const mem = ex.memory.buffer;
          const outCount = new DataView(mem).getUint32(outCountPtr, true);
          if (outCount > chunkSpanCap) return noteFallback('strings', 'invalid_out_count');
          if (outCount === chunkSpanCap && (splitUtf16Parity || chunkSpanCap < remainingLimit)) {
            if (chunkLen > STRING_SCAN_MIN_CHUNK_BYTES) {
              attemptChunkBytes = Math.max(STRING_SCAN_MIN_CHUNK_BYTES, chunkLen >>> 1);
              continue;
            }
            return noteFallback('strings', 'span_cap_reached');
          }

          if (outCount > 0) {
            const src = new Uint32Array(mem, outSpansPtr, outCount * 4);
            if (splitUtf16Parity) {
              let eLen = 0;
              let oLen = 0;
              for (let k = 0; k < outCount * 4; k += 4) {
                if (((src[k] + pos) & 1) === 0) eLen += 1;
                else oLen += 1;
              }
              const eArr = eLen > 0 ? new Uint32Array(eLen * 4) : null;
              const oArr = oLen > 0 ? new Uint32Array(oLen * 4) : null;
              let ei = 0;
              let oi = 0;
              for (let k = 0; k < outCount * 4; k += 4) {
                const absOff = src[k] + pos;
                if ((absOff & 1) === 0) {
                  eArr[ei++] = absOff;
                  eArr[ei++] = src[k + 1];
                  eArr[ei++] = src[k + 2];
                  eArr[ei++] = src[k + 3];
                } else {
                  oArr[oi++] = absOff;
                  oArr[oi++] = src[k + 1];
                  oArr[oi++] = src[k + 2];
                  oArr[oi++] = src[k + 3];
                }
              }
              if (eArr) { evenChunks.push(eArr); evenCount += eLen; }
              if (oArr) { oddChunks.push(oArr); }
            } else {
              const flatChunk = new Uint32Array(outCount * 4);
              for (let k = 0; k < outCount * 4; k += 4) {
                flatChunk[k] = src[k] + pos;
                flatChunk[k + 1] = src[k + 1];
                flatChunk[k + 2] = src[k + 2];
                flatChunk[k + 3] = src[k + 3];
              }
              chunks.push(flatChunk);
              totalSpans += outCount;
            }
          }
          pos = cut;
          attemptChunkBytes = STRING_SCAN_CHUNK_BYTES;
        }
        if (splitUtf16Parity) {
          for (let ci = 0; ci < evenChunks.length && totalSpans < limit; ci += 1) {
            const arr = evenChunks[ci];
            const avail = arr.length >>> 2;
            const take = Math.min(avail, limit - totalSpans);
            chunks.push(take === avail ? arr : arr.subarray(0, take * 4));
            totalSpans += take;
          }
          for (let ci = 0; ci < oddChunks.length && totalSpans < limit; ci += 1) {
            const arr = oddChunks[ci];
            const avail = arr.length >>> 2;
            const take = Math.min(avail, limit - totalSpans);
            chunks.push(take === avail ? arr : arr.subarray(0, take * 4));
            totalSpans += take;
          }
        }
      }
    }

    const combined = new Uint32Array(totalSpans * 4);
    let writeOff = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      combined.set(chunks[i], writeOff);
      writeOff += chunks[i].length;
    }
    recordWasmCall('strings');
    return combined;
  } catch (err) {
    return noteWasmFailure('strings', ex, err);
  }
}

export function searchWorkerNumbers(options) {
  return scanWorkerNumbers(() => getEngineMode() === 'js' || !isWasmBulkMemorySupported()
    ? null : getHexEngineExportsSafe(), options);
}

export function wasmEngineBlock(task) {
  return runEngineBlock(getEngineMode() === 'js' ? null : getHexEngineExportsSafe(), task);
}

export function wasmScanWorkerStrings(options) {
  if (getEngineMode() === 'js' || !isWasmBulkMemorySupported() || !getHexEngineExportsSafe()?.hex_worker_strings) {
    return noteFallback('worker_strings', 'unavailable');
  }
  return scanWorkerStrings(getHexEngineExportsSafe, options);
}

export function wasmScanStringsFlat(bytes, ranges, opts = {}) {
  if (getEngineMode(opts) === 'js') return noteFallback('strings', 'wasm_disabled');
  const ex = getHexEngineExportsSafe(opts);
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_string_scan_ranges !== 'function'
    || typeof ex.hex_identity_alloc !== 'function'
    || typeof ex.hex_identity_reset !== 'function'
  ) {
    return noteFallback('strings', 'wasm_unavailable');
  }
  if (!(bytes instanceof Uint8Array)) return noteFallback('strings', 'invalid_bytes');
  if (!Array.isArray(ranges)) return noteFallback('strings', 'invalid_ranges');

  const rawMinLength = Number(opts?.minLength ?? 4);
  const rawMaxLength = Number(opts?.maxLength ?? 256);
  if (!Number.isFinite(rawMinLength) || !Number.isFinite(rawMaxLength) || rawMinLength > 0xffffffff || rawMaxLength > 0xffffffff) {
    return noteFallback('strings', 'invalid_length');
  }
  const minLength = Math.max(1, Math.floor(rawMinLength));
  const maxLength = Math.max(minLength, Math.floor(rawMaxLength));
  const rawLimit = opts?.limit == null ? STRING_SCAN_MAX_SPANS : Number(opts.limit);
  if (!Number.isFinite(rawLimit) || rawLimit < 0) return noteFallback('strings', 'invalid_limit');
  const limit = Math.floor(rawLimit);

  const utf8 = opts?.utf8 !== false;
  const utf16le = Boolean(opts?.utf16le);
  const utf16be = Boolean(opts?.utf16be);
  const flags = (utf8 ? 1 : 0) | (utf16le ? 2 : 0) | (utf16be ? 4 : 0);

  if (ranges.length === 0 || limit === 0 || bytes.length === 0 || flags === 0) {
    recordWasmCall('strings');
    return new Uint32Array(0);
  }

  const bytesLen = bytes.length;
  const rangeBytes = ranges.length * 16;
  let spanCap = Math.min(
    limit,
    STRING_SCAN_MAX_SPANS,
    Math.floor((STRING_SCAN_ARENA_BUDGET - bytesLen - rangeBytes - 256) / 16),
  );
  if (spanCap < 1) {
    return runChunkedWasmStringScan(ex, bytes, ranges, {
      minLength,
      maxLength,
      limit,
      utf8,
      utf16le,
      utf16be,
      flags,
    });
  }

  try {
    ex.hex_identity_reset();
    const bytesPtr = ex.hex_identity_alloc(bytesLen);
    const rangesPtr = ex.hex_identity_alloc(rangeBytes);
    const outCountPtr = ex.hex_identity_alloc(4);
    if (!bytesPtr || !rangesPtr || !outCountPtr) {
      return noteFallback('strings', 'oom');
    }
    let outSpansPtr = ex.hex_identity_alloc(spanCap * 16);
    while (!outSpansPtr && spanCap > 1) {
      spanCap = spanCap >>> 1;
      outSpansPtr = ex.hex_identity_alloc(spanCap * 16);
    }
    if (!outSpansPtr) {
      return noteFallback('strings', 'oom');
    }

    new Uint8Array(ex.memory.buffer, bytesPtr, bytesLen).set(bytes);
    const rdv = new DataView(ex.memory.buffer, rangesPtr, rangeBytes);
    for (let i = 0; i < ranges.length; i += 1) {
      const r = ranges[i];
      if (!r || typeof r !== 'object') return noteFallback('strings', 'invalid_range');
      const startNum = Number(r.start ?? 0);
      const endNum = r.size != null ? startNum + Number(r.size) : Number(r.end ?? startNum);
      if (!Number.isFinite(startNum) || !Number.isFinite(endNum) || startNum < 0 || endNum < startNum) {
        return noteFallback('strings', 'invalid_range');
      }
      const start = Math.min(bytesLen, Math.floor(startNum)) >>> 0;
      const end = Math.min(bytesLen, Math.floor(endNum)) >>> 0;
      const off = i * 16;
      rdv.setUint32(off, start, true);
      rdv.setUint32(off + 4, end, true);
      rdv.setUint32(off + 8, i >>> 0, true);
      rdv.setUint32(off + 12, 0, true);
    }

    const status = ex.hex_string_scan_ranges(
      bytesPtr,
      bytesLen >>> 0,
      rangesPtr,
      ranges.length >>> 0,
      minLength >>> 0,
      maxLength >>> 0,
      flags >>> 0,
      spanCap >>> 0,
      outSpansPtr,
      outCountPtr,
    );
    if (status !== HEX_OK) {
      return noteFallback('strings', `wasm_status_${status}`);
    }

    const mem = ex.memory.buffer;
    const outCount = new DataView(mem).getUint32(outCountPtr, true);
    if (outCount > spanCap) return noteFallback('strings', 'invalid_out_count');
    if (outCount === spanCap && spanCap < limit) {
      return runChunkedWasmStringScan(ex, bytes, ranges, {
        minLength,
        maxLength,
        limit,
        utf8,
        utf16le,
        utf16be,
        flags,
      });
    }

    if (outCount === 0) {
      recordWasmCall('strings');
      return new Uint32Array(0);
    }

    const flat = new Uint32Array(outCount * 4);
    if ((outSpansPtr & 3) === 0) {
      flat.set(new Uint32Array(mem, outSpansPtr, outCount * 4));
    } else {
      const sdv = new DataView(mem, outSpansPtr, outCount * 16);
      for (let i = 0; i < outCount; i += 1) {
        const off = i * 16;
        const base = i * 4;
        flat[base] = sdv.getUint32(off, true);
        flat[base + 1] = sdv.getUint32(off + 4, true);
        flat[base + 2] = sdv.getUint32(off + 8, true);
        flat[base + 3] = sdv.getUint32(off + 12, true);
      }
    }
    recordWasmCall('strings');
    return flat;
  } catch (err) {
    return noteWasmFailure('strings', ex, err);
  }
}

export function wasmScanStrings(bytes, ranges, opts = {}) {
  const flat = wasmScanStringsFlat(bytes, ranges, opts);
  if (flat === null) return null;
  const outCount = flat.length >>> 2;
  const out = new Array(outCount);
  for (let i = 0; i < outCount; i += 1) {
    const base = i * 4;
    out[i] = {
      fileOffset: flat[base],
      byteLength: flat[base + 1],
      encoding: STRING_SCAN_ENCODINGS[flat[base + 2]] || 'utf8',
      rangeIdx: flat[base + 3],
    };
  }
  return out;
}

export function wasmByteSearchFind(haystack, fromOffset, pattern, masks, foldAscii, opts = {}) {
  if (getEngineMode(opts) === 'js') return noteFallback('byte_search', 'wasm_disabled');
  const ex = getHexEngineExportsSafe(opts);
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_byte_search_find !== 'function'
    || typeof ex.hex_identity_alloc !== 'function'
    || typeof ex.hex_identity_reset !== 'function'
  ) {
    return noteFallback('byte_search', 'wasm_unavailable');
  }
  if (!(haystack instanceof Uint8Array)) return noteFallback('byte_search', 'invalid_haystack');
  if (!(pattern instanceof Uint8Array) || pattern.length < 1 || pattern.length > 4096) {
    return noteFallback('byte_search', 'invalid_pattern');
  }
  if (masks != null && (!(masks instanceof Uint8Array) || masks.length < pattern.length)) {
    return noteFallback('byte_search', 'invalid_masks');
  }

  let start = Number(fromOffset ?? 0);
  if (!Number.isFinite(start)) return noteFallback('byte_search', 'invalid_offset');
  start = start < 0 ? 0 : Math.floor(start);

  const patLen = pattern.length;
  if (start + patLen > haystack.length) {
    recordWasmCall('byte_search');
    return -1;
  }

  const overlap = patLen - 1;
  const flags = (foldAscii ? 1 : 0) | (!foldAscii && masks ? 2 : 0);

  try {
    let chunkStart = start;
    while (chunkStart + patLen <= haystack.length) {
      const chunkLen = Math.min(BYTE_SEARCH_CHUNK_BYTES, haystack.length - chunkStart);
      ex.hex_identity_reset();
      const chunkPtr = ex.hex_identity_alloc(chunkLen);
      const patPtr = ex.hex_identity_alloc(patLen);
      const maskPtr = masks ? ex.hex_identity_alloc(patLen) : 0;
      const outPtr = ex.hex_identity_alloc(4);
      if (!chunkPtr || !patPtr || (masks && !maskPtr) || !outPtr) {
        return noteFallback('byte_search', 'oom');
      }

      const memBytes = new Uint8Array(ex.memory.buffer);
      memBytes.set(haystack.subarray(chunkStart, chunkStart + chunkLen), chunkPtr);
      memBytes.set(pattern, patPtr);
      if (masks) memBytes.set(masks.subarray(0, patLen), maskPtr);

      const status = ex.hex_byte_search_find(
        chunkPtr,
        chunkLen >>> 0,
        0,
        patPtr,
        maskPtr,
        patLen >>> 0,
        flags >>> 0,
        outPtr,
      );
      if (status !== HEX_OK) {
        return noteFallback('byte_search', `wasm_status_${status}`);
      }

      const match = new DataView(ex.memory.buffer).getUint32(outPtr, true);
      if (match !== BYTE_SEARCH_NOT_FOUND) {
        recordWasmCall('byte_search');
        return chunkStart + match;
      }

      if (chunkLen <= overlap) break;
      chunkStart += chunkLen - overlap;
    }

    recordWasmCall('byte_search');
    return -1;
  } catch (err) {
    return noteWasmFailure('byte_search', ex, err);
  }
}

// ---------------------------------------------------------------------------
// SHA-256 WASM Bridge (Wave 14)
// ---------------------------------------------------------------------------
const SHA256_MAX_CHUNK_BLOCKS = 16384;
const SHA256_MAX_HASH_BYTES = 1048576;

export function wasmSha256CompressBlocks(stateU32, bytes, offset, blockCount, opts = {}) {
  if (getEngineMode(opts) === 'js') {
    noteFallback('sha256', 'wasm_disabled');
    return false;
  }
  const ex = getHexEngineExportsSafe(opts);
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_sha256_compress_blocks !== 'function'
    || typeof ex.hex_identity_alloc !== 'function'
    || typeof ex.hex_identity_reset !== 'function'
  ) {
    noteFallback('sha256', 'wasm_unavailable');
    return false;
  }
  if (!(stateU32 instanceof Uint32Array) || stateU32.length !== 8) {
    noteFallback('sha256', 'invalid_state');
    return false;
  }
  if (!(bytes instanceof Uint8Array)) {
    noteFallback('sha256', 'invalid_bytes');
    return false;
  }
  if (
    !Number.isSafeInteger(offset)
    || offset < 0
    || !Number.isSafeInteger(blockCount)
    || blockCount < 0
    || offset + blockCount * 64 > bytes.length
  ) {
    noteFallback('sha256', 'invalid_range');
    return false;
  }
  if (blockCount === 0) {
    recordWasmCall('sha256');
    return true;
  }

  try {
    const tmpState = new Uint32Array(stateU32);
    let remaining = blockCount;
    let curOff = offset;

    while (remaining > 0) {
      const chunkBlocks = Math.min(SHA256_MAX_CHUNK_BLOCKS, remaining);
      const chunkBytes = chunkBlocks * 64;

      ex.hex_identity_reset();
      const statePtr = ex.hex_identity_alloc(32);
      const blocksPtr = ex.hex_identity_alloc(chunkBytes);
      if (!statePtr || !blocksPtr) {
        noteFallback('sha256', 'oom');
        return false;
      }

      new Uint32Array(ex.memory.buffer, statePtr, 8).set(tmpState);
      new Uint8Array(ex.memory.buffer, blocksPtr, chunkBytes).set(
        bytes.subarray(curOff, curOff + chunkBytes),
      );

      const status = ex.hex_sha256_compress_blocks(statePtr, blocksPtr, chunkBlocks >>> 0);
      if (status !== HEX_OK) {
        noteFallback('sha256', `wasm_status_${status}`);
        return false;
      }

      tmpState.set(new Uint32Array(ex.memory.buffer, statePtr, 8));
      curOff += chunkBytes;
      remaining -= chunkBlocks;
    }

    stateU32.set(tmpState);
    recordWasmCall('sha256');
    return true;
  } catch (err) {
    noteWasmFailure('sha256', ex, err);
    return false;
  }
}

export function wasmSha256Hash(bytes, opts = {}) {
  if (getEngineMode(opts) === 'js') return noteFallback('sha256', 'wasm_disabled');
  const ex = getHexEngineExportsSafe(opts);
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_sha256_hash !== 'function'
    || typeof ex.hex_identity_alloc !== 'function'
    || typeof ex.hex_identity_reset !== 'function'
  ) {
    return noteFallback('sha256', 'wasm_unavailable');
  }
  if (!(bytes instanceof Uint8Array)) {
    return noteFallback('sha256', 'invalid_bytes');
  }
  if (bytes.length > SHA256_MAX_HASH_BYTES) {
    if (typeof ex.hex_sha256_compress_blocks !== 'function') {
      return noteFallback('sha256', 'input_too_large');
    }

    try {
      const state = new Uint32Array([
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
      ]);
      const fullBlocks = Math.floor(bytes.length / 64);
      let remaining = fullBlocks;
      let curOff = 0;

      while (remaining > 0) {
        const chunkBlocks = Math.min(SHA256_MAX_CHUNK_BLOCKS, remaining);
        const chunkBytes = chunkBlocks * 64;

        ex.hex_identity_reset();
        const statePtr = ex.hex_identity_alloc(32);
        const blocksPtr = ex.hex_identity_alloc(chunkBytes);
        if (!statePtr || !blocksPtr) {
          return noteFallback('sha256', 'oom');
        }

        new Uint32Array(ex.memory.buffer, statePtr, 8).set(state);
        new Uint8Array(ex.memory.buffer, blocksPtr, chunkBytes).set(
          bytes.subarray(curOff, curOff + chunkBytes),
        );

        const status = ex.hex_sha256_compress_blocks(statePtr, blocksPtr, chunkBlocks >>> 0);
        if (status !== HEX_OK) {
          return noteFallback('sha256', `wasm_status_${status}`);
        }

        state.set(new Uint32Array(ex.memory.buffer, statePtr, 8));
        curOff += chunkBytes;
        remaining -= chunkBlocks;
      }

      const rem = bytes.length % 64;
      const tailBlocks = rem >= 56 ? 2 : 1;
      const tailLen = tailBlocks * 64;
      const tail = new Uint8Array(tailLen);
      if (rem > 0) {
        tail.set(bytes.subarray(curOff));
      }
      tail[rem] = 0x80;
      const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
      tailView.setBigUint64(tailLen - 8, BigInt(bytes.length) * 8n, false);

      ex.hex_identity_reset();
      const statePtr = ex.hex_identity_alloc(32);
      const tailPtr = ex.hex_identity_alloc(tailLen);
      if (!statePtr || !tailPtr) {
        return noteFallback('sha256', 'oom');
      }

      new Uint32Array(ex.memory.buffer, statePtr, 8).set(state);
      new Uint8Array(ex.memory.buffer, tailPtr, tailLen).set(tail);

      const status = ex.hex_sha256_compress_blocks(statePtr, tailPtr, tailBlocks >>> 0);
      if (status !== HEX_OK) {
        return noteFallback('sha256', `wasm_status_${status}`);
      }

      state.set(new Uint32Array(ex.memory.buffer, statePtr, 8));

      const out = new Uint8Array(32);
      const outView = new DataView(out.buffer);
      for (let i = 0; i < 8; i += 1) {
        outView.setUint32(i * 4, state[i], false);
      }
      recordWasmCall('sha256');
      return out;
    } catch (err) {
      return noteWasmFailure('sha256', ex, err);
    }
  }

  try {
    ex.hex_identity_reset();
    const len = bytes.length;
    const dataPtr = len > 0 ? ex.hex_identity_alloc(len) : 0;
    const outPtr = ex.hex_identity_alloc(32);
    if ((len > 0 && !dataPtr) || !outPtr) {
      return noteFallback('sha256', 'oom');
    }
    if (len > 0) {
      new Uint8Array(ex.memory.buffer, dataPtr, len).set(bytes);
    }

    const status = ex.hex_sha256_hash(dataPtr, len >>> 0, outPtr);
    if (status !== HEX_OK) {
      return noteFallback('sha256', `wasm_status_${status}`);
    }

    const out = new Uint8Array(32);
    out.set(new Uint8Array(ex.memory.buffer, outPtr, 32));
    recordWasmCall('sha256');
    return out;
  } catch (err) {
    return noteWasmFailure('sha256', ex, err);
  }
}

// ---------------------------------------------------------------------------
// ELF Symbol Table Extractor WASM Bridge (Wave 16)
// ---------------------------------------------------------------------------
const ELF_SYMBOLS_ARENA_BUDGET = 1_500_000;

export function wasmExtractElfSymbols(
  symBytes,
  entSize,
  count,
  strBytes,
  xindexBytes,
  is64Bit,
  isBigEndian,
  opts = {},
) {
  if (getEngineMode(opts) === 'js') return noteFallback('elf_symbols', 'wasm_disabled');
  const ex = getHexEngineExportsSafe(opts);
  if (
    !isWasmBulkMemorySupported()
    || !ex
    || typeof ex.hex_elf_extract_symbols !== 'function'
    || typeof ex.hex_identity_alloc !== 'function'
    || typeof ex.hex_identity_reset !== 'function'
  ) {
    return noteFallback('elf_symbols', 'wasm_unavailable');
  }
  if (!(symBytes instanceof Uint8Array)) return noteFallback('elf_symbols', 'invalid_sym_bytes');
  if (!(strBytes instanceof Uint8Array)) return noteFallback('elf_symbols', 'invalid_str_bytes');
  if (xindexBytes != null && !(xindexBytes instanceof Uint8Array)) {
    return noteFallback('elf_symbols', 'invalid_xindex_bytes');
  }
  if (!Number.isSafeInteger(count) || count < 0) return noteFallback('elf_symbols', 'invalid_count');
  const minEntSize = is64Bit ? 24 : 16;
  if (!Number.isSafeInteger(entSize) || entSize < minEntSize) {
    return noteFallback('elf_symbols', 'invalid_ent_size');
  }
  if (count * entSize > symBytes.length) return noteFallback('elf_symbols', 'invalid_range');

  if (count === 0) {
    recordWasmCall('elf_symbols');
    const emptyBuf = new ArrayBuffer(0);
    return { count: 0, buffer: emptyBuf, view: new DataView(emptyBuf) };
  }

  const symLen = symBytes.length;
  const strLen = strBytes.length;
  const xindexLen = xindexBytes ? xindexBytes.length : 0;
  const outBytes = count * 32;
  if (symLen + strLen + xindexLen + outBytes + 256 > ELF_SYMBOLS_ARENA_BUDGET) {
    const avail = ELF_SYMBOLS_ARENA_BUDGET - strLen - 512;
    const perSym = entSize + 32 + (xindexBytes ? 4 : 0);
    const chunkSyms = avail > 0 ? Math.floor(avail / perSym) : 0;
    if (chunkSyms < 64) {
      return noteFallback('elf_symbols', 'input_too_large');
    }
    try {
      const outCopy = new Uint8Array(outBytes);
      const flags = (is64Bit ? 1 : 0) | (isBigEndian ? 2 : 0);
      const hasFullXindex = Boolean(xindexBytes && count * 4 <= xindexBytes.length);
      for (let start = 0; start < count; start += chunkSyms) {
        const n = Math.min(chunkSyms, count - start);
        const sSlice = symBytes.subarray(start * entSize, (start + n) * entSize);
        const xSlice = hasFullXindex
          ? xindexBytes.subarray(start * 4, (start + n) * 4)
          : null;
        ex.hex_identity_reset();
        const symPtr = ex.hex_identity_alloc(sSlice.length);
        const strPtr = strLen > 0 ? ex.hex_identity_alloc(strLen) : 0;
        const xPtr = xSlice && xSlice.length > 0 ? ex.hex_identity_alloc(xSlice.length) : 0;
        const outPtr = ex.hex_identity_alloc(n * 32);
        const outCountPtr = ex.hex_identity_alloc(4);
        if (!symPtr || (strLen > 0 && !strPtr) || (xSlice && xSlice.length > 0 && !xPtr) || !outPtr || !outCountPtr) {
          return noteFallback('elf_symbols', 'oom');
        }
        const memU8 = new Uint8Array(ex.memory.buffer);
        memU8.set(sSlice, symPtr);
        if (strLen > 0) memU8.set(strBytes, strPtr);
        if (xSlice && xSlice.length > 0) memU8.set(xSlice, xPtr);
        const status = ex.hex_elf_extract_symbols(
          symPtr, sSlice.length >>> 0, entSize >>> 0, n >>> 0,
          strPtr, strLen >>> 0, xPtr, (xSlice ? xSlice.length : 0) >>> 0,
          flags >>> 0, outPtr, n >>> 0, outCountPtr,
        );
        if (status !== HEX_OK) return noteFallback('elf_symbols', `wasm_status_${status}`);
        const mem = ex.memory.buffer;
        const outCount = new DataView(mem).getUint32(outCountPtr, true);
        if (outCount !== n) return noteFallback('elf_symbols', 'count_mismatch');
        outCopy.set(new Uint8Array(mem, outPtr, n * 32), start * 32);
      }
      recordWasmCall('elf_symbols');
      return { count, buffer: outCopy.buffer, view: new DataView(outCopy.buffer) };
    } catch (err) {
      return noteWasmFailure('elf_symbols', ex, err);
    }
  }

  try {
    ex.hex_identity_reset();
    const symPtr = symLen > 0 ? ex.hex_identity_alloc(symLen) : 0;
    const strPtr = strLen > 0 ? ex.hex_identity_alloc(strLen) : 0;
    const xindexPtr = xindexLen > 0 ? ex.hex_identity_alloc(xindexLen) : 0;
    const outPtr = ex.hex_identity_alloc(outBytes);
    const outCountPtr = ex.hex_identity_alloc(4);
    if (
      (symLen > 0 && !symPtr)
      || (strLen > 0 && !strPtr)
      || (xindexLen > 0 && !xindexPtr)
      || !outPtr
      || !outCountPtr
    ) {
      return noteFallback('elf_symbols', 'oom');
    }

    const memU8 = new Uint8Array(ex.memory.buffer);
    if (symLen > 0) memU8.set(symBytes, symPtr);
    if (strLen > 0) memU8.set(strBytes, strPtr);
    if (xindexLen > 0) memU8.set(xindexBytes, xindexPtr);

    const flags = (is64Bit ? 1 : 0) | (isBigEndian ? 2 : 0);
    const status = ex.hex_elf_extract_symbols(
      symPtr,
      symLen >>> 0,
      entSize >>> 0,
      count >>> 0,
      strPtr,
      strLen >>> 0,
      xindexPtr,
      xindexLen >>> 0,
      flags >>> 0,
      outPtr,
      count >>> 0,
      outCountPtr,
    );
    if (status !== HEX_OK) {
      return noteFallback('elf_symbols', `wasm_status_${status}`);
    }

    const mem = ex.memory.buffer;
    const outCount = new DataView(mem).getUint32(outCountPtr, true);
    if (outCount !== count) {
      return noteFallback('elf_symbols', 'count_mismatch');
    }

    const outCopy = new Uint8Array(outBytes);
    outCopy.set(new Uint8Array(mem, outPtr, outBytes));
    recordWasmCall('elf_symbols');
    return {
      count: outCount,
      buffer: outCopy.buffer,
      view: new DataView(outCopy.buffer),
    };
  } catch (err) {
    return noteWasmFailure('elf_symbols', ex, err);
  }
}

// ---------------------------------------------------------------------------
// ARM64 Stateful Single-Pass ProgramScan API
// ---------------------------------------------------------------------------
const sharedProgramScan = { generation: 0 };
const sharedScanGenerations = new WeakMap();
const foregroundProgramScan = { generation: 0 };
let nextProgramScanGeneration = 1;

// Sparse function-boundary records. Always detach the output from scratch
// before returning to the worker, which may call other engine APIs or yield.
export const DISCOVERY_SCAN_WORDS = 65536;
// REG-DISCOVERY-RECORDS: bounded worker-owned metadata, never an engine
// view. Discard the entire result if the scratch reset retires this engine.
export function wasmDiscoveryRecords(bytes, op, arg, aux, field=0n, image=0n, lo=0n, hi=0n) {
  const domain = 'discovery_records';
  if (getEngineMode()==='js' || !(bytes instanceof Uint8Array) || bytes.length>(op===4 ? 7800000:524288) ||
      ![field,image,lo,hi].every(v=>typeof v==='bigint' && BigInt.asUintN(64,v)===v) ||
      ![op,arg,aux].every(v=>Number.isInteger(v) && (v>>>0)===v)) return noteFallback(domain,'invalid_input');
  const ex=getHexEngineExportsSafe();
  if (isRetiredEngine(ex) || !ex?.hex_discovery_records || bytes.buffer===ex.memory.buffer)
    return noteFallback(domain,'unavailable');
  const offset=(32+bytes.length+7)&~7;
  // #8811: at most one validated list extends beyond the 256 KiB
  // header window. It adds at most 20,000 addresses to the output.
  const capacity=op===4 ? 42000:op===7 ? 2:Math.floor(bytes.length/(op===3 ? 8:4));
  const size=offset+8*capacity;
  let result=null;
  try {
    resetEngineScratch(ex);
    const ptr=allocEngineScratch(ex,size);
    if (!ptr) return noteFallback(domain,'oom');
    const h=new Uint32Array(ex.memory.buffer,ptr,8);
    h.set([bytes.length,arg,aux]);
    new Uint8Array(ex.memory.buffer,ptr+32,bytes.length).set(bytes);
    const count=ex.hex_discovery_records(ptr,size,op,field,image,lo,hi);
    if (count<0 || count>capacity) return noteFallback(domain,'invalid_result');
    result={values:new BigUint64Array(ex.memory.buffer,ptr+offset,count).slice(),status:h[3],charged:h[4]};
  } catch (error) {
    return noteFallback(domain,'exception',error,ex);
  } finally {
    if (!resetScratchSafe(ex,domain)) result=null;
  }
  if (result) recordWasmCall(domain);
  return result;
}

export function wasmDiscoveryDecisions(data, op, n, m = 0, size = 0, falls = 0) {
  const domain = 'function_decisions';
  if (getEngineMode()==='js' || (!Number.isInteger(op) || op<15 || (op>20 && op!==22)) || !(data instanceof Uint32Array) ||
      !data.length || data.byteLength>8388608) return noteFallback(domain,'invalid_input');
  const ex = getHexEngineExportsSafe();
  if (isRetiredEngine(ex) || !ex?.hex_auto_structure) return noteFallback(domain,'unavailable');
  // #10195: arm64CodeBreaks already owns the 32-bit instruction
  // words from extractArm64Words. Only an explicit scratch view needs a
  // snapshot before reset (wasm-first-migration.test.mjs).
  if (data.buffer===ex.memory.buffer) {
    if (op!==19) return noteFallback(domain,'unavailable');
    data=data.slice();
  }
  let result = null;
  try {
    resetEngineScratch(ex);
    const ptr = allocEngineScratch(ex,data.byteLength);
    if (!ptr) return noteFallback(domain,'oom');
    const rows = new Uint32Array(ex.memory.buffer,ptr,data.length);
    rows.set(data);
    const rc=op===22 ? ex.hex_function_windows?.(ptr,data.byteLength,n,m,size,falls)
      : ex.hex_auto_structure(ptr,data.byteLength,op,n,m,size);
    if (rc!==0) return noteFallback(domain,'rejected');
    if (op===19 && (rows.length!==n || rows.some((v,i)=>v>1 || (!v && data[i]===0)))) return noteFallback(domain,'invalid_mask');
    if (op===15) {
      if (rows[0]>n+m || rows[0]+2>rows.length) return noteFallback(domain,'invalid_count');
      result=rows.slice(2,2+rows[0]);
    } else if (op===22 && m===9) {
      const start=2+size;
      if (rows[0]>n || start+rows[0]*4>rows.length) return noteFallback(domain,'invalid_count');
      result=rows.slice(start,start+rows[0]*4);
    } else if (op===22 && m===8) {
      if (rows[0]>n || rows[0]*9+1>rows.length) return noteFallback(domain,'invalid_count');
      result=rows.slice(1,1+9*rows[0]);
    } else if (op===22 && m===7) {
      // Only the membership mask crosses back. Leave the chain depths
      // and the budget histogram inside scratch.
      result=rows.slice(0,n);
    } else result=rows.slice();
  } catch (error) {
    return noteWasmFailure(domain,ex,error);
  } finally {
    if (!resetScratchSafe(ex,domain)) result=null;
  }
  if (result) recordWasmCall(domain);
  return result;
}

export function wasmArm64FunctionDiscovery(bytes, evidence = false) {
  const domain = evidence ? 'function_evidence' : 'function_discovery';
  const flags = (evidence ? 1 : 0) | (getEngineMode() === 'wasm' ? 2 : 0);
  return scanFunctionBlock(domain, bytes, [flags], false);
}

export function wasmArm64FunctionMetadata(bytes, field, image, lo, hi, kind, format) {
  const domain = 'function_metadata';
  // REG-DISCOVERY-POINTERS: a JS address beyond uint64 must not wrap
  // through an i64 argument. Fall back to BigInt for such domains.
  if (![field, image, lo, hi].every(a => typeof a === 'bigint' && a === BigInt.asUintN(64, a)) ||
      lo >= hi || !Number.isInteger(kind) || kind < 0 || kind > 3 ||
      !Number.isInteger(format) || format < 0 || format > 0xffffffff) {
    return noteFallback(domain, 'invalid_domain');
  }
  return scanFunctionBlock(domain, bytes, [field, image, lo, hi, kind, format], true);
}

function scanFunctionBlock(domain, bytes, params, metadata) {
  const mode = getEngineMode();
  if (mode === 'js') return noteFallback(domain, 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  const scan = metadata ? ex?.hex_arm64_function_metadata : ex?.hex_arm64_function_discovery;
  if (typeof scan !== 'function' || !isWasmBulkMemorySupported()) {
    return noteFallback(domain, 'wasm_unavailable');
  }
  if (!(bytes instanceof Uint8Array) || bytes.length % 4 || bytes.length > DISCOVERY_SCAN_WORDS * 4) {
    return noteFallback(domain, 'invalid_block');
  }
  const count = bytes.length / 4;
  if (!count) return new Int32Array(0);
  try {
    resetEngineScratch(ex);
    const input = allocEngineScratch(ex, bytes.length);
    const stride = metadata ? 1 : 2;
    const output = allocEngineScratch(ex, count * stride * 4);
    if (!input || !output) return noteFallback(domain, 'oom');
    new Uint8Array(ex.memory.buffer, input, bytes.length).set(bytes);
    const n = scan(input, count, ...params, output, count);
    if (!Number.isInteger(n) || n < (metadata ? 0 : 1) || n > count) return noteFallback(domain, 'invalid_result');
    const events = new Int32Array(ex.memory.buffer, output, n * stride).slice();
    recordWasmCall(domain);
    return events;
  } catch (error) {
    return noteWasmFailure(domain, ex, error);
  } finally {
    resetScratchSafe(ex, domain);
  }
}

// The ARM64 value-scan ABI uses a caller-owned register file (32 registers
// and 32 spans) and 9 words/event for shapes or 4 words/access for fields.
// Never retain a view into shared scratch storage across a yield.
export const VALUE_SCAN_WORDS = 16384;
export function wasmScanArm64Values(words, state = null, limit = words?.length) {
  const domain = state ? 'value_shapes' : 'field_accesses';
  if (getEngineMode() === 'js') return noteFallback(domain, 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  const scan = state ? ex?.hex_arm64_value_shapes : ex?.hex_arm64_field_accesses;
  if (typeof scan !== 'function' || !isWasmBulkMemorySupported()) return noteFallback(domain, 'wasm_unavailable');
  if (!(words instanceof Uint32Array) || words.length > VALUE_SCAN_WORDS ||
      !Number.isSafeInteger(limit) || limit < 0 ||
      (state !== null && (!(state instanceof Uint32Array) || state.length !== 384))) {
    return noteFallback(domain, 'invalid_block');
  }
  const cap = state ? Math.min(words.length, limit) : words.length;
  if (!cap) return new Int32Array(0);
  const stride = state ? 9 : 4;
  try {
    resetEngineScratch(ex);
    const input = allocEngineScratch(ex, words.byteLength);
    const output = allocEngineScratch(ex, cap * stride * 4);
    const registers = state ? allocEngineScratch(ex, state.byteLength) : 0;
    if (!input || !output || (state && !registers)) return noteFallback(domain, 'oom');
    new Uint32Array(ex.memory.buffer, input, words.length).set(words);
    if (state) new Uint32Array(ex.memory.buffer, registers, state.length).set(state);
    const n = state ? scan(input, words.length, registers, output, cap) : scan(input, words.length, output, cap);
    if (!Number.isInteger(n) || n < 0 || n > cap) return noteFallback(domain, 'invalid_result');
    const events = new Int32Array(ex.memory.buffer, output, n * stride).slice();
    if (state) state.set(new Uint32Array(ex.memory.buffer, registers, state.length));
    recordWasmCall(domain);
    return events;
  } catch (error) {
    return noteWasmFailure(domain, ex, error);
  } finally {
    // PR #10139: a failed value scan must still allow the Worker to retry in JS.
    resetScratchSafe(ex, domain);
  }
}

// Full native field query. Each output row is [slot, word index, flags
// with measured width in the upper half]. The query is private to a job.
export function wasmScanArm64FieldMatches(words, state, packet = false) {
  const domain = 'field_access_matches';
  if (getEngineMode() === 'js') return noteFallback(domain, 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || typeof ex?.hex_auto_xref !== 'function')
    return noteFallback(domain, 'wasm_unavailable');
  if (!(words instanceof Uint32Array) || words.length > VALUE_SCAN_WORDS ||
      !(state instanceof Uint32Array) || state.length < 10 || (state.length - 6) % 4 ||
      state.length > 6 + 4 * 65536) return noteFallback(domain, 'invalid_block');
  const m = (state.length - 6) / 4, n = words.length;
  const size = 4 * (7 + 6 * m + 17 * n);
  try {
    resetEngineScratch(ex);
    const ptr = allocEngineScratch(ex, size);
    if (!ptr) return noteFallback(domain, 'oom');
    const data = new Uint32Array(ex.memory.buffer, ptr, size / 4);
    data.set(state);
    data.set(words, state.length);
    if (ex.hex_auto_xref(ptr, size, packet ? 40 : 11, n, m) !== HEX_OK || data[3] > 4 * n)
      return noteFallback(domain, 'invalid_result');
    const start = state.length + 5 * n;
    const hits = data.slice(start, start + 3 * data[3]);
    state.set(data.subarray(0, state.length));
    recordWasmCall(domain);
    return hits;
  } catch (error) {
    return noteWasmFailure(domain, ex, error);
  } finally {
    resetScratchSafe(ex, domain);
  }
}

// REG-STAGE1-BATCH (scan-parallel-equivalence): transfer a bounded block,
// never a scratch pointer. A second job may reset the arena at any await.
export function wasmScanArm64Branches(words, base, offset, start, end, size) {
  const domain = 'arm64_decode';
  if (getEngineMode() === 'js') return noteFallback(domain, 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex?.hex_arm64_scan_branches) return noteFallback(domain, 'branches_unavailable');
  if (!(words instanceof Uint32Array) || !words.length || words.length > 65536 ||
      typeof base !== 'bigint' || base < 0n || base > 0xffffffffffffffffn ||
      ![offset, start, end, size].every(x => Number.isSafeInteger(x) && x >= 0 && x <= 0xffffffff)) {
    return noteFallback(domain, 'invalid_branch_block');
  }
  try {
    resetEngineScratch(ex);
    const input = allocEngineScratch(ex, words.byteLength);
    const output = allocEngineScratch(ex, words.byteLength * 2);
    if (!input || !output) return noteFallback(domain, 'oom');
    new Uint32Array(ex.memory.buffer, input, words.length).set(words);
    const n = ex.hex_arm64_scan_branches(input, words.length, base, offset, start, end, size, output, words.length);
    if (!Number.isInteger(n) || n < 0 || n > words.length) return noteFallback(domain, 'invalid_branches');
    const edges = new Uint32Array(ex.memory.buffer, output, 2 * n).slice();
    recordWasmCall(domain);
    return edges;
  } catch (error) {
    return noteWasmFailure(domain, ex, error);
  } finally {
    resetScratchSafe(ex, domain);
  }
}

export function wasmScanArm64LoopKills(words, base, offset, marks, state, headers, edges, fullDecode = getEngineMode() === 'wasm', accumulate = false, slots = null) {
  const domain = 'loop_kills';
  if (getEngineMode() === 'js') return noteFallback(domain, 'wasm_disabled');
  const ex = getHexEngineExportsSafe();
  if (!isWasmBulkMemorySupported() || !ex?.hex_arm64_scan_loop_kills) return noteFallback(domain, 'wasm_unavailable');
  // REG-STAGE1-ST1: older binaries silently ignore the added mode argument.
  if ((fullDecode || accumulate || slots !== null) && ex.hex_arm64_scan_loop_kills.length < 11) return noteFallback(domain, 'full_decode_unavailable');
  const sparse = slots !== null;
  const arrays = [words, marks, state, headers];
  if (!arrays.every(x => x instanceof Uint32Array) || !words.length || words.length > 8192 ||
      typeof base !== 'bigint' || base < 0n || base > 0xffffffffffffffffn ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 0xffffffff ||
      (sparse ? !Number.isInteger(slots) || slots < 0 || slots > 16384 ||
        marks.length < 2 || marks.length > 65538 || marks[1] * 68 !== headers.length || marks[1] > slots
        : marks.length !== words.length) || state.length !== 100 || headers.length % 68 || headers.length > 16384 * 68 ||
      !Number.isSafeInteger(edges) || edges < 0 || edges > words.length) {
    return noteFallback(domain, 'invalid_block');
  }
  try {
    resetEngineScratch(ex);
    const reserve = sparse ? slots * 68 * 4 : headers.byteLength;
    const ptrs = arrays.map((x, i) => allocEngineScratch(ex, Math.max(8, i === 3 ? reserve : x.byteLength)));
    const output = allocEngineScratch(ex, Math.max(8, (edges + (sparse ? 1 + words.length : 0)) * 4));
    if (ptrs.includes(0) || !output) return noteFallback(domain, 'oom');
    const views = arrays.map((x, i) => new Uint32Array(ex.memory.buffer, ptrs[i], x.length));
    views.forEach((v, i) => v.set(arrays[i]));
    const layout = sparse ? 0x200 | (marks.length << 10) : 0;
    const n = ex.hex_arm64_scan_loop_kills(ptrs[0], words.length, base, offset, ptrs[1], ptrs[2], ptrs[3],
      slots ?? headers.length / 68, output, edges, layout | (fullDecode ? 1 : 0) | (accumulate ? 0x100 : 0));
    if (n !== edges) return noteFallback(domain, 'invalid_result');
    const masks = new Uint32Array(ex.memory.buffer, output, n).slice();
    // REG-STAGE1-LIVE: all page-local snapshots stay in scratch. Each
    // live snapshot owns its buffer so a tiny loop cannot pin a full page.
    const live = [];
    if (sparse) {
      const count = new Uint32Array(ex.memory.buffer, output + n * 4, 1)[0];
      if (count > slots) return noteFallback(domain, 'invalid_headers');
      const records = new Uint32Array(ex.memory.buffer, ptrs[3], count * 68);
      for (let i = 0; i < records.length; i += 68) live.push(records.slice(i, i + 68));
    } else headers.set(views[3]);
    state.set(views[2]);
    recordWasmCall(domain);
    return sparse ? { masks, live } : masks;
  } catch (error) {
    return noteWasmFailure(domain, ex, error);
  } finally {
    resetScratchSafe(ex, domain);
  }
}

export function wasmCreateArm64ProgramScanSession(opts = {}) {
  if (getEngineMode(opts) === 'js') return noteFallback('program_scan', 'wasm_disabled');
  // #10217 (scan-parallel-equivalence.test.mjs): the classic worker
  // must retain relocation and data-in-code filters while indexing is
  // parked. Reuse the compiled module, never the parked scan's memory.
  // Allow at most one additional session, only on explicit foreground use.
  let ex = getHexEngineExportsSafe(opts);
  if (!ex) return noteFallback('program_scan', 'wasm_unavailable');
  // REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs): direct
  // loader invalidation bypasses the observer. A replacement instance
  // cannot inherit the retired scan's busy slot.
  if (sharedScanGenerations.get(ex) !== sharedProgramScan.generation) sharedProgramScan.generation = 0;
  const isolate = sharedProgramScan.generation !== 0 && opts.isolateIfBusy === true;
  const slot = isolate ? foregroundProgramScan : sharedProgramScan;
  if (slot.generation !== 0) return noteFallback('program_scan', 'session_busy');
  if (isolate) {
    // REG-WASM-PRIVATE: a constructor trap must not be charged to the
    // shared exports still in ex (tests/wasm-trap-recovery.test.mjs).
    ex = null;
    try {
      const module = wasmModuleApi.getHexEngineWasmModule();
      if (!module) return noteFallback('program_scan', 'module_unavailable');
      ex = createPrivateEngine(module);
      if (ex.hex_engine_init() !== HEX_OK) return noteFallback('program_scan', 'instance_init_failed');
    } catch (error) {
      return noteWasmFailure('program_scan', ex, error);
    }
  }
  if (
    !isWasmBulkMemorySupported()
    || !ex || isRetiredEngine(ex)
    || !ex.memory
    || typeof ex.hex_arm64_program_scan_init !== 'function'
    || typeof ex.hex_arm64_program_scan_add_func_starts !== 'function'
    || typeof ex.hex_arm64_program_scan_chunk !== 'function'
    || typeof ex.hex_engine_scratch_alloc !== 'function'
    || typeof ex.hex_engine_scratch_reset !== 'function'
  ) {
    return noteFallback('program_scan', 'wasm_unavailable');
  }

  // Older engines ignore flag 4 and would classify SVC as OTHER.
  if (opts.parallel && typeof ex.hex_arm64_value_shapes !== 'function') {
    return noteFallback('program_scan', 'parallel_unavailable');
  }
  const rangeStart = BigInt(opts.rangeStart ?? 0n);
  const totalWords = (opts.totalWords >>> 0);
  const fullDecode = opts.parallel && (opts.fullDecode ?? getEngineMode(opts) === 'wasm');
  if (fullDecode && !(ex.hex_arm64_scan_loop_kills?.length >= 11)) return noteFallback('program_scan', 'full_decode_unavailable');
  const flags = (opts.canonicalKinds ? 1 : 0) | (opts.tagMemWriteRefs ? 2 : 0) | (opts.parallel ? 4 : 0) | (fullDecode ? 8 : 0);

  try {
    const rsLo = Number(rangeStart & 0xffffffffn) >>> 0;
    const rsHi = Number((rangeStart >> 32n) & 0xffffffffn) >>> 0;
    // REG-WASM-SETUP (tests/wasm-trap-recovery.test.mjs): a rangeStart
    // getter trapping before initialization must leave scan_init uncalled.
    if (isRetiredEngine(ex)) return noteFallback('program_scan', 'engine_retired');
    const initStatus = ex.hex_arm64_program_scan_init(rsLo, rsHi, totalWords, flags);
    if (initStatus !== HEX_OK) {
      return noteFallback('program_scan', `init_status_${initStatus}`);
    }

    const fnStarts = opts.functionStarts;
    const startCount = fnStarts?.length ?? 0;
    if (startCount > 0) {
      const BATCH = 16384; // 128 KiB
      for (let off = 0; off < startCount; off += BATCH) {
        const cnt = Math.min(BATCH, startCount - off);
        // REG-WASM-STARTS-SNAPSHOT (tests/wasm-trap-recovery.test.mjs):
        // getter 0 can retire scratch [41n, 42n] and return 4n. Snapshot
        // in JS, stop before getter 1, and leave retired bytes untouched.
        if (isRetiredEngine(ex)) return noteFallback('program_scan', 'engine_retired');
        const addresses = new BigUint64Array(cnt);
        for (let i = 0; i < cnt; ++i) {
          addresses[i] = BigInt(fnStarts[off + i]);
          if (isRetiredEngine(ex)) return noteFallback('program_scan', 'engine_retired');
        }
        ex.hex_engine_scratch_reset();
        try {
          const ptr = ex.hex_engine_scratch_alloc(cnt * 8) >>> 0;
          if (!ptr) return noteFallback('program_scan', 'oom');
          if (isRetiredEngine(ex)) return noteFallback('program_scan', 'engine_retired');
          new BigUint64Array(ex.memory.buffer, ptr, cnt).set(addresses);
          const st = ex.hex_arm64_program_scan_add_func_starts(ptr, cnt);
          if (st !== HEX_OK) return noteFallback('program_scan', `starts_status_${st}`);
        } catch (err) {
          // PR #10134 (scan setup batches): retire before finally. The
          // outer handler must not report the same batch trap again.
          return noteWasmFailure('program_scan', ex, err);
        } finally {
          if (!isRetiredEngine(ex)) ex.hex_engine_scratch_reset();
        }
      }
    }

    // REG-WASM-SETUP (tests/wasm-trap-recovery.test.mjs): an entryKills
    // or size getter can trap and return a nonempty map. Do not even look
    // up the entry-kill export or borrow scratch after that retirement.
    const entryKills = opts.entryKills;
    const killCount = entryKills?.size;
    if (isRetiredEngine(ex)) return noteFallback('program_scan', 'engine_retired');
    if (killCount > 0) {
      if (typeof ex.hex_arm64_program_scan_add_entry_kills !== 'function') {
        return noteFallback('program_scan', 'entry_kills_unavailable');
      }
      const MAX_ENTRY_KILLS = 131072;
      const rangeEnd = rangeStart + BigInt(totalWords) * 4n;
      const killPairs = [];
      for (const [addrKey, regs] of entryKills.entries()) {
        const addr = BigInt(addrKey);
        if (addr < rangeStart || addr >= rangeEnd) continue;
        const rel = addr - rangeStart;
        if ((rel & 3n) !== 0n) continue;
        let killMask = 0;
        if (regs) {
          for (const r of regs) {
            if (Number.isInteger(r) && r >= 0 && r < 32) {
              killMask = (killMask | (1 << r)) >>> 0;
            }
          }
        }
        if (killMask === 0) continue;
        killPairs.push({ wordIdx: Number(rel >> 2n) >>> 0, killMask });
        if (killPairs.length > MAX_ENTRY_KILLS) {
          return noteFallback('program_scan', 'entry_kills_limit');
        }
      }
      // REG-WASM-SETUP (tests/wasm-trap-recovery.test.mjs): an iterator
      // trapping while yielding a kill pair must not reach scratch reset.
      if (isRetiredEngine(ex)) return noteFallback('program_scan', 'engine_retired');
      if (killPairs.length > 0) {
        killPairs.sort((a, b) => a.wordIdx - b.wordIdx);
        const KILL_BATCH = 16384; // 128 KiB (64 KiB idx + 64 KiB mask)
        for (let off = 0; off < killPairs.length; off += KILL_BATCH) {
          const cnt = Math.min(KILL_BATCH, killPairs.length - off);
          ex.hex_engine_scratch_reset();
          try {
            const idxPtr = ex.hex_engine_scratch_alloc(cnt * 4) >>> 0;
            const maskPtr = ex.hex_engine_scratch_alloc(cnt * 4) >>> 0;
            if (!idxPtr || !maskPtr) return noteFallback('program_scan', 'oom');
            const memBuf = ex.memory.buffer;
            const idxView = new Uint32Array(memBuf, idxPtr, cnt);
            const maskView = new Uint32Array(memBuf, maskPtr, cnt);
            for (let i = 0; i < cnt; i += 1) {
              idxView[i] = killPairs[off + i].wordIdx;
              maskView[i] = killPairs[off + i].killMask;
            }
            const st = ex.hex_arm64_program_scan_add_entry_kills(idxPtr, maskPtr, cnt);
            if (st !== HEX_OK) return noteFallback('program_scan', `entry_kills_status_${st}`);
          } catch (err) {
            // PR #10134 (scan setup batches): retire before finally. The
            // outer handler must not report the same batch trap again.
            return noteWasmFailure('program_scan', ex, err);
          } finally {
            if (!isRetiredEngine(ex)) ex.hex_engine_scratch_reset();
          }
        }
      }
    }

    // 32768 words/sub-chunk: 128K(words) + 32K(kinds) + 512K(calls) + 512K(refs) + 32K(refKind) + 16B = 1216 KiB < 1536 KiB
    const SUB_CHUNK_WORDS = 32768;
    const sessionGen = nextProgramScanGeneration++;
    slot.generation = sessionGen;
    if (!isolate) sharedScanGenerations.set(ex, sessionGen);
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (slot.generation === sessionGen) {
        slot.generation = 0;
      }
    };

    let inScanChunk = false;
    recordWasmCall('program_scan');
    return {
      dispose,
      scanChunk(wordsU32, count, onSubChunk) {
        if (inScanChunk) {
          throw new Error('program_scan:reentrant_scan_chunk');
        }
        if (disposed || slot.generation !== sessionGen || isRetiredEngine(ex)) {
          throw new Error('program_scan:session_disposed');
        }
        inScanChunk = true;
        try {
          // REG-WASM-OWNER (tests/wasm-trap-recovery.test.mjs): a
          // second buffer getter trapped inside live scratch. Read each
          // input once and validate the view before the liveness check.
          const length = wordsU32?.length;
          const buffer = wordsU32?.buffer;
          const offset = wordsU32?.byteOffset;
          if (!buffer || !Number.isSafeInteger(length) || length < 0 ||
              !Number.isSafeInteger(offset) || offset < 0 || offset % 4) {
            throw new RangeError('program_scan:invalid_words');
          }
          const total = count === undefined ? length : Number(count);
          if (!Number.isSafeInteger(total) || total < 0 || total > length) {
            throw new RangeError(`program_scan:count_out_of_bounds (${count} > ${length})`);
          }
          const input = new Uint32Array(buffer, offset, total);
          if (input.buffer !== buffer) throw new RangeError('program_scan:invalid_words');
          if (disposed || slot.generation !== sessionGen || isRetiredEngine(ex)) {
            throw new Error('program_scan:session_disposed');
          }
          let pos = 0;
          while (pos < total) {
            // REG-WASM-CLEANUP: user callbacks between chunks can retire this instance.
            if (disposed || slot.generation !== sessionGen || isRetiredEngine(ex))
              throw new Error('program_scan:session_disposed');
            const n = Math.min(SUB_CHUNK_WORDS, total - pos);
            let kindsCopy;
            let callFromCopy;
            let callToCopy;
            let nCalls;
            let refFromCopy;
            let refToCopy;
            let refKindCopy;
            let nRefs;
            try {
              ex.hex_engine_scratch_reset();
              const wordsPtr = ex.hex_engine_scratch_alloc(n * 4) >>> 0;
              const kindsPtr = ex.hex_engine_scratch_alloc(n) >>> 0;
              const callFromPtr = ex.hex_engine_scratch_alloc(n * 8) >>> 0;
              const callToPtr = ex.hex_engine_scratch_alloc(n * 8) >>> 0;
              const refFromPtr = ex.hex_engine_scratch_alloc(n * 8) >>> 0;
              const refToPtr = ex.hex_engine_scratch_alloc(n * 8) >>> 0;
              const refKindPtr = ex.hex_engine_scratch_alloc(n) >>> 0;
              const countsPtr = ex.hex_engine_scratch_alloc(16) >>> 0;
              if (
                !wordsPtr || !kindsPtr || !callFromPtr || !callToPtr
                || !refFromPtr || !refToPtr || !refKindPtr || !countsPtr
              ) {
                throw new Error('program_scan:oom');
              }

              const memBuf = ex.memory.buffer;
              const srcWords = input.subarray(pos, pos + n);
              new Uint32Array(memBuf, wordsPtr, n).set(srcWords);

              const st = ex.hex_arm64_program_scan_chunk(
                wordsPtr,
                n,
                kindsPtr,
                callFromPtr,
                callToPtr,
                n,
                refFromPtr,
                refToPtr,
                refKindPtr,
                n,
                countsPtr,
              );
              if (st !== HEX_OK) {
                throw new Error(`program_scan:status_${st}`);
              }

              const outBuf = ex.memory.buffer;
              const counts = new Uint32Array(outBuf, countsPtr, 2);
              nCalls = counts[0];
              nRefs = counts[1];
              kindsCopy = new Uint8Array(outBuf, kindsPtr, n).slice();
              callFromCopy = nCalls > 0 ? new BigUint64Array(outBuf, callFromPtr, nCalls).slice() : null;
              callToCopy = nCalls > 0 ? new BigUint64Array(outBuf, callToPtr, nCalls).slice() : null;
              refFromCopy = nRefs > 0 ? new BigUint64Array(outBuf, refFromPtr, nRefs).slice() : null;
              refToCopy = nRefs > 0 ? new BigUint64Array(outBuf, refToPtr, nRefs).slice() : null;
              refKindCopy = nRefs > 0 ? new Uint8Array(outBuf, refKindPtr, nRefs).slice() : null;
            } catch (err) {
              dispose();
              noteWasmFailure('program_scan', ex, err);
              throw err;
            } finally {
              // REG-WASM-PRIVATE: a reset trap cannot publish rows or
              // leave a dead foreground session holding the slot.
              if (!resetScratchSafe(ex, 'program_scan')) dispose();
            }
            if (disposed) throw new Error('program_scan:scratch_reset_failed');
            onSubChunk(
              kindsCopy,
              callFromCopy,
              callToCopy,
              nCalls,
              refFromCopy,
              refToCopy,
              refKindCopy,
              nRefs,
            );
            pos += n;
          }
        } finally {
          inScanChunk = false;
        }
      },
    };
  } catch (err) {
    return noteWasmFailure('program_scan', ex, err);
  }
}

// ============================================================================
// HEX-SIG & Swift 5 Metadata WASM Bridge Re-exports
// ============================================================================
export {
  HEX_SIG_ARCH_ARM64,
  HEX_SIG_ARCH_X64,
  HEX_SIG_FLAG_NONE,
  HEX_SIG_FLAG_CROSS_TOOLCHAIN,
  HEX_SIG_FLAG_STRIP_LANDING_PADS,
  HEX_SIG_FLAG_SHORT_STUB_GUARD,
  HEX_SIG_FLAG_HASH_PREFILTER,
  HEX_SIG_MATCH_NONE,
  HEX_SIG_MATCH_PROLOGUE,
  HEX_SIG_MATCH_FULL,
  HEX_SIG_MATCH_AMBIGUOUS,
  HEX_STRUCT_PASS_NONE,
  HEX_STRUCT_PASS_STRING,
  HEX_STRUCT_PASS_SYSCALL,
  HEX_STRUCT_PASS_SEQ20,
  HEX_STRUCT_PASS_CALLGRAPH,
  HEX_STRUCT_PASS_HSIG_VERIFY,
  HEX_STRUCT_CAND_HAS_REC,
  HEX_STRUCT_GROUP_NONE,
  HEX_STRUCT_GROUP_PASS,
  HEX_STRUCT_GROUP_AMBIGUOUS,
  ensureHexSigWasmReady,
  hexsigStripArm64LandingPads,
  hexsigNormalizeArm64Ex,
  hexsigMountPack,
  hexsigMatchBatch,
  hexsigExtractArm64StructFeaturesBatch,
  hexsigScoreStructBatch,
  hexsigMatchFnCandidates,
} from './bridge-hexsig.js';

export {
  SWIFT_THUNK_MODE_WITNESS,
  SWIFT_THUNK_MODE_DEINIT,
  SWIFT_THUNK_MODE_INIT,
  SWIFT_ARCH_FLAG_ARM64_32,
  SWIFT_ARCH_FLAG_ALLOW_UNVERIFIED_STUB,
  ensureSwiftWasmReady,
  swiftUnwrapArm64ThunkBatch,
  swiftResolveVtableLabelsBatch,
  swiftInspectMetadataAccessorBatch,
} from './bridge-swift.js';

/**
 * Runs the in-WASM typed-pointer / array-subscript / safe-cast rewrite pass
 * (`hex_engine_rewrite_typed_pointers_c`) on a flat C text buffer.
 *
 * Uses non-overlapping scratch arena buffers and always resets scratch in `finally`.
 * Never touches `g_last_text` or `g_last_linemap`.
 *
 * @param {string} text
 * @param {boolean} [readableMode=false]
 * @returns {string|null} Rewritten text when modified, or `null` when unchanged/unavailable/error.
 */
export function rewriteTypedPointersWasm(text, readableMode = false) {
  if (typeof text !== 'string' || text.length === 0) return null;
  if (getEngineMode() === 'js') return null;
  if (!isWasmBulkMemorySupported()) return null;
  const ex = getHexEngineExportsSafe();
  if (
    !ex
    || !ex.memory
    || typeof ex.hex_engine_rewrite_typed_pointers_c !== 'function'
    || typeof ex.hex_engine_scratch_alloc !== 'function'
    || typeof ex.hex_engine_scratch_reset !== 'function'
  ) {
    return null;
  }

  const srcBytes = textEncoder.encode(text);
  const srcLen = srcBytes.length;
  if (srcLen === 0 || srcLen > 512 * 1024) return null;
  const dstCap = Math.min(Math.max(srcLen * 2 + 4096, 65536), 768 * 1024);

  try {
    ex.hex_engine_scratch_reset();
    const srcPtr = ex.hex_engine_scratch_alloc(srcLen + 1) >>> 0;
    const dstPtr = ex.hex_engine_scratch_alloc(dstCap) >>> 0;
    const outLenPtr = ex.hex_engine_scratch_alloc(4) >>> 0;
    if (!srcPtr || !dstPtr || !outLenPtr) return null;

    const u8 = new Uint8Array(ex.memory.buffer);
    u8.set(srcBytes, srcPtr);
    u8[srcPtr + srcLen] = 0;
    new DataView(ex.memory.buffer).setUint32(outLenPtr, 0, true);

    const status = ex.hex_engine_rewrite_typed_pointers_c(
      srcPtr,
      srcLen,
      dstPtr,
      dstCap,
      outLenPtr,
      readableMode ? 1 : 0,
    );
    if (status !== 0) return null;

    const outLen = new DataView(ex.memory.buffer).getUint32(outLenPtr, true);
    recordWasmCall('ida_ptr_array');
    if (outLen === 0 || outLen >= dstCap) return null;

    return textDecoder.decode(new Uint8Array(ex.memory.buffer, dstPtr, outLen));
  } catch (err) {
    return noteWasmFailure('decompile', ex, err);
  } finally {
    resetScratchSafe(ex, 'ida_ptr_array');
  }
}

// Opaque, pointer-free cursor. The worker may yield or cancel after every
// page without holding the shared arena or leaking state into another scan.
export function wasmFunctionStream(cursor, input, relocations, start, size, base, finish) {
  const domain='function_stream';
  const n=input.length;
  if (getEngineMode()==='js' || n>32768 || cursor.length!==4608 ||
      relocations.length!==n || !Number.isInteger(size) || size<0 || size>0xffffffff ||
      !Number.isInteger(start) || start<0 || start+4*n>size || base<0n || base+BigInt(size)>0xffffffffffffffffn)
    return noteFallback(domain,'invalid_input');
  const ex=getHexEngineExportsSafe();
  if (isRetiredEngine(ex) || !ex?.hex_function_stream) return noteFallback(domain,'unavailable');
  const offset=4608+2*n, length=offset+24*n+4096;
  const full=+(getEngineMode()==='wasm');
  let result=null;
  try {
    resetEngineScratch(ex);
    const ptr=allocEngineScratch(ex,length*4);
    if (!ptr) return noteFallback(domain,'oom');
    const data=new Uint32Array(ex.memory.buffer,ptr,length);
    data.set(cursor); data.set(input,4608); data.set(relocations,4608+n);
    const used=ex.hex_function_stream(ptr,length*4,n,start,size,base,full,+finish);
    if (used<0 || used%3 || used>length-offset) return noteFallback(domain,'invalid_count');
    result={cursor:data.slice(0,4608), events:data.slice(offset,offset+used)};
  } catch (error) {
    return noteFallback(domain,'exception',error,ex);
  } finally {
    if (!resetScratchSafe(ex,domain)) result=null;
  }
  if (result) recordWasmCall(domain);
  return result;
}
