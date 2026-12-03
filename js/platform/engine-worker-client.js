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

  if (typeof process !== 'undefined' && process.versions?.node) {
    const { Worker: NodeWorker } = await import('node:worker_threads');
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
  respawnThresholdUnits = DEFAULT_RESPAWN_WORK_THRESHOLD,
} = {}) {
  const workerLimit = Math.max(1, Math.min(2, Number(maxWorkers) || 1));
  let nextId = 1;
  const pending = new Map();
  const retainedBinaries = new Map(); // binaryId -> Uint8Array (for re-hydration after respawn)
  let retainedWasmModule = null;
  let unbindMessage = null;
  let unbindError = null;

  function settlePending(id, response) {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (entry.cleanupAbort) entry.cleanupAbort();
    entry.resolve(response);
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

  async function spawnAdapter() {
    const adapter = workerFactory ? await workerFactory() : await createDefaultWorkerAdapter();
    unbindMessage = adapter.onMessage((msg) => {
      if (msg && msg.type === 'result' && msg.id != null) {
        settlePending(msg.id, {
          ok: Boolean(msg.ok),
          value: msg.value,
          error: msg.error,
          partial: Boolean(msg.partial),
          budget: msg.budget || { units: Infinity, used: 0, exhausted: false },
          reasons: Array.isArray(msg.reasons) ? msg.reasons : [],
        });
      }
    });
    unbindError = adapter.onError((err) => {
      failAllPending('worker_error', err instanceof Error ? err.message : String(err));
    });
    return adapter;
  }

  async function terminateAdapter(adapter) {
    if (unbindMessage) { unbindMessage(); unbindMessage = null; }
    if (unbindError) { unbindError(); unbindError = null; }
    await adapter.terminate();
  }

  async function rehydrateWorker(adapter) {
    if (retainedWasmModule) {
      const id = nextId++;
      await new Promise((resolve) => {
        pending.set(id, { resolve, budgetUnits: Infinity, cleanupAbort: null });
        adapter.postMessage({
          type: 'call',
          id,
          method: 'wasm.init',
          args: { module: retainedWasmModule },
          budgetUnits: Infinity,
        });
      });
    }
    for (const [binaryId, bytes] of retainedBinaries.entries()) {
      const id = nextId++;
      // Copy slice on respawn so main thread keeps authoritative copy if another respawn occurs
      const copy = bytes.slice();
      await new Promise((resolve) => {
        pending.set(id, { resolve, budgetUnits: Infinity, cleanupAbort: null });
        adapter.postMessage(
          { type: 'call', id, method: 'binary.load', args: { binaryId, bytes: copy }, budgetUnits: Infinity },
          [copy.buffer],
        );
      });
    }
  }

  const lifecycle = createRespawnController({
    spawnWorker: spawnAdapter,
    terminateWorker: terminateAdapter,
    onRespawn: async (adapter) => {
      await rehydrateWorker(adapter);
    },
  });

  async function call(method, args = {}, options = {}) {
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

    const { worker } = await lifecycle.ensureWorker();
    const id = nextId++;

    if (signal && signal.aborted) {
      return {
        ok: false,
        error: { code: 'aborted', message: 'aborted', reason: signal.reason ?? 'aborted' },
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
          try {
            worker.postMessage({ type: 'abort', id, reason });
          } catch (err) {
            if (typeof console !== 'undefined' && typeof console.warn === 'function') {
              console.warn('[engine-worker-client] postMessage abort failed:', err);
            }
          }
          settlePending(id, {
            ok: false,
            error: { code: 'aborted', message: 'aborted', reason },
            budget: { units: budgetUnits, used: 0, exhausted: false },
            reasons: [],
          });

          if (shouldRespawnOnAbort({ nonInterruptible, estimatedUnits, respawnThresholdUnits })) {
            lifecycle.respawn(reason).catch((err) => {
              if (typeof console !== 'undefined' && typeof console.warn === 'function') {
                console.warn('[engine-worker-client] respawn failed:', err);
              }
            });
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      pending.set(id, { resolve, budgetUnits, cleanupAbort });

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

  async function loadBinary(binaryId, bytes, { retainForRespawn = false } = {}) {
    const id = String(binaryId || 'default');
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (retainForRespawn) {
      retainedBinaries.set(id, view);
      const copy = view.slice();
      return call('binary.load', { binaryId: id, bytes: copy }, { transfer: [copy.buffer] });
    }
    const transfer = view.byteOffset === 0 && view.byteLength === view.buffer.byteLength
      ? [view.buffer]
      : [];
    return call('binary.load', { binaryId: id, bytes: view }, { transfer });
  }

  async function releaseBinary(binaryId) {
    const id = String(binaryId || 'default');
    retainedBinaries.delete(id);
    return call('binary.release', { binaryId: id });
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
