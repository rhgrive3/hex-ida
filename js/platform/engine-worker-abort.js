/**
 * WO-4 Stage A (L4): Cooperative cancellation & worker respawn controller.
 *
 * - Inside the worker: tracks per-RPC AbortControllers and aborts them immediately
 *   on `{ type: 'abort', id, reason }` messages.
 * - On the client: tracks in-flight RPCs, sends abort signals, and triggers
 *   deterministic worker terminate + respawn when a non-interruptible WASM call
 *   cannot stop within its estimated work boundary.
 */

export const DEFAULT_RESPAWN_WORK_THRESHOLD = 10_000;

export function createWorkerAbortRegistry() {
  const controllers = new Map();

  return {
    register(id) {
      const controller = new AbortController();
      controllers.set(id, controller);
      return controller.signal;
    },

    abort(id, reason = 'aborted') {
      const controller = controllers.get(id);
      if (!controller) return false;
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
      return true;
    },

    release(id) {
      controllers.delete(id);
    },

    abortAll(reason = 'worker-shutdown') {
      for (const controller of controllers.values()) {
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      }
      controllers.clear();
    },

    get activeCount() {
      return controllers.size;
    },
  };
}

/**
 * Decides whether an aborted RPC requires terminating and respawning the worker
 * (e.g., a long-running synchronous WASM call that cannot poll AbortSignal).
 */
export function shouldRespawnOnAbort({
  nonInterruptible = false,
  estimatedUnits = 0,
  respawnThresholdUnits = DEFAULT_RESPAWN_WORK_THRESHOLD,
} = {}) {
  if (nonInterruptible) return true;
  if (Number.isFinite(estimatedUnits) && estimatedUnits >= respawnThresholdUnits) {
    return true;
  }
  return false;
}

export function createRespawnController({
  spawnWorker,
  terminateWorker,
  onRespawn = null,
} = {}) {
  let worker = null;
  let generation = 0;
  let respawnCount = 0;
  let respawningPromise = null;
  let disposed = false;

  async function ensureWorker() {
    if (disposed) {
      throw new Error('Engine worker client has been disposed');
    }
    if (respawningPromise) {
      await respawningPromise;
    }
    if (!worker) {
      generation += 1;
      worker = await spawnWorker(generation);
    }
    return { worker, generation };
  }

  async function respawn(reason = 'aborted-long-wasm-call') {
    if (disposed) return null;
    if (respawningPromise) {
      return respawningPromise;
    }
    respawningPromise = (async () => {
      const prev = worker;
      worker = null;
      if (prev) {
        try {
          await terminateWorker(prev, reason);
        } catch (err) {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[engine-worker-abort] terminate error during respawn:', err);
          }
        }
      }
      if (disposed) return null;
      generation += 1;
      respawnCount += 1;
      worker = await spawnWorker(generation);
      if (typeof onRespawn === 'function') {
        await onRespawn(worker, generation, reason);
      }
      return { worker, generation };
    })();

    try {
      return await respawningPromise;
    } finally {
      respawningPromise = null;
    }
  }

  async function dispose() {
    disposed = true;
    const prev = worker;
    worker = null;
    if (prev) {
      try {
        await terminateWorker(prev, 'disposed');
      } catch (err) {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[engine-worker-abort] terminate error during dispose:', err);
        }
      }
    }
  }

  return {
    ensureWorker,
    respawn,
    dispose,
    get currentWorker() { return worker; },
    get generation() { return generation; },
    get respawnCount() { return respawnCount; },
    get isRespawning() { return respawningPromise !== null; },
    get isDisposed() { return disposed; },
  };
}
