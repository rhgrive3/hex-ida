// @ts-check
/**
 * WO-4 Stage B (L6): Off-main-thread decompile RPC adapter with AbortSignal
 * and limitation metadata (`engine`, `fallbackReason`, `loss_flags`, `partial`, `reasons`).
 */
import { AbortError } from './work-budget.js';
import {
  createEngineClient,
  getSharedEngineClient,
  isInEngineWorker,
  isMainThreadWasmGuardEnabled,
} from './engine-worker-client.js';
import {
  decompile as syncDecompile,
  arm64WorkerCallTargets,
  decompileJsFallback,
  standalonePointerView,
  tryDecompileFastPath,
} from '../decompile.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { getHexEngineWasmModule } from '../core/hex-engine-wasm.js';
import { autoWasmRequired, recordFallback } from '../core/wasm-telemetry.js';
import { SymbolIndex } from '../symbols.js';
import { NoteStore } from '../names.js';
import { resolveCodeSymbolName } from '../decompiler/wasm-user-overlay.js';
import { DECOMPILE_INTERNAL_FIELDS } from '../analysis/query/decompile-dto-fields.js';

export function extractDecompileLimitationMeta(result, extraReasons = []) {
  const reasons = Array.isArray(extraReasons) ? extraReasons.slice() : [];
  if (result && typeof result === 'object') {
    if (Array.isArray(result.reasons)) {
      for (const r of result.reasons) reasons.push(r);
    }
    if (result.engine === 'js' && result.fallbackReason) {
      if (!reasons.some((r) => r?.feature === 'decompile' && r?.reason === result.fallbackReason)) {
        reasons.push({
          feature: 'decompile',
          reason: String(result.fallbackReason),
          engine: 'js',
        });
      }
    }
  }
  const lossFlags = Number(result?.loss_flags ?? result?.lossFlags ?? 0) || 0;
  const partial = Boolean(
    result?.partial === true
    || result?.completeness === 'partial'
    || lossFlags !== 0
    || reasons.some((r) => r?.reason === 'budget_exhausted')
  );
  return {
    engine: result?.engine ?? null,
    fallbackReason: result?.fallbackReason ?? null,
    loss_flags: lossFlags,
    partial,
    reasons,
  };
}

// Preserve the worker's data-only protocol. Each thread already has a symbol
// index, so it can resolve the binary names behind Unicode display labels.
function withOriginalSymbols(opts, symbols) {
  if (!opts.globalDataDisplay || !opts.notes?.names?.size || !symbols?.originalExact) return opts;
  return { ...opts, originalNameAt:a => symbols.originalExact(a)?.name };
}

function toSerializableDecompileOpts(opts = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(opts || {})) {
    if (typeof v === 'function') continue;
    if (k === 'signal' || k === 'budget' || k === 'client' || k === 'notes' || k === 'objcModel' || k === 'objcRuntimeIndex') {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

/**
 * Executes decompilation off the main thread via Engine Worker when requested
 * or when the main-thread WASM guard is active, preserving `engine`,
 * `fallbackReason`, `loss_flags`, `partial`, and `reasons`.
 */
export async function decompileOffThread(model, opts = {}, rpcOpts = {}) {
  const signal = rpcOpts.signal ?? opts?.signal ?? null;
  if (signal?.aborted) {
    throw new AbortError(signal.reason ?? 'aborted');
  }

  const useWorker = Boolean(
    rpcOpts.client
    || rpcOpts.forceWorker
    || (isMainThreadWasmGuardEnabled() && !isInEngineWorker())
  );

  if (useWorker && !isInEngineWorker()) {
    // REG-FRAME-INPUT-RPC (arm64-signature-recovery.test.mjs). A
    // function cannot cross RPC. Capture the manual query's selected
    // direct names, including rejected aliases, without cloning the full
    // symbol index. The worker still verifies imports against the ELF.
    const directNames = new Map();
    if (opts.primaryNameLimitForCalls && !opts.autoWasm && !opts.engineOnly &&
        typeof opts.symbolFor === 'function' && opts.fileBytes instanceof Uint8Array &&
        Array.isArray(model?.instructions) && model.instructions.length <= 512) {
      for (const {target} of arm64WorkerCallTargets(model.instructions, opts.addr)) {
        // REG-WORKER-NAME-SNAPSHOT-CANCEL (#10308): a callback may retire
        // the query synchronously. Never read a later name from that owner.
        if (signal?.aborted) throw new AbortError(signal.reason ?? 'aborted');
        if (directNames.has(target)) continue;
        try {
          const name = opts.symbolFor(target);
          directNames.set(target, typeof name === 'string' ? name : null);
        } catch (error) {
          // Null allows leaf-body inference. Preserve the failed-lookup
          // veto separately so directSymbol records it inside the worker.
          if (error?.code === 'AUTO_WASM_REQUIRED' || error?.name === 'AbortError') throw error;
          directNames.set(target, false);
        }
      }
    }
    // A cancellation on the final lookup must also avoid acquiring a
    // shared worker or sending a request (same regression).
    if (signal?.aborted) throw new AbortError(signal.reason ?? 'aborted');
    const client = rpcOpts.client || getSharedEngineClient();
    const res = await client.call('decompile', {
      ...(directNames.size ? {directNames} : {}),
      model,
      opts: toSerializableDecompileOpts(opts),
      withProof: Boolean(rpcOpts.withProof),
      proofOptions: rpcOpts.proofOptions || null,
    }, {
      signal,
      budgetUnits: rpcOpts.budgetUnits ?? opts?.budgetUnits ?? Infinity,
      nonInterruptible: Boolean(rpcOpts.nonInterruptible),
      estimatedUnits: rpcOpts.estimatedUnits ?? 0,
    });

    if (!res.ok) {
      if (res.error?.code === 'aborted') {
        throw new AbortError(res.error.reason ?? 'aborted');
      }
      // REG-X86-UD2 (tests/decompiler/x86_64-wasm-coverage.test.mjs):
      // 0f 0b must offer Assembly on both paths. The dispatcher classifies
      // handler failures as internal and carries the typed error separately.
      const required = res.error?.engineRequired;
      if (res.error?.causeCode === 'AUTO_WASM_REQUIRED' && required) {
        autoWasmRequired(required.domain, required.operation, required.limit);
      }
      const error = new Error(res.error?.message || 'Worker decompile failed');
      if (res.error?.causeCode) Object.assign(error, { code:res.error.causeCode });
      throw error;
    }

    const value = res.value && typeof res.value === 'object' ? { ...res.value } : res.value;
    if (value && typeof value === 'object') {
      const meta = extractDecompileLimitationMeta(value, res.reasons);
      value.engine = meta.engine;
      value.fallbackReason = meta.fallbackReason;
      value.loss_flags = meta.loss_flags;
      value.partial = Boolean(res.partial || meta.partial);
      value.reasons = meta.reasons;
      value.budget = res.budget;
    }
    return value;
  }

  if (rpcOpts.offThreadFallback && !isInEngineWorker()) {
    // The fast paths (canonical snapshot, WASM engine) stay on this thread:
    // they take tens of milliseconds. Only when they decline does the slow JS
    // decompiler run, and it runs in a worker so the page keeps painting and
    // the caller's AbortSignal (Cancel, route change) takes effect at once.
    const displayOpts = pageOptions(model, withOriginalSymbols(opts, rpcOpts.offThreadFallback.symbols));
    // REG-LARGE-FUNCTION-WORKER (tests/decompiler/large-function.test.mjs):
    // a 33 KB function needs nearly all of the 80 MB that one engine may use,
    // and seconds. The engine of the page also holds the analysis of the file,
    // so it ran out of memory. A worker has an empty engine and can be stopped.
    if (model?.codeWords instanceof Uint32Array) {
      const whole = await decompileFallbackInWorker(model, opts, null, rpcOpts, signal, true);
      if (whole) return whole;
      if (signal?.aborted) throw new AbortError(signal.reason ?? 'aborted');
    }
    let fast;
    try {
      fast = tryDecompileFastPath(model, displayOpts);
    } catch (error) {
      if (error?.code !== 'AUTO_WASM_REQUIRED' || error.limit !== 'memory') throw error;
      const fresh = await decompileFallbackInWorker(model, opts, null, rpcOpts, signal, true);
      if (fresh) return fresh;
      throw error;
    }
    let out = fast.result;
    if (!out) {
      const reduced = await decompileFallbackInWorker(model, opts, fast.fallbackReason, rpcOpts, signal);
      if (reduced) return reduced;
      if (signal?.aborted) throw new AbortError(signal.reason ?? 'aborted');
      out = decompileJsFallback(model, displayOpts, fast.fallbackReason);
    }
    if (signal?.aborted) {
      throw new AbortError(signal.reason ?? 'aborted');
    }
    return normalizeSyncDecompileResult(out);
  }

  // In-worker or direct sync-compatible path with AbortSignal & metadata normalization
  const out = syncDecompile(model, isInEngineWorker() ? opts : pageOptions(model, opts));
  if (signal?.aborted) {
    throw new AbortError(signal.reason ?? 'aborted');
  }
  return normalizeSyncDecompileResult(out);
}

/**
 * Without a worker, a page keeps the memory of its engine for the analysis of
 * the file: it shows the C of the instruction model only.
 */
function pageOptions(model, opts) {
  return model?.codeWords && typeof document !== 'undefined' ? { ...opts, modelOnly:true } : opts;
}

function normalizeSyncDecompileResult(out) {
  if (out && typeof out === 'object') {
    const meta = extractDecompileLimitationMeta(out);
    if (out.partial === undefined) out.partial = meta.partial;
    if (out.reasons === undefined) out.reasons = meta.reasons;
    if (out.loss_flags === undefined) out.loss_flags = meta.loss_flags;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Off-thread JS fallback
//
// Contract: the value returned for a fallback computed in the worker is
// published by the query adapter exactly like the value the same call would
// have produced on this thread. The worker runs the very same
// `decompileJsFallback(model, opts, fallbackReason)` on clones of the same
// inputs (in the same key order), with the two function-valued inputs rebuilt
// from data: `symbolFor` from the SymbolIndex arrays (prototype `nameAt`), and
// `notes` from the NoteStore maps (prototype lookups). Anything else that does
// not clone, a worker error, or an unexpected environment falls back to the
// unchanged main-thread call, so the worker can only ever be an equal or a
// no-op. The result is reduced in the worker to what the adapter publishes
// (every non-internal field, plus `ctx.unknownInstructions` and the RPC
// limitation scalars); the query API structured-clones published values
// anyway, so the page sees the same data either way.
// ---------------------------------------------------------------------------

const FALLBACK_WORKER_MAX_FILE_BYTES = 64 * 1024 * 1024;
// The worker holds a second copy of the decompiler, the WASM engine and the
// file bytes (and, until V8 collects it, the last decompile's garbage):
// release it once fallbacks stop, so an idle iPad tab does not keep it.
const FALLBACK_WORKER_IDLE_RELEASE_MS = 45_000;
// The worker lost (or never got) the symbol table or file a call relies on;
// the main thread resends them and retries. Sent as the RPC error's
// `causeCode` (js/platform/engine-worker.js), never matched by message text.
export const FALLBACK_STATE_MISSING = 'FALLBACK_STATE_MISSING';
function fallbackStateMissing() {
  return Object.assign(new Error('decompile-fallback-state-missing'), { code: FALLBACK_STATE_MISSING });
}
const INTERNAL_RESULT_FIELDS = new Set(DECOMPILE_INTERNAL_FIELDS);
const INTERNAL_RESULT_FIELDS_KEPT = new Set(['engine', 'fallbackReason', 'loss_flags', 'reasons', 'wholeFunction']);
const NOTE_MAP_FIELDS = ['names', 'comments', 'vars', 'types'];
const NOTE_FIELDS = ['id', ...NOTE_MAP_FIELDS, 'structs', 'dirty', '_revCounter'];
const NOTE_LOOKUPS = ['nameOf', 'comment', 'varName', 'typeOf', 'nameEntries'];

const fallbackHost = {
  client: null,
  wasmModule: null,
  wasmReady: null,
  symbolIds: new WeakMap(),
  nextSymbolId: 1,
  sentSymbolsKey: null,
  sentSymbolsGeneration: -1,
  // Uint8Array -> { client, id, refs, ready }: files loaded in the worker.
  binaries: new Map(),
  binarySeq: 0,
  // `decompile.fallback` calls sent to `client` and not yet answered, oldest
  // first: the worker runs them one at a time in this order.
  pendingCalls: [],
  idleTimer: null,
  inFlight: 0,
  idleReleaseMs: FALLBACK_WORKER_IDLE_RELEASE_MS,
};

function clearFallbackIdleRelease() {
  if (fallbackHost.idleTimer != null) {
    clearTimeout(fallbackHost.idleTimer);
    fallbackHost.idleTimer = null;
  }
}

function scheduleFallbackIdleRelease() {
  clearFallbackIdleRelease();
  const client = fallbackHost.client;
  if (!client || fallbackHost.inFlight > 0 || typeof setTimeout !== 'function') return;
  fallbackHost.idleTimer = setTimeout(() => { // clock-ok: reclaims an idle worker; no decompile result depends on it
    fallbackHost.idleTimer = null;
    if (fallbackHost.client === client && fallbackHost.inFlight === 0) disposeFallbackClient(client);
  }, fallbackHost.idleReleaseMs);
  fallbackHost.idleTimer?.unref?.();
}

/** Test hook: replace (or reset with `null`) the client used for off-thread fallbacks. */
export function setDecompileFallbackClientForTest(client, { idleReleaseMs = FALLBACK_WORKER_IDLE_RELEASE_MS } = {}) {
  const prev = fallbackHost.client;
  clearFallbackIdleRelease();
  fallbackHost.inFlight = 0;
  fallbackHost.idleReleaseMs = idleReleaseMs;
  fallbackHost.client = client || null;
  fallbackHost.wasmModule = null;
  fallbackHost.wasmReady = null;
  fallbackHost.sentSymbolsKey = null;
  fallbackHost.sentSymbolsGeneration = -1;
  fallbackHost.binaries = new Map();
  fallbackHost.pendingCalls = [];
  return prev;
}

function hasPrototypeMethods(obj, proto, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(obj, name) || obj[name] !== proto[name]) return false;
  }
  return true;
}

// REG-QUERY-WORKER-NAMES (tests/platform/decompile-offthread-fallback.test.mjs):
// A rejected alias can fall back to custom_original or custom_recovered.
// Structured clone copies map entries, not an overridden get or originalExact.
function isPlainMap(value) {
  return value instanceof Map && Object.getPrototypeOf(value) === Map.prototype && Reflect.ownKeys(value).length === 0;
}

function isPlainSymbolIndex(symbols) {
  return symbols instanceof SymbolIndex
    && hasPrototypeMethods(symbols, SymbolIndex.prototype, ['nameAt', 'exact', 'originalExact', '_floor'])
    && isPlainMap(symbols.renames) && isPlainMap(symbols.recoveredNames);
}

function isPlainNoteStore(notes) {
  // REG-WORKER-IMP-NOTES (tests/platform/decompile-offthread-fallback.test.mjs):
  // A renamed -[Bag last] inherits notes but filters names for rendering.
  // One snapshot cannot also supply its original names for recursive calls.
  if (Object.getPrototypeOf(notes) !== NoteStore.prototype ||
      !hasPrototypeMethods(notes, NoteStore.prototype, NOTE_LOOKUPS)) return false;
  // REG-WORKER-NOTE-MAPS (tests/platform/decompile-offthread-fallback.test.mjs):
  // Keep custom_return_t on the caller. Cloning entries loses types.get,
  // even when typeOf itself is the unmodified NoteStore method.
  const structs = Object.getOwnPropertyDescriptor(notes, 'structs')?.value;
  return Array.isArray(structs) && Object.getPrototypeOf(structs) === Array.prototype
    && NOTE_MAP_FIELDS.every(key => isPlainMap(Object.getOwnPropertyDescriptor(notes, key)?.value));
}

// Option keys whose values are plain data: a structured clone of them is,
// for the decompiler, the same input. Anything else stays on this thread.
//
// REG-DECOMPILE-OFFTHREAD-IDENTITY (review of the off-thread fallback, Dec
// 2026): the eligibility test used to reject only top-level functions,
// `signal` and `budget`, and cloned every other key. For an arm64 C++
// candidate the query adapter passes `ir` (the projector's semantic
// projection, recognised by identity and `Object.isFrozen` in
// js/decompiler/semantic-views.js) and `cxxEvidence` (WeakSet-branded
// objects, js/analysis/cxx/object-evidence.js). A clone loses that identity,
// so the worker silently decompiled without `this->member` recovery and
// published different text than the main thread. Expected: such calls run
// the unchanged main-thread fallback. Test:
// tests/platform/decompile-offthread-fallback.test.mjs ("identity-bearing
// options stay on the main thread").
const FALLBACK_WORKER_PLAIN_KEYS = new Set([
  // REG-QUERY-WORKER-NAMES (tests/platform/decompile-offthread-fallback.test.mjs):
  // The query's true flag must still allow the x19 fallback to run off-thread.
  'primaryNameLimitForCalls',
  'name', 'addr', 'architectureId', 'objcSyntax', 'allowGeneralObjcWasm', 'returnsValue',
  'symbols', 'sections', 'regions', 'relocations', 'addressRefs',
  'functionPrototype', 'dwarfTypes', 'functionDwarfTypes', 'dwarfGlobals',
  'profile', 'decompilerTimeBudgetMs', 'phase8TimeBudgetMs', 'phase8WorkBudget',
  'renderProvenanceBudget', 'renderProvenanceBindingBudget', 'globalDataDisplay', 'objcVoidMethod',
]);

const ENGINE_WORKER_KEYS = new Set([
  'autoWasm', 'engineOnly', 'allowLinkedStorageDisplay', 'dwarfLinkedGpCalls', 'linkedCallInputs', 'cxxEvidence',
]);

function isPlainDataValue(value) {
  if (value == null) return true;
  const type = typeof value;
  if (type === 'function' || type === 'symbol') return false;
  if (type !== 'object') return true;
  // A frozen value may be recognised by identity (semantic projections are).
  if (Object.isFrozen(value)) return ArrayBuffer.isView(value);
  if (ArrayBuffer.isView(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null || proto === Array.prototype
    || proto === Map.prototype || proto === Set.prototype;
}

/**
 * Which calls may run in the worker: every option key must be known plain
 * data (above), `symbolFor`, `notes` or `fileBytes`. `offThreadFallback.symbols`
 * is the symbol table behind the caller's `symbolFor` closure. Queries with
 * primaryNameLimitForCalls use resolveCodeSymbolName on the nameAt result.
 * Other callers use the nameAt result directly. With `engine` the worker runs
 * the WASM engine. It then omits C++ member names: their evidence is tied to
 * objects of this thread, and the C without them is complete.
 */
function fallbackWorkerEligible(opts, fallbackReason, rpcOpts, engine) {
  if (globalThis.__HEX_DECOMPILE_OFFTHREAD__ === false) return false;
  if (isMainThreadWasmGuardEnabled()) return false;
  if (!fallbackHost.client && typeof Worker !== 'function') return false;
  if (getEngineMode(opts) !== 'auto') return false;
  if (fallbackReason === 'wasm_disabled' || fallbackReason === 'wasm_unavailable') return false;
  const wasmModule = getHexEngineWasmModule();
  if (typeof WebAssembly !== 'object' || !(wasmModule instanceof WebAssembly.Module)) return false;
  const symbols = rpcOpts.offThreadFallback.symbols ?? null;
  for (const [key, value] of Object.entries(opts || {})) {
    if (engine && ENGINE_WORKER_KEYS.has(key)) {
      if (key !== 'cxxEvidence' && !isPlainDataValue(value)) return false;
    } else if (key === 'symbolFor') {
      if (typeof value !== 'function' || (symbols != null && !isPlainSymbolIndex(symbols))) return false;
    } else if (key === 'notes') {
      if (value != null && !isPlainNoteStore(value)) return false;
    } else if (key === 'fileBytes') {
      if (value != null && (!(value instanceof Uint8Array) || value.byteLength > FALLBACK_WORKER_MAX_FILE_BYTES)) return false;
    } else if (!FALLBACK_WORKER_PLAIN_KEYS.has(key) || !isPlainDataValue(value)) {
      return false;
    }
  }
  return true;
}

function fallbackClient() {
  if (!fallbackHost.client || fallbackHost.client.isDisposed) {
    // A dedicated worker, created on first use: an abandoned decompile is
    // stopped by terminating it, without failing unrelated engine-worker calls.
    fallbackHost.client = createEngineClient({ maxWorkers: 1 });
    fallbackHost.wasmModule = null;
    fallbackHost.wasmReady = null;
    fallbackHost.sentSymbolsKey = null;
    fallbackHost.sentSymbolsGeneration = -1;
    fallbackHost.binaries = new Map();
  }
  return fallbackHost.client;
}

async function ensureFallbackWasm(client) {
  const module = getHexEngineWasmModule();
  if (fallbackHost.wasmModule !== module || !fallbackHost.wasmReady) {
    fallbackHost.wasmModule = module;
    // initWasm retains the module, so a respawned worker gets it back.
    fallbackHost.wasmReady = Promise.resolve(client.initWasm({ module }));
  }
  // #10194 ERR-R5-001 (tests/platform/decompile-offthread-fallback.test.mjs):
  // retry a rejected initWasm next time without evicting a newer client's promise.
  const ready = fallbackHost.wasmReady;
  let initialized = false;
  try {
    initialized = Boolean((await ready)?.ok);
    return initialized;
  } finally {
    if (!initialized && fallbackHost.wasmReady === ready) fallbackHost.wasmReady = null;
  }
}

// REG-DECOMPILE-OFFTHREAD-BINARY-RACE (review of the off-thread fallback,
// Dec 2026): the worker's copy of the file used to live in one slot. Two
// first fallbacks started together both loaded the file (one copy of up to
// 64 MB orphaned in the worker), and two calls with different `fileBytes`
// (a patch made between them) released each other's id, so both failed with
// FALLBACK_STATE_MISSING three times and fell back to a main-thread
// decompile. Expected: one load per bytes, shared by concurrent calls, and
// released only once no call uses it. Test:
// tests/platform/decompile-offthread-fallback.test.mjs ("concurrent
// fallbacks share one load of the file").
function acquireFallbackBinary(client, bytes) {
  let entry = fallbackHost.binaries.get(bytes);
  if (entry && entry.client !== client) {
    fallbackHost.binaries.delete(bytes);
    entry = null;
  }
  if (!entry) {
    // Keep at most the file a call is using: drop idle copies of other files.
    releaseIdleFallbackBinaries(client);
    const id = `decompile-fallback-file-${++fallbackHost.binarySeq}`;
    entry = { client, id, refs: 0, ready: null };
    const created = entry;
    entry.ready = Promise.resolve(client.loadBinary(id, bytes, { retainForRespawn: true }))
      .then((res) => Boolean(res && res.ok), (err) => {
        recordFallback('decompile:offthread_binary_load_failed', err);
        return false;
      })
      .then((ok) => {
        if (!ok && fallbackHost.binaries.get(bytes) === created) fallbackHost.binaries.delete(bytes);
        return ok;
      });
    fallbackHost.binaries.set(bytes, entry);
  }
  entry.refs++;
  return entry;
}

function releaseFallbackBinaryLease(entry) {
  // The last file used stays loaded for the next call; another file's load
  // releases it once no call holds it.
  entry.refs = Math.max(0, entry.refs - 1);
}

function releaseIdleFallbackBinaries(client) {
  for (const [bytes, entry] of fallbackHost.binaries) {
    if (entry.refs > 0) continue;
    fallbackHost.binaries.delete(bytes);
    if (entry.client !== client || client.isDisposed) continue;
    Promise.resolve(client.releaseBinary(entry.id)).catch((err) => {
      recordFallback('decompile:offthread_binary_release_failed', err);
    });
  }
}

function symbolsKeyFor(symbols) {
  let id = fallbackHost.symbolIds.get(symbols);
  if (!id) {
    id = fallbackHost.nextSymbolId++;
    fallbackHost.symbolIds.set(symbols, id);
  }
  return `${id}|${symbols.gen ?? ''}|${symbols.addrs?.length ?? 0}|${symbols.names?.length ?? 0}|${symbols.renames?.size ?? 0}`;
}

function notesSnapshot(notes) {
  const data = {};
  for (const field of NOTE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(notes, field)) data[field] = notes[field];
  }
  return data;
}

/** Whether `pending` is the oldest unanswered fallback call on its client (the one the worker runs). */
function ownsRunningFallback(pending) {
  for (const other of fallbackHost.pendingCalls) {
    if (other.client === pending.client) return other === pending;
  }
  return false;
}

const reducedFallbackResults = new WeakSet();

function markReducedFallbackResult(value) {
  if (value && typeof value === 'object') reducedFallbackResults.add(value);
  return value;
}

/**
 * True for a result computed by the off-thread fallback: it carries only what
 * the query adapter publishes (no `ir`, `types`, full `ctx`), so it must not
 * stand in where those internals are read (the translation-unit packager).
 */
export function isReducedDecompileResult(value) {
  return value !== null && typeof value === 'object' && reducedFallbackResults.has(value);
}

async function decompileFallbackInWorker(model, opts, fallbackReason, rpcOpts, signal, engine = false) {
  if (!fallbackWorkerEligible(opts, fallbackReason, rpcOpts, engine)) return null;
  const aborted = () => new AbortError(signal?.reason ?? 'aborted');
  const keyOrder = Object.keys(opts).filter((key) => !engine || key !== 'cxxEvidence');
  const symbols = 'symbolFor' in opts ? (rpcOpts.offThreadFallback.symbols ?? null) : undefined;
  const notes = opts.notes != null ? notesSnapshot(opts.notes) : null;
  const hasNotesKey = Object.prototype.hasOwnProperty.call(opts, 'notes');
  let forceSymbols = false;
  let memoryRetried = false;
  clearFallbackIdleRelease();
  fallbackHost.inFlight++;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const client = fallbackClient();
      if (!(await ensureFallbackWasm(client))) break;
      if (signal?.aborted) throw aborted();
      const cloneOpts = {};
      for (const key of keyOrder) {
        if (key === 'symbolFor' || key === 'notes' || key === 'fileBytes') continue;
        cloneOpts[key] = opts[key];
      }
      const lease = opts.fileBytes instanceof Uint8Array ? acquireFallbackBinary(client, opts.fileBytes) : null;
      const pending = { client };
      let res;
      try {
        if (lease && !(await lease.ready)) break;
        if (signal?.aborted) throw aborted();

        // Keyed when sent: a rename during the awaits above changes the key.
        const symbolsKey = symbols ? symbolsKeyFor(symbols) : null;
        const sendSymbols = Boolean(symbols) && (forceSymbols
          || fallbackHost.sentSymbolsKey !== symbolsKey
          || fallbackHost.sentSymbolsGeneration !== client.generation);
        const args = {
          model,
          opts: cloneOpts,
          keyOrder,
          fallbackReason,
          engine,
          allowPrefix:memoryRetried,
          fileBytesId: lease ? lease.id : null,
          notes: hasNotesKey ? { value: notes, raw: opts.notes == null ? opts.notes : undefined } : null,
          // null: no table (or no symbolFor at all), so symbolFor answers null.
          symbols: !symbols ? null : {
            key: symbolsKey,
            data: sendSymbols ? {
              addrs: symbols.addrs,
              names: symbols.names,
              kinds: symbols.kinds,
              renames: symbols.renames,
              recoveredNames: symbols.recoveredNames,
            } : null,
          },
        };
        fallbackHost.pendingCalls.push(pending);
        res = await client.call('decompile.fallback', args, { signal });
        if (res.ok && symbols) {
          fallbackHost.sentSymbolsKey = symbolsKey;
          fallbackHost.sentSymbolsGeneration = client.generation;
        }
      } finally {
        if (lease) releaseFallbackBinaryLease(lease);
        if (signal?.aborted && res && !res.ok && ownsRunningFallback(pending)) {
          // REG-DECOMPILE-OFFTHREAD-ABORT-OWNER (review, Dec 2026): the
          // worker is still busy with this abandoned decompile: stop it now
          // (no CPU spent on a result nobody waits for); the next fallback
          // starts a fresh worker on demand. Only when this call is the one
          // running: aborting a call still queued behind another used to
          // terminate the worker under that other, unrelated decompile.
          // Test: tests/platform/decompile-offthread-fallback.test.mjs
          // ("Cancel of a queued fallback leaves the running one alone").
          disposeFallbackClient(client);
        }
        const at = fallbackHost.pendingCalls.indexOf(pending);
        if (at >= 0) fallbackHost.pendingCalls.splice(at, 1);
      }
      const required = res.ok ? res.value?.engineRequired : null;
      if (required) {
        // WASM memory never shrinks. An engine that already ran other work can
        // fail where an empty one succeeds, so try one new worker.
        if (required.limit === 'memory' && required.reused && !memoryRetried) {
          memoryRetried = true;
          if (!fallbackHost.pendingCalls.some((call) => call.client === client)) disposeFallbackClient(client);
          continue;
        }
        autoWasmRequired(required.domain, required.operation, required.limit);
      }
      if (res.ok && engine) return markReducedFallbackResult(res.value);
      if (res.ok) {
        // The worker's telemetry is its own; keep this thread's result counter whole.
        recordFallback('decompile_result:js');
        return markReducedFallbackResult(res.value);
      }
      if (signal?.aborted) throw aborted();
      const code = res.error?.code;
      if (code === 'disposed' || code === 'aborted' || code === 'worker_error') continue;
      if (res.error?.causeCode === FALLBACK_STATE_MISSING) {
        forceSymbols = true;
        continue;
      }
      break;
    }
    recordFallback('decompile:offthread_fallback_failed');
    return null;
  } catch (err) {
    if (err instanceof AbortError || signal?.aborted) throw err instanceof AbortError ? err : aborted();
    if (engine && err?.code === 'AUTO_WASM_REQUIRED') throw err;
    recordFallback('decompile:offthread_fallback_failed', err);
    return null;
  } finally {
    fallbackHost.inFlight = Math.max(0, fallbackHost.inFlight - 1);
    scheduleFallbackIdleRelease();
  }
}

function disposeFallbackClient(client) {
  if (fallbackHost.client === client) {
    fallbackHost.client = null;
    clearFallbackIdleRelease();
  }
  Promise.resolve(client.dispose?.()).catch(() => {
    recordFallback('decompile:offthread_worker_dispose_failed');
  });
}

// ---- worker side ----------------------------------------------------------

const workerSymbols = { key: null, index: null };
let workerEngineUsed = false;

function rebuildSymbolIndex(data) {
  const index = Object.create(SymbolIndex.prototype);
  index.addrs = data.addrs;
  index.names = data.names;
  index.kinds = data.kinds;
  index.renames = data.renames instanceof Map ? data.renames : new Map();
  // REG-MACHO-OBJECT-BRANCH26 (reg-macho-object-branch26.test.mjs):
  // exact() must work on the constructor-free worker mirror, even for
  // _greet's tail call to _puts in a binary with no Unreal metadata.
  index.recoveredNames = data.recoveredNames instanceof Map ? data.recoveredNames : new Map();
  return index;
}

function rebuildNoteStore(data) {
  const notes = Object.create(NoteStore.prototype);
  for (const field of NOTE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(data, field)) notes[field] = data[field];
  }
  return notes;
}

/** Reduce a decompile result to what the query adapter can publish from it. */
export function reduceDecompileResultForTransfer(out) {
  if (!out || typeof out !== 'object') return out;
  // Only the display transfer drops the graph. Project here while the
  // evidence is available. TU reconstruction uses the full producer.
  out = standalonePointerView(out);
  const reduced = {};
  for (const key of Object.keys(out)) {
    if (!INTERNAL_RESULT_FIELDS.has(key)) {
      reduced[key] = out[key];
    } else if (key === 'ctx') {
      const unknownInstructions = out.ctx?.unknownInstructions;
      if (typeof unknownInstructions === 'number') reduced.ctx = { unknownInstructions };
    } else if (INTERNAL_RESULT_FIELDS_KEPT.has(key)) {
      reduced[key] = out[key];
    }
  }
  return reduced;
}

/**
 * Engine-worker handler body for `decompile.fallback` (see the contract above).
 * @param {any} args
 * @param {{ getStoredBinary: (id: string) => Uint8Array | null }} host
 */
export function runDecompileFallbackInWorker(args, host) {
  const opts = {};
  const keyOrder = Array.isArray(args?.keyOrder) ? args.keyOrder : Object.keys(args?.opts || {});
  const notes = args.notes?.value ? rebuildNoteStore(args.notes.value) : args.notes?.raw;
  let symbolFor;
  if (args?.symbols) {
    if (args.symbols.data) {
      workerSymbols.key = args.symbols.key;
      workerSymbols.index = rebuildSymbolIndex(args.symbols.data);
    } else if (workerSymbols.key !== args.symbols.key || !workerSymbols.index) {
      throw fallbackStateMissing();
    }
    const index = workerSymbols.index;
    // REG-QUERY-WORKER-NAMES (tests/platform/decompile-offthread-fallback.test.mjs):
    // Resolve bogus@GLIBC_2.17 to sub_20000 in both threads. Only queries
    // opt into this policy, and each call supplies its own notes snapshot.
    const context = { notes, symbols:index };
    symbolFor = args.opts?.primaryNameLimitForCalls === true
      ? (a) => resolveCodeSymbolName(index.nameAt(a), a, context)
      : (a) => index.nameAt(a) ?? null;
  } else {
    symbolFor = () => null;
  }
  for (const key of keyOrder) {
    if (key === 'symbolFor') {
      opts.symbolFor = symbolFor;
    } else if (key === 'notes') {
      opts.notes = notes;
    } else if (key === 'fileBytes') {
      const bytes = host.getStoredBinary(String(args.fileBytesId));
      if (!bytes) throw fallbackStateMissing();
      opts.fileBytes = bytes;
    } else {
      opts[key] = args.opts[key];
    }
  }
  const displayOpts = withOriginalSymbols(opts, args.symbols ? workerSymbols?.index : null);
  const reused = workerEngineUsed;
  workerEngineUsed = true;
  let out;
  if (args.engine === true) {
    const run = (wholeOnly) => {
      const runOpts = wholeOnly ? { ...displayOpts, wholeOnly } : displayOpts;
      const fast = tryDecompileFastPath(args.model, runOpts);
      return fast.result ?? decompileJsFallback(args.model, runOpts, fast.fallbackReason);
    };
    try {
      try {
        out = run(reused && !args.allowPrefix);
      } catch (error) {
        if (error?.code !== 'AUTO_WASM_REQUIRED' || !reused || args.allowPrefix || error.limit === 'memory') throw error;
        out = run(false);
      }
    } catch (error) {
      if (error?.code !== 'AUTO_WASM_REQUIRED') throw error;
      return { engineRequired:{ domain:error.domain, operation:error.operation, limit:error.limit ?? null, reused } };
    }
  } else {
    out = decompileJsFallback(args.model, displayOpts, args.fallbackReason ?? null);
  }
  return reduceDecompileResultForTransfer(normalizeSyncDecompileResult(out));
}
