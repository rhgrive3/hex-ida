// @ts-check
/**
 * WO-4 Stage A (L3): Analysis & Decompiler Engine Worker.
 *
 * Hosts heavy WASM analysis, decompilation, co-citation, and structural passes
 * off the main thread. Reuses a single compiled WebAssembly.Module and stores
 * binary byte buffers once per worker (via transfer or Blob, never SharedArrayBuffer).
 *
 * Works identically in browser Web Workers, Node.js worker_threads, Blob URL
 * embedded sandboxes, and in-process MessageChannel test harnesses.
 */
import { WorkBudget, AbortError } from './work-budget.js';
import { createWorkerAbortRegistry } from './engine-worker-abort.js';
import { recordFallback } from '../core/wasm-telemetry.js';

export const MAX_BINARY_STORE_BYTES = 128 * 1024 * 1024;
const handlers = new Map();
const binaryStore = new Map();
let binaryStoreBytes = 0;
let compiledWasmModule = null;
let engineWorkerRefCount = 0;
let engineWorkerHostActive = false;

function syncEngineWorkerFlag() {
  globalThis.__HEX_IN_ENGINE_WORKER__ = engineWorkerHostActive || engineWorkerRefCount > 0;
}

async function withEngineWorkerFlag(fn) {
  engineWorkerRefCount += 1;
  syncEngineWorkerFlag();
  try {
    return await fn();
  } finally {
    engineWorkerRefCount = Math.max(0, engineWorkerRefCount - 1);
    syncEngineWorkerFlag();
  }
}

export function registerHandler(method, fn) {
  if (typeof method !== 'string' || !method) {
    throw new TypeError('Handler method name must be a non-empty string');
  }
  if (typeof fn !== 'function') {
    throw new TypeError(`Handler for "${method}" must be a function`);
  }
  handlers.set(method, fn);
}

export function getRegisteredHandlers() {
  return [...handlers.keys()].sort();
}

export function getStoredBinary(binaryId) {
  const key = String(binaryId);
  const existing = binaryStore.get(key) || null;
  if (existing) {
    binaryStore.delete(key);
    binaryStore.set(key, existing);
  }
  return existing;
}

export function getBinaryStoreStats() {
  return { count: binaryStore.size, bytes: binaryStoreBytes, maxBytes: MAX_BINARY_STORE_BYTES };
}

export function clearBinaryStore() {
  const released = binaryStore.size;
  binaryStore.clear();
  binaryStoreBytes = 0;
  return released;
}

function storeBinaryBounded(id, bytes) {
  const length = bytes.byteLength;
  if (length > MAX_BINARY_STORE_BYTES) {
    recordFallback('engine_worker:binary_store_size_limit');
    throw new RangeError(`binary.load payload (${length} bytes) exceeds MAX_BINARY_STORE_BYTES (${MAX_BINARY_STORE_BYTES})`);
  }
  // REG-WORKER-BYTE-WINDOW (tests/performance/large-file-stability.test.mjs):
  // direct RPC callers can also supply a 3-byte window into a large file.
  // Own exactly the charged bytes before replacing any existing entry.
  // A growable shared view could otherwise grow from 5 to 1024 bytes after
  // admission. Pin the copy to the length that passed the size check.
  if (!(bytes.buffer instanceof ArrayBuffer) || bytes.buffer.resizable || bytes.buffer.byteLength !== length) {
    bytes = new Uint8Array(new Uint8Array(bytes.buffer, bytes.byteOffset, length));
  }
  const existing = binaryStore.get(id);
  if (existing) {
    binaryStoreBytes = Math.max(0, binaryStoreBytes - existing.byteLength);
    binaryStore.delete(id);
  }
  const evicted = [];
  while (binaryStoreBytes + bytes.byteLength > MAX_BINARY_STORE_BYTES && binaryStore.size > 0) {
    const oldestKey = binaryStore.keys().next().value;
    const oldest = binaryStore.get(oldestKey);
    binaryStore.delete(oldestKey);
    binaryStoreBytes = Math.max(0, binaryStoreBytes - (oldest?.byteLength ?? 0));
    evicted.push(oldestKey);
  }
  if (evicted.length > 0) {
    recordFallback('engine_worker:binary_store_evicted');
  }
  binaryStore.set(id, bytes);
  binaryStoreBytes += bytes.byteLength;
  // REG-WORKER-LOAD-ACK (tests/performance/large-file-stability.test.mjs):
  // The caller's shared view can grow from 5 to 1024 during the copy.
  // Acknowledge exactly the bytes committed and charged above.
  return { byteLength: bytes.byteLength, evicted };
}

export function getCompiledWasmModule() {
  return compiledWasmModule;
}

// Built-in core handlers
registerHandler('ping', async (args, { budget }) => {
  budget.spend(1);
  return { pong: true, echo: args?.echo ?? null };
});

registerHandler('binary.load', async (args, { budget }) => {
  budget.spend(1);
  budget.throwIfAborted();
  const id = String(args?.binaryId || 'default');
  const raw = args?.bytes;
  let bytes = null;
  if (raw instanceof Uint8Array) {
    bytes = raw;
  } else if (raw instanceof ArrayBuffer) {
    bytes = new Uint8Array(raw);
  } else if (ArrayBuffer.isView(raw)) {
    bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  } else if (typeof Blob !== 'undefined' && raw instanceof Blob) {
    const blobSize = Number(raw.size);
    if (Number.isFinite(blobSize) && blobSize > MAX_BINARY_STORE_BYTES) {
      recordFallback('engine_worker:binary_store_size_limit');
      throw new RangeError(`binary.load Blob (${blobSize} bytes) exceeds MAX_BINARY_STORE_BYTES (${MAX_BINARY_STORE_BYTES})`);
    }
    const ab = await raw.arrayBuffer();
    budget.throwIfAborted();
    bytes = new Uint8Array(ab);
  } else {
    throw new TypeError('binary.load requires Uint8Array, ArrayBuffer, TypedArray, or Blob');
  }
  const { byteLength, evicted } = storeBinaryBounded(id, bytes);
  return { binaryId: id, byteLength, ...(evicted.length > 0 ? { evicted } : {}) };
});

registerHandler('binary.release', async (args, { budget }) => {
  budget.spend(1);
  const id = String(args?.binaryId || 'default');
  const existing = binaryStore.get(id);
  const existed = binaryStore.delete(id);
  if (existing) {
    binaryStoreBytes = Math.max(0, binaryStoreBytes - existing.byteLength);
  }
  return { binaryId: id, released: existed };
});

registerHandler('binary.clear', async (_args, { budget }) => {
  budget.spend(1);
  const released = clearBinaryStore();
  return { cleared: true, released };
});

registerHandler('wasm.init', async (args, { budget }) => {
  budget.spend(1);
  if (compiledWasmModule && !args?.forceRecompile) {
    return { compiled: true, reused: true };
  }
  if (args?.module instanceof WebAssembly.Module) {
    compiledWasmModule = args.module;
    globalThis.__HEX_ENGINE_WASM_MODULE__ = compiledWasmModule;
    return { compiled: true, reused: false, source: 'module' };
  }
  if (args?.bytes) {
    const buf = args.bytes instanceof Uint8Array ? args.bytes : new Uint8Array(args.bytes);
    compiledWasmModule = await WebAssembly.compile(buf);
    globalThis.__HEX_ENGINE_WASM_MODULE__ = compiledWasmModule;
    return { compiled: true, reused: false, source: 'bytes' };
  }
  return { compiled: Boolean(compiledWasmModule), reused: Boolean(compiledWasmModule) };
});

registerHandler('work.loop', async (args, { budget, reasons }) => {
  const steps = Number.isFinite(args?.steps) ? Math.max(0, Math.floor(args.steps)) : 10;
  const yieldEvery = Number.isFinite(args?.yieldEvery) && args.yieldEvery > 0
    ? Math.floor(args.yieldEvery)
    : 0;
  let completed = 0;
  for (let i = 0; i < steps; i++) {
    if (!budget.spend(1)) {
      reasons.push({ feature: 'work.loop', reason: 'budget_exhausted', completed, steps });
      return { completed, steps, partial: true };
    }
    completed += 1;
    if (yieldEvery > 0 && completed % yieldEvery === 0) {
      await Promise.resolve();
    }
  }
  return { completed, steps, partial: false };
});

registerHandler('decompile', async (args, { budget, signal, reasons }) => {
  budget.spend(1);
  const { decompile, decompileWithProof } = await import('../decompile.js');
  const model = args?.model;
  const opts = {
    ...(args?.opts || {}),
    ...(args?.directNames instanceof Map ? {symbolFor:address => {
      const name = args.directNames.get(address);
      // REG-FRAME-INPUT-RPC: a failed lookup must also veto leaf inference.
      if (name === false) throw new Error('direct symbol lookup failed');
      return name ?? null;
    }} : {}),
    signal,
    budget,
  };
  return withEngineWorkerFlag(async () => {
    const result = args?.withProof
      ? await decompileWithProof(model, opts, args?.proofOptions || {})
      : decompile(model, opts);
    budget.throwIfAborted();
    if (result && typeof result === 'object') {
      if (result.engine === 'js' && result.fallbackReason) {
        reasons.push({
          feature: 'decompile',
          reason: String(result.fallbackReason),
          engine: 'js',
        });
      }
      if (Array.isArray(result.reasons)) {
        for (const r of result.reasons) reasons.push(r);
      }
    }
    return result;
  });
});

// The JS decompiler half of `decompile()` for a call whose fast path already
// declined on the main thread (js/platform/decompile-rpc.js documents the
// equality contract). The result is reduced to its publishable fields.
registerHandler('decompile.fallback', async (args, { budget }) => {
  budget.spend(1);
  const { runDecompileFallbackInWorker } = await import('./decompile-rpc.js');
  return withEngineWorkerFlag(async () => {
    const result = runDecompileFallbackInWorker(args, {
      getStoredBinary: (id) => binaryStore.get(String(id)) || null,
    });
    budget.throwIfAborted();
    return result;
  });
});

registerHandler('wasm.runStructuralAnalysis', async (args, { budget, signal, reasons }) => {
  budget.spend(1);
  const { runWasmStructuralAnalysis } = await import('../analysis/wasm-suite.js');
  const opts = { ...(args?.opts || {}) };
  if (args?.binaryId && !opts.bytes) {
    const stored = binaryStore.get(String(args.binaryId));
    if (stored) opts.bytes = stored;
  }
  opts.budget = budget;
  opts.signal = signal;

  return withEngineWorkerFlag(async () => {
    const result = runWasmStructuralAnalysis(opts);
    budget.throwIfAborted();
    if (result && Array.isArray(result.reasons)) {
      for (const r of result.reasons) reasons.push(r);
    }
    return result;
  });
});

registerHandler('wasm.call', async (args, { budget, signal, reasons }) => {
  budget.spend(1);
  const fnName = String(args?.fnName || '');
  if (!fnName) {
    throw new TypeError('wasm.call requires fnName');
  }
  const suite = await import('../analysis/wasm-suite.js');
  // Audit F-07: cancel may arrive while the dynamic import is in flight.
  // Do not enter a scanner after that wait. The generic RPC preserves each
  // scanner's argument contract. Regression: tests/platform/engine-worker.test.mjs.
  budget.throwIfAborted();
  const fn = suite[fnName];
  if (typeof fn !== 'function') {
    throw new Error(`Unknown wasm-suite export: ${fnName}`);
  }
  const callArgs = Array.isArray(args?.fnArgs) ? args.fnArgs.slice() : [];
  if (args?.binaryId && Number.isInteger(args?.binaryArgIndex)) {
    const stored = binaryStore.get(String(args.binaryId));
    if (stored) callArgs[args.binaryArgIndex] = stored;
  }
  return withEngineWorkerFlag(async () => {
    const result = await fn(...callArgs);
    budget.throwIfAborted();
    if (result && Array.isArray(result.reasons)) {
      for (const r of result.reasons) reasons.push(r);
    }
    return result;
  });
});

const RPC_CAUSE_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
function rpcCauseCode(err) {
  const code = err && typeof err === 'object' ? err.code : undefined;
  return typeof code === 'string' && RPC_CAUSE_CODE.test(code) ? code : undefined;
}

export function createWorkerMessageDispatcher(postMessageFn) {
  const abortRegistry = createWorkerAbortRegistry();

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'abort') {
      abortRegistry.abort(msg.id, msg.reason ?? 'aborted');
      return;
    }

    if (msg.type !== 'call') return;

    const id = msg.id;
    const method = msg.method;
    const budgetUnits = msg.budgetUnits ?? Infinity;
    const signal = abortRegistry.register(id);
    let budget;
    const reasons = [];

    const errorReply = (err) => {
      const isAbort = err instanceof AbortError || err?.name === 'AbortError' || signal.aborted;
      return {
        type: 'result',
        id,
        ok: false,
        error: {
          code: isAbort ? 'aborted' : budget ? 'internal' : 'invalid_argument',
          message: err instanceof Error ? err.message : String(err),
          reason: isAbort ? (err?.reason ?? signal.reason ?? 'aborted') : undefined,
          // The handler's own typed cause is separate from the stable
          // dispatcher-level category above.
          causeCode: !isAbort ? rpcCauseCode(err) : undefined,
          // Send only the structured, cloneable cause used by the UI.
          ...(!isAbort && err?.code === 'AUTO_WASM_REQUIRED' &&
              typeof err.domain === 'string' && typeof err.operation === 'string'
            ? { engineRequired: { domain:err.domain, operation:err.operation,
                limit:err.limit === 'size' || err.limit === 'memory' ? err.limit : null } }
            : {}),
        },
        budget: budget?.toJSON() ?? null,
        reasons,
      };
    };

    let reply;
    try {
      budget = new WorkBudget({ units: budgetUnits, signal });
      const handler = handlers.get(method);
      if (!handler) {
        reply = {
          type: 'result',
          id,
          ok: false,
          error: { code: 'unknown_method', message: `Unknown RPC method: ${String(method)}` },
          budget: budget.toJSON(),
          reasons,
        };
      } else {
        const value = await handler(msg.args ?? {}, {
          budget,
          signal,
          reasons,
          port: { postMessage: postMessageFn },
          binaryStore,
        });
        budget.throwIfAborted();

        const partial = Boolean(
          budget.exhausted
          || (value && typeof value === 'object' && value.partial === true)
        );
        if (budget.exhausted && !reasons.some((r) => r?.reason === 'budget_exhausted')) {
          reasons.push({ feature: method, reason: 'budget_exhausted' });
        }
        reply = { type: 'result', id, ok: true, value, partial, budget: budget.toJSON(), reasons };
      }
    } catch (error) {
      reply = errorReply(error);
    } finally {
      abortRegistry.release(id);
    }
    try {
      postMessageFn(reply);
    } catch (error) {
      // Audit F-04: if a success cannot be cloned, still send a simple
      // failure reply. Never replace a primary failure envelope after a
      // closed transport; let the Worker host surface the delivery error.
      // Regression: tests/platform/engine-worker.test.mjs.
      if (!reply.ok) throw error;
      postMessageFn(errorReply(error));
    }
  }

  return {
    handleMessage,
    abortRegistry,
  };
}

function dispatchWorkerMessage(dispatcher, message) {
  dispatcher.handleMessage(message).catch(error => {
    // The result channel may be closed. Use the host's Worker error event
    // to let its client reject outstanding work, not an unhandled Promise.
    queueMicrotask(() => { throw error; });
  });
}

// Auto-bind when executed inside a Browser Web Worker or Node worker_threads
async function autoBindWorkerHost() {
  if (typeof globalThis.postMessage === 'function' && typeof globalThis.document === 'undefined' && typeof globalThis.self === 'object' && globalThis.self === globalThis) {
    engineWorkerHostActive = true;
    syncEngineWorkerFlag();
    const dispatcher = createWorkerMessageDispatcher((payload, transfer) => {
      globalThis.postMessage(payload, transfer || []);
    });
    globalThis.addEventListener('message', (event) => {
      dispatchWorkerMessage(dispatcher, event.data);
    });
    return;
  }

  const nodeProcess = /** @type {any} */ (globalThis).process;
  if (typeof nodeProcess !== 'undefined' && nodeProcess?.versions?.node) {
    try {
      // This branch is Node-only; the protected IIFE has no Node imports.
      const wt = nodeProcess.getBuiltinModule('node:worker_threads');
      if (!wt.isMainThread && wt.parentPort) {
        engineWorkerHostActive = true;
        syncEngineWorkerFlag();
        const dispatcher = createWorkerMessageDispatcher((payload, transfer) => {
          wt.parentPort.postMessage(payload, transfer || []);
        });
        wt.parentPort.on('message', (data) => {
          dispatchWorkerMessage(dispatcher, data);
        });
      }
    } catch (err) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[engine-worker] worker_threads unavailable:', err);
      }
    }
  }
}

autoBindWorkerHost();
