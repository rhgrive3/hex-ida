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
  decompileJsFallback,
  tryDecompileFastPath,
} from '../decompile.js';
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { getHexEngineWasmModule } from '../core/hex-engine-wasm.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { SymbolIndex } from '../symbols.js';
import { NoteStore } from '../names.js';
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
    const client = rpcOpts.client || getSharedEngineClient();
    const res = await client.call('decompile', {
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
      throw new Error(res.error?.message || 'Worker decompile failed');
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
    const fast = tryDecompileFastPath(model, opts);
    let out = fast.result;
    if (!out) {
      const reduced = await decompileFallbackInWorker(model, opts, fast.fallbackReason, rpcOpts, signal);
      if (reduced) return reduced;
      if (signal?.aborted) throw new AbortError(signal.reason ?? 'aborted');
      out = decompileJsFallback(model, opts, fast.fallbackReason);
    }
    if (signal?.aborted) {
      throw new AbortError(signal.reason ?? 'aborted');
    }
    return normalizeSyncDecompileResult(out);
  }

  // In-worker or direct sync-compatible path with AbortSignal & metadata normalization
  const out = syncDecompile(model, opts);
  if (signal?.aborted) {
    throw new AbortError(signal.reason ?? 'aborted');
  }
  return normalizeSyncDecompileResult(out);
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
const FALLBACK_STATE_MISSING = 'decompile-fallback-state-missing';
const INTERNAL_RESULT_FIELDS = new Set(DECOMPILE_INTERNAL_FIELDS);
const INTERNAL_RESULT_FIELDS_KEPT = new Set(['engine', 'fallbackReason', 'loss_flags', 'reasons']);
const NOTE_FIELDS = ['id', 'names', 'comments', 'vars', 'types', 'structs', 'dirty', '_revCounter'];
const NOTE_LOOKUPS = ['nameOf', 'comment', 'varName', 'typeOf', 'nameEntries'];

const fallbackHost = {
  client: null,
  wasmModule: null,
  wasmReady: null,
  symbolIds: new WeakMap(),
  nextSymbolId: 1,
  sentSymbolsKey: null,
  sentSymbolsGeneration: -1,
  binaryBytes: null,
  binaryId: null,
  binarySeq: 0,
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
  fallbackHost.binaryBytes = null;
  fallbackHost.binaryId = null;
  return prev;
}

function hasPrototypeMethods(obj, proto, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(obj, name) || obj[name] !== proto[name]) return false;
  }
  return true;
}

function isPlainSymbolIndex(symbols) {
  return symbols instanceof SymbolIndex
    && hasPrototypeMethods(symbols, SymbolIndex.prototype, ['nameAt', 'exact', '_floor']);
}

function isPlainNoteStore(notes) {
  return notes instanceof NoteStore
    && hasPrototypeMethods(notes, NoteStore.prototype, NOTE_LOOKUPS);
}

/**
 * Which calls may run in the worker. `offThreadFallback.symbols` is the
 * symbol table behind the caller's `symbolFor` closure, which must be exactly
 * `(a) => symbols?.nameAt?.(a) ?? null`.
 */
function fallbackWorkerEligible(opts, fallbackReason, rpcOpts) {
  if (globalThis.__HEX_DECOMPILE_OFFTHREAD__ === false) return false;
  if (isMainThreadWasmGuardEnabled()) return false;
  if (!fallbackHost.client && typeof Worker !== 'function') return false;
  if (getEngineMode(opts) !== 'auto') return false;
  if (fallbackReason === 'wasm_disabled' || fallbackReason === 'wasm_unavailable') return false;
  const wasmModule = getHexEngineWasmModule();
  if (typeof WebAssembly !== 'object' || !(wasmModule instanceof WebAssembly.Module)) return false;
  const symbols = rpcOpts.offThreadFallback.symbols ?? null;
  for (const [key, value] of Object.entries(opts || {})) {
    if (key === 'symbolFor') {
      if (typeof value !== 'function' || (symbols != null && !isPlainSymbolIndex(symbols))) return false;
    } else if (key === 'notes') {
      if (value != null && !isPlainNoteStore(value)) return false;
    } else if (key === 'fileBytes') {
      if (value != null && (!(value instanceof Uint8Array) || value.byteLength > FALLBACK_WORKER_MAX_FILE_BYTES)) return false;
    } else if (typeof value === 'function' || key === 'signal' || key === 'budget') {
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
    fallbackHost.binaryBytes = null;
    fallbackHost.binaryId = null;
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
  const res = await fallbackHost.wasmReady;
  if (!res || !res.ok) {
    fallbackHost.wasmReady = null;
    return false;
  }
  return true;
}

async function ensureFallbackBinary(client, bytes) {
  if (fallbackHost.binaryBytes === bytes && fallbackHost.binaryId) return fallbackHost.binaryId;
  if (fallbackHost.binaryId) {
    const prevId = fallbackHost.binaryId;
    fallbackHost.binaryBytes = null;
    fallbackHost.binaryId = null;
    await client.releaseBinary(prevId);
  }
  const id = `decompile-fallback-file-${++fallbackHost.binarySeq}`;
  const res = await client.loadBinary(id, bytes, { retainForRespawn: true });
  if (!res || !res.ok) return null;
  fallbackHost.binaryBytes = bytes;
  fallbackHost.binaryId = id;
  return id;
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

async function decompileFallbackInWorker(model, opts, fallbackReason, rpcOpts, signal) {
  if (!fallbackWorkerEligible(opts, fallbackReason, rpcOpts)) return null;
  const aborted = () => new AbortError(signal?.reason ?? 'aborted');
  const keyOrder = Object.keys(opts);
  const symbols = 'symbolFor' in opts ? (rpcOpts.offThreadFallback.symbols ?? null) : undefined;
  const notes = opts.notes != null ? notesSnapshot(opts.notes) : null;
  const hasNotesKey = Object.prototype.hasOwnProperty.call(opts, 'notes');
  let forceSymbols = false;
  clearFallbackIdleRelease();
  fallbackHost.inFlight++;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const client = fallbackClient();
      if (!(await ensureFallbackWasm(client))) break;
      if (signal?.aborted) throw aborted();
      const cloneOpts = {};
      let fileBytesId = null;
      for (const key of keyOrder) {
        if (key === 'symbolFor' || key === 'notes') continue;
        if (key === 'fileBytes' && opts.fileBytes instanceof Uint8Array) {
          fileBytesId = await ensureFallbackBinary(client, opts.fileBytes);
          if (!fileBytesId) break;
          continue;
        }
        cloneOpts[key] = opts[key];
      }
      if (opts.fileBytes instanceof Uint8Array && !fileBytesId) break;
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
        fileBytesId,
        notes: hasNotesKey ? { value: notes, raw: opts.notes == null ? opts.notes : undefined } : null,
        // null: no table (or no symbolFor at all), so symbolFor answers null.
        symbols: !symbols ? null : {
          key: symbolsKey,
          data: sendSymbols ? {
            addrs: symbols.addrs,
            names: symbols.names,
            kinds: symbols.kinds,
            renames: symbols.renames,
          } : null,
        },
      };
      const res = await client.call('decompile.fallback', args, { signal });
      if (res.ok) {
        if (symbols) {
          fallbackHost.sentSymbolsKey = symbolsKey;
          fallbackHost.sentSymbolsGeneration = client.generation;
        }
        // The worker's telemetry is its own; keep this thread's result counter whole.
        recordFallback('decompile_result:js');
        return res.value;
      }
      if (signal?.aborted) {
        // The worker is still busy with the abandoned decompile: stop it now
        // (no CPU spent on a result nobody waits for). The next fallback
        // starts a fresh worker on demand.
        disposeFallbackClient(client);
        throw aborted();
      }
      const code = res.error?.code;
      if (code === 'disposed' || code === 'aborted' || code === 'worker_error') continue;
      if (res.error?.message === FALLBACK_STATE_MISSING) {
        forceSymbols = true;
        continue;
      }
      break;
    }
    recordFallback('decompile:offthread_fallback_failed');
    return null;
  } catch (err) {
    if (err instanceof AbortError || signal?.aborted) throw err instanceof AbortError ? err : aborted();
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

function rebuildSymbolIndex(data) {
  const index = Object.create(SymbolIndex.prototype);
  index.addrs = data.addrs;
  index.names = data.names;
  index.kinds = data.kinds;
  index.renames = data.renames instanceof Map ? data.renames : new Map();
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
  let symbolFor;
  if (args?.symbols) {
    if (args.symbols.data) {
      workerSymbols.key = args.symbols.key;
      workerSymbols.index = rebuildSymbolIndex(args.symbols.data);
    } else if (workerSymbols.key !== args.symbols.key || !workerSymbols.index) {
      throw new Error(FALLBACK_STATE_MISSING);
    }
    const index = workerSymbols.index;
    symbolFor = (a) => index.nameAt(a) ?? null;
  } else {
    symbolFor = () => null;
  }
  for (const key of keyOrder) {
    if (key === 'symbolFor') {
      opts.symbolFor = symbolFor;
    } else if (key === 'notes') {
      opts.notes = args.notes?.value ? rebuildNoteStore(args.notes.value) : args.notes?.raw;
    } else if (key === 'fileBytes') {
      const bytes = host.getStoredBinary(String(args.fileBytesId));
      if (!bytes) throw new Error(FALLBACK_STATE_MISSING);
      opts.fileBytes = bytes;
    } else {
      opts[key] = args.opts[key];
    }
  }
  const out = normalizeSyncDecompileResult(decompileJsFallback(args.model, opts, args.fallbackReason ?? null));
  return reduceDecompileResultForTransfer(out);
}
