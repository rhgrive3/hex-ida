// @ts-check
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

/** @param {any} [options] */
export function createRespawnController({
  spawnWorker,
  terminateWorker,
  onRespawn = null,
} = {}) {
  let worker = null;
  let generation = 0;
  let respawnCount = 0;
  let spawningPromise = null;
  let respawningPromise = null;
  let disposed = false;

  async function safeTerminate(target, reason) {
    if (!target) return;
    try {
      await terminateWorker(target, reason);
    } catch (err) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(`[engine-worker-abort] terminate error (${reason}):`, err);
      }
    }
  }

  async function ensureWorker() {
    if (disposed) {
      throw new Error('Engine worker client has been disposed');
    }
    // #10194 ERR-R4-001 (tests/platform/engine-worker.test.mjs): a
    // retry after a failed binary.load still needs the retained inputs.
    if (!worker && generation && !spawningPromise && !respawningPromise) {
      await respawn('recover');
      if (disposed) throw new Error('Engine worker client has been disposed');
    } else if (respawningPromise) {
      await respawningPromise;
      if (disposed) {
        throw new Error('Engine worker client has been disposed');
      }
    }
    if (worker) {
      return { worker, generation };
    }
    if (!spawningPromise) {
      spawningPromise = (async () => {
        const nextGen = generation + 1;
        const spawned = await spawnWorker(nextGen);
        if (disposed) {
          await safeTerminate(spawned, 'disposed');
          throw new Error('Engine worker client has been disposed');
        }
        generation = nextGen;
        worker = spawned;
        return { worker, generation };
      })();
      spawningPromise.finally(() => {
        spawningPromise = null;
      }).catch(() => {});
    }
    return spawningPromise;
  }

  async function respawn(reason = 'aborted-long-wasm-call') {
    if (disposed) return null;
    if (respawningPromise) {
      return respawningPromise;
    }
    respawningPromise = (async () => {
      if (spawningPromise) {
        try {
          await spawningPromise;
        } catch (err) {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[engine-worker-abort] prior spawn failed before respawn:', err);
          }
        }
      }
      const prev = worker;
      worker = null;
      await safeTerminate(prev, reason);
      if (disposed) return null;
      const nextGen = generation + 1;
      generation = nextGen;
      respawnCount += 1;
      const spawned = await spawnWorker(nextGen);
      if (disposed) {
        await safeTerminate(spawned, 'disposed');
        return null;
      }
      worker = spawned;
      if (typeof onRespawn === 'function') {
        try {
          await onRespawn(spawned, nextGen, reason);
        } catch (err) {
          // #10194 ERR-R5-003 (tests/platform/engine-worker.test.mjs):
          // dispose or worker_error may already own termination while
          // binary.load is pending. Only release a still-owned worker.
          if (worker === spawned) {
            worker = null;
            await safeTerminate(spawned, 'rehydrate_failed');
          }
          throw err;
        }
        if (disposed) return null;
        if (worker !== spawned) throw new Error('Worker invalidated during rehydration');
      }
      return { worker, generation };
    })();

    try {
      return await respawningPromise;
    } finally {
      respawningPromise = null;
    }
  }

  async function invalidateWorker(targetWorker, reason = 'worker_error') {
    if (!targetWorker) return false;
    if (worker === targetWorker) {
      worker = null;
    }
    await safeTerminate(targetWorker, reason);
    return true;
  }

  async function dispose() {
    disposed = true;
    const prev = worker;
    worker = null;
    await safeTerminate(prev, 'disposed');
  }

  return {
    ensureWorker,
    respawn,
    invalidateWorker,
    dispose,
    get currentWorker() { return worker; },
    get generation() { return generation; },
    get respawnCount() { return respawnCount; },
    get isRespawning() { return respawningPromise !== null; },
    get isDisposed() { return disposed; },
  };
}
