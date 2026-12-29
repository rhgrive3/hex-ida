// @ts-check
/**
 * WO-4 Stage A (L3 + L4 + L5): Main-thread RPC client for Engine Worker.
 *
 * - Routes heavy WASM analysis & decompilation off the main thread.
 * - Supports AbortSignal cancellation + worker terminate/respawn for long
 *   non-interruptible WASM calls without losing binary state.
 * - Provides the Main-Thread WASM Guard (`setMainThreadWasmGuard`) so tests can
 *   mechanically verify 0 heavy WASM calls execute on the main thread.
 */
import { createRespawnController, shouldRespawnOnAbort, DEFAULT_RESPAWN_WORK_THRESHOLD } from './engine-worker-abort.js';

const TYPED_ARRAY_KIND = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag,
).get;

export class MainThreadWasmForbiddenError extends Error {
  constructor(opName) {
    super(`Heavy WASM operation "${opName}" is forbidden on the main thread; route via engine-worker-client.`);
    this.name = 'MainThreadWasmForbiddenError';
    this.opName = opName;
  }
}

let mainThreadWasmGuardEnabled = false;

export function setMainThreadWasmGuard(enabled) {
  mainThreadWasmGuardEnabled = Boolean(enabled);
}

export function isMainThreadWasmGuardEnabled() {
  return mainThreadWasmGuardEnabled;
}

export function isInEngineWorker() {
  return Boolean(globalThis.__HEX_IN_ENGINE_WORKER__);
}

export function assertNotMainThreadWasm(opName = 'wasm_op') {
  if (mainThreadWasmGuardEnabled && !isInEngineWorker()) {
    throw new MainThreadWasmForbiddenError(opName);
  }
}

/**
 * Creates a default transport adapter for Browser Web Workers or Node worker_threads.
 * Also supports injecting a custom `workerFactory` (for tests or Blob-URL CSP sandboxes).
 */
async function createDefaultWorkerAdapter() {
  const workerUrl = new URL('./engine-worker.js', import.meta.url);

  if (typeof Worker === 'function') {
    const w = new Worker(workerUrl, { type: 'module' });
    return {
      postMessage: (msg, transfer) => w.postMessage(msg, transfer || []),
      onMessage: (fn) => {
        const listener = (ev) => fn(ev.data);
        w.addEventListener('message', listener);
        return () => w.removeEventListener('message', listener);
      },
      onError: (fn) => {
        const listener = (ev) => fn(ev?.error || new Error(ev?.message || 'Worker error'));
        w.addEventListener('error', listener);
        return () => w.removeEventListener('error', listener);
      },
      terminate: () => w.terminate(),
    };
  }

  const nodeProcess = /** @type {any} */ (globalThis).process;
  if (typeof nodeProcess !== 'undefined' && nodeProcess?.versions?.node) {
    // Node 22+ provides this lookup without making worker_threads a
    // module import that the protected browser bundle must resolve.
    const { Worker: NodeWorker } = nodeProcess.getBuiltinModule('node:worker_threads');
    const w = new NodeWorker(workerUrl);
    return {
      postMessage: (msg, transfer) => w.postMessage(msg, transfer || []),
      onMessage: (fn) => {
        w.on('message', fn);
        return () => w.off('message', fn);
      },
      onError: (fn) => {
        w.on('error', fn);
        return () => w.off('error', fn);
      },
      terminate: () => w.terminate(),
    };
  }

  throw new Error('No Web Worker or Node worker_threads runtime available');
}

export function createEngineClient({
  maxWorkers = 1,
  workerFactory = null,
  rehydrateTimeoutMs = 60_000,
  respawnThresholdUnits = DEFAULT_RESPAWN_WORK_THRESHOLD,
} = {}) {
  const workerLimit = Math.max(1, Math.min(2, Number(maxWorkers) || 1));
  let nextId = 1;
  let lastRespawnError = null;
  const pending = new Map();
  const retainedBinaries = new Map(); // binaryId -> Uint8Array (for re-hydration after respawn)
  const binaryMutations = new Map(); // binaryId -> ordering state while requests remain outstanding
  let retainedWasmModule = null;
  const adapterCleanups = new WeakMap(); // WeakMap<adapter, () => void>

  function settlePending(id, response, expectedGen = null) {
    const entry = pending.get(id);
    if (!entry) return;
    if (expectedGen !== null && entry.gen !== expectedGen) return;
    pending.delete(id);
    if (entry.cleanupAbort) entry.cleanupAbort();
    if (response.ok) entry.onAcknowledged?.(id);
    entry.resolve(response);
  }

  function failPendingForGeneration(targetGen, code, message, reason) {
    for (const [id, entry] of [...pending.entries()]) {
      if (entry.gen !== targetGen) continue;
      pending.delete(id);
      if (entry.cleanupAbort) entry.cleanupAbort();
      entry.resolve({
        ok: false,
        error: { code, message, reason },
        budget: { units: entry.budgetUnits, used: 0, exhausted: false },
        reasons: [],
      });
    }
  }

  function failAllPending(code, message, reason) {
    const entries = [...pending.entries()];
    pending.clear();
    for (const [, entry] of entries) {
      if (entry.cleanupAbort) entry.cleanupAbort();
      entry.resolve({
        ok: false,
        error: { code, message, reason },
        budget: { units: entry.budgetUnits, used: 0, exhausted: false },
        reasons: [],
      });
    }
  }

  let lifecycle = null;

  async function spawnAdapter(gen) {
    const adapter = workerFactory ? await workerFactory(gen) : await createDefaultWorkerAdapter();
    const unbindMessage = adapter.onMessage((msg) => {
      if (msg && msg.type === 'result' && msg.id != null) {
        settlePending(msg.id, {
          ok: Boolean(msg.ok),
          value: msg.value,
          error: msg.error,
          partial: Boolean(msg.partial),
          budget: msg.budget || { units: Infinity, used: 0, exhausted: false },
          reasons: Array.isArray(msg.reasons) ? msg.reasons : [],
        }, gen);
      }
    });
    const unbindError = adapter.onError((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      failPendingForGeneration(gen, 'worker_error', msg, 'worker_error');
      if (lifecycle) {
        lifecycle.invalidateWorker(adapter, 'worker_error').catch((termErr) => {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[engine-worker-client] invalidateWorker error:', termErr);
          }
        });
      }
    });
    adapterCleanups.set(adapter, () => {
      if (typeof unbindMessage === 'function') unbindMessage();
      if (typeof unbindError === 'function') unbindError();
    });
    return adapter;
  }

  async function terminateAdapter(adapter) {
    const cleanup = adapterCleanups.get(adapter);
    if (cleanup) {
      adapterCleanups.delete(adapter);
      cleanup();
    }
    await adapter.terminate();
  }

  async function rehydrateWorker(adapter, gen) {
    function sendRehydration(method, args, transfer) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        // #10194 ERR-R4-001 (tests/platform/engine-worker.test.mjs):
        // An unacknowledged binary.load must release queued calls.
        // clock-ok: retire an unresponsive transport before dispatch. Analysis uses only work budgets.
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Worker rehydration failed during ${method}: timed out`));
        }, rehydrateTimeoutMs);
        pending.set(id, { resolve, budgetUnits: Infinity, cleanupAbort: () => clearTimeout(timer), gen });
        try {
          adapter.postMessage({ type: 'call', id, method, args, budgetUnits: Infinity }, transfer);
        } catch (error) {
          // Audit F-03: a synchronous send refusal cannot leave an orphaned
          // pending receipt. Regression: tests/platform/engine-worker.test.mjs.
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    }
    if (retainedWasmModule) {
      const res = await sendRehydration('wasm.init', { module: retainedWasmModule });
      if (!res || !res.ok) {
        throw new Error(`Worker rehydration failed during wasm.init: ${res?.error?.message || 'unknown error'}`);
      }
    }
    for (const [binaryId, bytes] of retainedBinaries.entries()) {
      // Copy slice on respawn so main thread keeps authoritative copy if another respawn occurs
      const copy = bytes.slice();
      const res = await sendRehydration('binary.load', { binaryId, bytes: copy }, [copy.buffer]);
      if (!res || !res.ok) {
        throw new Error(`Worker rehydration failed during binary.load(${binaryId}): ${res?.error?.message || 'unknown error'}`);
      }
    }
  }

  lifecycle = createRespawnController({
    spawnWorker: spawnAdapter,
    terminateWorker: terminateAdapter,
    onRespawn: async (adapter, gen) => {
      await rehydrateWorker(adapter, gen);
    },
  });

  function call(method, args = {}, options = {}) {
    return callInternal(method, args, options);
  }

  async function callInternal(method, args = {}, options = {}, onAcknowledged = null) {
    const {
      signal = null,
      budgetUnits = Infinity,
      transfer = [],
      nonInterruptible = false,
      estimatedUnits = 0,
    } = options;

    if (signal && signal.aborted) {
      return {
        ok: false,
        error: { code: 'aborted', message: 'aborted', reason: signal.reason ?? 'aborted' },
        budget: { units: budgetUnits, used: 0, exhausted: false },
        reasons: [],
      };
    }

    const { worker, generation: callGen } = await lifecycle.ensureWorker();
    const id = nextId++;

    if (signal && signal.aborted) {
      return {
        ok: false,
        error: { code: 'aborted', message: 'aborted', reason: signal.reason ?? 'aborted' },
        budget: { units: budgetUnits, used: 0, exhausted: false },
        reasons: [],
      };
    }

    if (lifecycle.isDisposed || lifecycle.currentWorker !== worker || lifecycle.generation !== callGen) {
      return {
        ok: false,
        error: {
          code: lifecycle.isDisposed ? 'disposed' : 'aborted',
          message: lifecycle.isDisposed ? 'Engine worker client disposed' : 'worker generation changed before dispatch',
          reason: lifecycle.isDisposed ? 'disposed' : 'worker_respawned',
        },
        budget: { units: budgetUnits, used: 0, exhausted: false },
        reasons: [],
      };
    }

    return new Promise((resolve) => {
      let cleanupAbort = null;

      if (signal) {
        const onAbort = () => {
          const reason = signal.reason ?? 'aborted';
          if (!pending.has(id)) return;
          // #10194 ERR-R4-002 (tests/platform/engine-worker.test.mjs):
          // a failed abort send leaves the worker busy. Retire it and
          // expose both transport and asynchronous replacement failures.
          let error = { code: 'aborted', message: 'aborted', reason };
          try {
            // #10197 (tests/platform/engine-worker.test.mjs): a local
            // Symbol('cancel') cannot cross postMessage. Send only text so
            // cloning a caller's reason cannot retire a healthy worker.
            const wireReason = typeof reason === 'string' ? reason : 'aborted';
            worker.postMessage({ type: 'abort', id, reason: wireReason });
          } catch (err) {
            error = { code:'transport_error', message:err instanceof Error ? err.message : String(err), reason };
          }
          settlePending(id, {
            ok: false,
            error,
            budget: { units: budgetUnits, used: 0, exhausted: false },
            reasons: [],
          });

          if (error.code === 'transport_error' || shouldRespawnOnAbort({ nonInterruptible, estimatedUnits, respawnThresholdUnits })) {
            failPendingForGeneration(callGen, 'aborted', 'worker respawned', reason);
            lifecycle.respawn(reason).catch((err) => {
              lastRespawnError = err;
              if (typeof console !== 'undefined' && typeof console.warn === 'function') {
                console.warn('[engine-worker-client] respawn failed:', err);
              }
            });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      pending.set(id, { resolve, budgetUnits, cleanupAbort, gen: callGen, onAcknowledged });

      if (lifecycle.isDisposed || lifecycle.currentWorker !== worker || lifecycle.generation !== callGen) {
        settlePending(id, {
          ok: false,
          error: {
            code: lifecycle.isDisposed ? 'disposed' : 'aborted',
            message: lifecycle.isDisposed ? 'Engine worker client disposed' : 'worker generation changed before dispatch',
            reason: lifecycle.isDisposed ? 'disposed' : 'worker_respawned',
          },
          budget: { units: budgetUnits, used: 0, exhausted: false },
          reasons: [],
        });
        return;
      }

      try {
        worker.postMessage(
          { type: 'call', id, method, args, budgetUnits },
          transfer,
        );
      } catch (err) {
        settlePending(id, {
          ok: false,
          error: { code: 'transport_error', message: err instanceof Error ? err.message : String(err) },
          budget: { units: budgetUnits, used: 0, exhausted: false },
          reasons: [],
        });
      }
    });
  }

  async function runBinaryMutation(id, method, args, transfer, snapshot) {
    let state = binaryMutations.get(id);
    if (!state) {
      state = { active: 0, issued: 0, releaseBarrier: 0, lastAck: 0 };
      binaryMutations.set(id, state);
    }
    const issue = ++state.issued;
    state.active += 1;
    if (method === 'binary.release') {
      // A release is an immediate instruction not to restore earlier bytes,
      // even when a respawn aborts the release RPC before its ACK arrives.
      state.releaseBarrier = issue;
      retainedBinaries.delete(id);
    }
    try {
      return await callInternal(method, args, { transfer }, dispatchId => {
        // Audit F-02: only genuine successes publish. A delayed older ACK
        // cannot replace newer bytes or revive a released binary. Failed
        // loads leave the last confirmed state intact.
        // Regression: tests/platform/engine-worker.test.mjs.
        if (issue < state.releaseBarrier || dispatchId <= state.lastAck) return;
        state.lastAck = dispatchId;
        if (snapshot) retainedBinaries.set(id, snapshot);
        else retainedBinaries.delete(id);
      });
    } finally {
      if (--state.active === 0) binaryMutations.delete(id);
    }
  }

  async function loadBinary(binaryId, bytes, { retainForRespawn = false } = {}) {
    const id = String(binaryId || 'default');
    // REG-WORKER-BYTE-WINDOW (tests/performance/large-file-stability.test.mjs):
    // Uint16Array.of(0x1234, 0x5678) must yield [52, 120] and stay attached.
    // The typed-array constructor converts elements into independent bytes.
    // REG-WORKER-VIEW-BRAND (tests/performance/large-file-stability.test.mjs):
    // A DataView tagged BinaryWindow must keep its byte window. The native
    // getter ignores custom tags and returns undefined only for DataViews
    // among ArrayBuffer views, including those from other realms.
    // REG-WORKER-FOREIGN-U8 (same test): a foreign Uint8Array can span
    // a local buffer. Only local byte views opt into transferring it.
    const kind = ArrayBuffer.isView(bytes) ? TYPED_ARRAY_KIND.call(bytes) : null;
    const view = kind === undefined
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice()
      : kind === 'Uint8Array' && bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    // Snapshot retained bytes; the caller may later mutate or transfer its view.
    // Only the non-retained path transfers the caller's buffer to the Worker.
    const snapshot = retainForRespawn ? new Uint8Array(view) : null;
    // REG-WORKER-BYTE-WINDOW (tests/performance/large-file-stability.test.mjs):
    // structured clone copies the entire backing buffer of a subarray. Transfer
    // an owned window instead, leaving the caller's other file ranges intact.
    // Shared buffers cannot transfer and resizable buffers can change size.
    const buffer = view.buffer;
    const transferable = buffer instanceof ArrayBuffer && !('resizable' in buffer && buffer.resizable) &&
      view.byteLength === buffer.byteLength;
    const payload = snapshot ?? (transferable ? view : new Uint8Array(view));
    const transfer = snapshot ? [] : [payload.buffer];
    return runBinaryMutation(id, 'binary.load', { binaryId: id, bytes: payload }, transfer, snapshot);
  }

  async function releaseBinary(binaryId) {
    const id = String(binaryId || 'default');
    return runBinaryMutation(id, 'binary.release', { binaryId: id }, [], null);
  }

  async function initWasm({ module = null, bytes = null } = {}) {
    if (module instanceof WebAssembly.Module) {
      retainedWasmModule = module;
    }
    return call('wasm.init', { module, bytes });
  }

  async function respawn(reason = 'manual') {
    failAllPending('aborted', 'worker respawned', reason);
    return lifecycle.respawn(reason);
  }

  async function dispose() {
    failAllPending('disposed', 'Engine worker client disposed', 'disposed');
    retainedBinaries.clear();
    retainedWasmModule = null;
    await lifecycle.dispose();
  }

  return {
    call,
    loadBinary,
    releaseBinary,
    initWasm,
    respawn,
    dispose,
    get maxWorkers() { return workerLimit; },
    get lastRespawnError() { return lastRespawnError; },
    get pendingCount() { return pending.size; },
    get generation() { return lifecycle.generation; },
    get respawnCount() { return lifecycle.respawnCount; },
    get isDisposed() { return lifecycle.isDisposed; },
  };
}

let sharedEngineClient = null;

export function getSharedEngineClient(options = {}) {
  if (!sharedEngineClient || sharedEngineClient.isDisposed) {
    sharedEngineClient = createEngineClient(options);
  }
  return sharedEngineClient;
}

export async function disposeSharedEngineClient() {
  if (sharedEngineClient) {
    const c = sharedEngineClient;
    sharedEngineClient = null;
    await c.dispose();
  }
}
