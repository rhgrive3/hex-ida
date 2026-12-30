import { isWasmEngineAvailable } from '../core/hex-engine-bridge.js';
import { captureAutoWords, autoWordTargets, verifyAutoRows } from '../analysis/auto-verify-wasm.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { analyzeFunctionCached, resolvePointerBytes, supportsArm64SemanticAnalysis } from '../analyze.js';
import { CHUNK_ROWS } from '../backend.js';

// Only windows captured here own transferable bytes. An external rows
// option, including its nested buffers, always remains caller-owned.
const workerTransfers = new WeakMap();

const DEFAULT_PER_FUNCTION_BUDGET_MS = 1500;
const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 30_000;
const WORKER_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_PINPOINT_WORKER_URL = new URL('../analysis/pinpoint-worker.js', import.meta.url);

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(reason == null ? 'Analysis cancelled.' : String(reason));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  if (reason !== undefined) error.reason = reason;
  return error;
}

function isAbortError(error, signal = null) {
  return !!(signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR');
}

function hydrateModelBlockOfRow(model) {
  if (!model || typeof model !== 'object' || typeof model.blockOfRow === 'function') return model;
  if (!Array.isArray(model.semantic)) return model;
  model.blockOfRow = (row) => model.semantic.find((block) => row >= block.startRow && row <= block.endRow) || null;
  return model;
}

function combineSignals(...signals) {
  const active = signals.filter(Boolean);
  if (!active.length) return { signal: null, dispose() {} };
  if (active.length === 1) return { signal: active[0], dispose() {} };

  const controller = new AbortController();
  const listeners = [];
  const forward = (signal) => {
    if (!controller.signal.aborted) controller.abort(signal.reason ?? 'cancelled');
  };
  for (const signal of active) {
    if (signal.aborted) {
      forward(signal);
      break;
    }
    const listener = () => forward(signal);
    signal.addEventListener('abort', listener, { once: true });
    listeners.push([signal, listener]);
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener);
    },
  };
}

function bindCancellation(request, signals) {
  if (!request || typeof request.then !== 'function') return request;
  const listeners = [];
  let settled = false;
  let cancelled = false;
  const cleanup = () => {
    if (settled) return;
    settled = true;
    for (const [signal, listener] of listeners) signal.removeEventListener('abort', listener);
  };
  const cancel = () => {
    if (settled || cancelled) return;
    cancelled = true;
    try { request.cancel?.(); } catch { recordFallback('pinpoint-runtime:catch_L69'); }
  };
  for (const signal of signals.filter(Boolean)) {
    if (signal.aborted) {
      cancel();
      continue;
    }
    const listener = cancel;
    signal.addEventListener('abort', listener, { once: true });
    listeners.push([signal, listener]);
  }
  Promise.resolve(request).then(cleanup, cleanup);
  return request;
}

function storeValue(app, key) {
  try { return typeof app?.store?.get === 'function' ? app.store.get(key) : (app?.store?.[key] ?? null); }
  catch { return null; }
}

function activeArchitecture(app) {
  const val = storeValue(app, 'architecture')
    ?? storeValue(app, 'capability')?.architecture
    ?? (typeof app?.currentSlice === 'function' ? app.currentSlice()?.capability?.architecture : null);
  return typeof val === 'string' ? val.trim().toLowerCase() : '';
}

function fixedInstructionSize(app) {
  const cap = storeValue(app, 'capability');
  const explicit = cap && typeof cap === 'object' ? cap.fixedInstructionSize : null;
  return explicit != null && Number.isFinite(Number(explicit)) ? Number(explicit) : null;
}

function isLegacyArm64Candidate(app, arch = activeArchitecture(app)) {
  const fixed = fixedInstructionSize(app);
  // Positive proof only: the row-based fallback is valid for proven 4-byte
  // ARM64/AArch64 streams, so an absent/unknown architecture is not ARM64
  // evidence and must fail closed (#5818).
  if (!supportsArm64SemanticAnalysis(arch)) return false;
  if (fixed != null && fixed !== 4) return false;
  return true;
}

// REG-PINPOINT-VERIFY: EM_AARCH64 in ELFCLASS32 still has four-byte
// instructions and the name "arm64". Never feed its addresses into a
// verifier built for LP64, even if a second metadata source claims LP64.
function supportsPinpointVerifier(app) {
  const arch = activeArchitecture(app);
  if (!isLegacyArm64Candidate(app, arch) || resolvePointerBytes(arch) !== 8) return false;
  const slice = typeof app?.currentSlice === 'function' ? app.currentSlice() : null;
  // A legacy fallback capability can omit bits. The original slice still
  // carries info.is64 and, for platform images, the format descriptor.
  const info = slice?.info;
  for (const source of [storeValue(app, 'capability'), slice?.capability, info?.capability,
    info?.descriptor?.formatMetadata, info, slice]) {
    for (const meta of [source, source?.metadata]) {
      if (!meta) continue;
      if ((meta.is64 != null && meta.is64 !== true) || (meta.bits != null && meta.bits !== 64) ||
          (meta.pointerSize != null && meta.pointerSize !== 8) ||
          (meta.fixedInstructionSize != null && meta.fixedInstructionSize !== 4) ||
          meta.ilp32 === true || /ilp32/i.test(meta.abi ?? '') || /ilp32/i.test(meta.dataModel ?? '')) return false;
      for (const name of [meta.architecture, meta.arch, meta.cpu]) {
        if (name != null && resolvePointerBytes(name) !== 8) return false;
      }
      if (resolvePointerBytes({
        architecture: arch, pointerWidth: meta.pointerWidth,
        pointerBytes: meta.pointerBytes, pointerBits: meta.pointerBits,
      }) !== 8) return false;
    }
  }
  return true;
}

export function canVerifyPinpointWithWasm(app) {
  return supportsPinpointVerifier(app) && typeof app?.backend?.fetchChunk === 'function'
    && isWasmEngineAvailable();
}

function analysisRegionFor(app, addr, fallbackRegion) {
  if (typeof app?.executableRegionFor === 'function') {
    return app.executableRegionFor(BigInt(addr));
  }
  return fallbackRegion || null;
}

async function canonicalPinpointModel(app, addr, signal, options) {
  const queries = app?.analysisQueries;
  if (!queries || typeof queries.snapshot !== 'function' || typeof queries.function !== 'function') return undefined;
  const queryOptions = { ...(options || {}), texts:false, signal };
  const snapshot = await queries.snapshot(queryOptions);
  const result = await queries.function(snapshot, addr, queryOptions);
  if (!result || result.completeness === 'unsupported' || result.value == null) return null;
  // Pinpoint's preserved heuristics consume the legacy semantic-model surface.
  // Architecture-specific producers may not expose that projection yet; in that
  // case we keep the candidate but add no fabricated ARM64 verification evidence.
  return result.value.model ?? result.value.semanticAnalysis?.model ?? null;
}

function yieldToEventLoop(signal = null) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const onAbort = () => {
      if (done) return;
      done = true;
      if (timer != null) clearTimeout(timer);
      reject(abortError(signal));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, 0);
  });
}

function markWorkerFallbackError(error) {
  const err = error instanceof Error ? error : new Error(String(error ?? 'Pinpoint worker unavailable'));
  err.pinpointWorkerFallback = true;
  return err;
}

export function createPinpointWorkerClient({
  WorkerCtor = typeof globalThis.Worker === 'function' ? globalThis.Worker : null,
  workerUrl = DEFAULT_PINPOINT_WORKER_URL,
  autoVerify = false,
  idleTimeoutMs = DEFAULT_WORKER_IDLE_TIMEOUT_MS,
} = {}) {
  let worker = null;
  let workerReady = false;
  let detachWorker = null;
  let startupTimer = null;
  let nextId = 1;
  let idleTimer = null;
  let activeEntry = null;
  let disposed = false;
  const queue = [];

  const clearIdleTimer = () => {
    if (idleTimer != null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleIdleCleanup = () => {
    clearIdleTimer();
    if (!worker || !workerReady || activeEntry || queue.length > 0) return;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => { // clock-ok: reclaims an idle worker; no analysis result depends on it
      idleTimer = null;
      if (!activeEntry && queue.length === 0 && worker) {
        terminateWorker(null);
      }
    }, idleTimeoutMs);
    if (typeof idleTimer?.unref === 'function') idleTimer.unref();
  };

  const MAX_CONSECUTIVE_WORKER_FAILURES = 3;
  let consecutiveFailures = 0;
  let drainQueue = () => {};

  const clearStartupTimer = () => {
    if (startupTimer == null) return;
    clearTimeout(startupTimer);
    startupTimer = null;
  };

  const rejectQueue = (reasonError) => {
    for (const entry of queue.splice(0)) {
      entry.cleanup();
      entry.reject(reasonError);
    }
  };

  const terminateWorker = (reasonError, { rejectQueued = false } = {}) => {
    clearIdleTimer();
    clearStartupTimer();
    const activeWorker = worker;
    worker = null;
    workerReady = false;
    const current = activeEntry;
    activeEntry = null;
    if (activeWorker) {
      // REG-WORKER-DETACH (tests/pinpoint-ui-runtime.mjs): idle expiry
      // and disposal must remove the same listeners installed at startup.
      try { detachWorker?.(); } catch (error) { recordFallback('pinpoint-runtime:detach', error); }
      detachWorker = null;
      try { activeWorker.terminate(); } catch { recordFallback('pinpoint-runtime:catch_L203'); }
    }
    if (current) {
      current.cleanup();
      current.reject(reasonError);
    }
    if (rejectQueued) {
      rejectQueue(reasonError);
      return;
    }
    drainQueue();
  };

  const ensureWorker = () => {
    if (worker) return worker;
    if (typeof WorkerCtor !== 'function') {
      throw markWorkerFallbackError(new Error('Pinpoint Worker constructor unavailable.'));
    }
    let created;
    try {
      created = new WorkerCtor(workerUrl, autoVerify ? { type: 'module', name: 'hex-pinpoint-auto' } : { type: 'module' });
    } catch (err) {
      throw markWorkerFallbackError(err);
    }
    const handleMessage = (event) => {
      if (worker !== created) return;
      const data = event?.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'pinpoint-ready') {
        if (workerReady) return;
        workerReady = true;
        clearStartupTimer();
        if (disposed) terminateWorker(null);
        else drainQueue();
        return;
      }
      if (!workerReady || !activeEntry || activeEntry.id !== data.id) return;
      const entry = activeEntry;
      activeEntry = null;
      consecutiveFailures = 0;
      entry.cleanup();
      if (data.ok) {
        if (data.result?.model) hydrateModelBlockOfRow(data.result.model);
        entry.resolve(data.result);
      } else {
        entry.reject(Object.assign(new Error(data.error || 'Pinpoint worker analysis failed.'),
          data.code ? { code:data.code, domain:data.domain, operation:data.operation } : {}));
      }
      drainQueue();
    };
    const handleError = (event) => {
      if (worker !== created) return;
      consecutiveFailures += 1;
      const msg = event?.message || event?.error?.message || 'Pinpoint worker runtime error.';
      const rejectQueued = !workerReady || consecutiveFailures >= MAX_CONSECUTIVE_WORKER_FAILURES;
      terminateWorker(markWorkerFallbackError(new Error(msg)), { rejectQueued });
    };
    const handleMessageError = () => {
      if (worker !== created) return;
      consecutiveFailures += 1;
      const rejectQueued = !workerReady || consecutiveFailures >= MAX_CONSECUTIVE_WORKER_FAILURES;
      terminateWorker(markWorkerFallbackError(new Error('Pinpoint worker message deserialization error.')), { rejectQueued });
    };
    if (typeof created.addEventListener === 'function') {
      detachWorker = () => {
        created.removeEventListener?.('message', handleMessage);
        created.removeEventListener?.('error', handleError);
        created.removeEventListener?.('messageerror', handleMessageError);
      };
      created.addEventListener('message', handleMessage);
      created.addEventListener('error', handleError);
      created.addEventListener('messageerror', handleMessageError);
    } else {
      detachWorker = () => { created.onmessage = created.onerror = created.onmessageerror = null; };
      created.onmessage = handleMessage;
      created.onerror = handleError;
      created.onmessageerror = handleMessageError;
    }
    worker = created;
    startupTimer = setTimeout(() => {
      if (worker === created && !workerReady) {
        terminateWorker(markWorkerFallbackError(new Error('Pinpoint worker did not become ready.')), { rejectQueued: true });
      }
    }, WORKER_STARTUP_TIMEOUT_MS);
    if (typeof startupTimer?.unref === 'function') startupTimer.unref();
    return worker;
  };

  drainQueue = () => {
    while (!disposed && !activeEntry && queue.length > 0) {
      const entry = queue[0];
      if (entry.signal?.aborted) {
        queue.shift();
        entry.cleanup();
        entry.reject(abortError(entry.signal));
        continue;
      }
      clearIdleTimer();
      let activeWorker;
      try {
        activeWorker = ensureWorker();
      } catch (err) {
        if (queue[0] === entry) {
          queue.shift();
          entry.cleanup();
          entry.reject(err);
        }
        continue;
      }
      // Thread creation does not mean its static module graph has loaded.
      // Keep the job cancellable in the queue until the worker can execute it.
      if (!workerReady) return;
      // Worker creation can synchronously abort/remove the queue head.
      if (entry.signal?.aborted || queue[0] !== entry) continue;
      queue.shift();
      if (entry.prepareOnly) {
        entry.cleanup();
        entry.resolve();
        continue;
      }
      activeEntry = entry;
      try {
        activeWorker.postMessage({
          id: entry.id,
          addr: entry.addr,
          rows: entry.rows,
          options: entry.options,
        }, workerTransfers.get(entry.rows) ?? []);
        return;
      } catch (err) {
        if (activeEntry === entry) activeEntry = null;
        entry.cleanup();
        entry.reject(markWorkerFallbackError(err));
      }
    }
    if (!activeEntry && queue.length === 0) {
      scheduleIdleCleanup();
    }
  };

  return {
    // REG-PINPOINT-COLD-START (#10138, tests/pinpoint-ui-runtime.mjs).
    // Queue the readiness wait under the same startup watchdog and disposal
    // rules as real work. Never post a dummy analysis to the worker.
    prepare(signal) {
      if (workerReady) return Promise.resolve();
      return this.run({ addr: undefined, rows: undefined, signal }, true);
    },
    run({ addr, rows, options = {}, signal = null }, prepareOnly = false) {
      if (disposed) return Promise.reject(abortError({ reason: 'pinpoint-worker-disposed' }));
      if (signal?.aborted) return Promise.reject(abortError(signal));
      clearIdleTimer();

      const id = nextId++;
      return new Promise((resolve, reject) => {
        const entry = {
          id,
          addr,
          rows,
          options,
          prepareOnly,
          signal,
          resolve,
          reject,
          onAbort: null,
          cleanup() {
            if (signal && entry.onAbort) {
              signal.removeEventListener('abort', entry.onAbort);
              entry.onAbort = null;
            }
          },
        };
        if (signal) {
          entry.onAbort = () => {
            if (activeEntry === entry) {
              terminateWorker(abortError(signal));
              return;
            }
            const idx = queue.indexOf(entry);
            if (idx !== -1) {
              queue.splice(idx, 1);
              entry.cleanup();
              entry.reject(abortError(signal));
              if (!activeEntry && queue.length === 0) scheduleIdleCleanup();
            }
          };
          if (signal.aborted) {
            entry.reject(abortError(signal));
            return;
          }
          signal.addEventListener('abort', entry.onAbort, { once: true });
        }
        queue.push(entry);
        drainQueue();
      });
    },
    dispose(reason = 'pinpoint-worker-disposed') {
      if (disposed) return;
      disposed = true;
      const error = new Error(String(reason));
      error.name = 'AbortError';
      error.code = 'ABORT_ERR';
      error.reason = reason;
      if (worker && !workerReady) {
        // Closing a sheet used to abort in-flight module loads in WebKit.
        // Reject queued work now; terminate once boot completes (or times out).
        rejectQueue(error);
        return;
      }
      terminateWorker(error, { rejectQueued: true });
    },
  };
}

function cloneableAnalyzeOptions(options) {
  const out = { texts: false };
  if (!options || typeof options !== 'object') return out;
  for (const [k, v] of Object.entries(options)) {
    if (
      k === 'signal' ||
      k === 'rows' ||
      k === 'useWorker' ||
      k === 'perFunctionBudgetMs' ||
      k === 'yieldBetweenFunctions'
    ) continue;
    if (typeof v === 'function' || typeof v === 'symbol') continue;
    out[k] = v;
  }
  out.texts = false;
  return out;
}

async function collectWorkerRows(app, owner, startRow, endRow, signal, autoVerify=false) {
  const first = Math.floor(startRow / CHUNK_ROWS);
  const stop = autoVerify ? Math.min(endRow, startRow+5999) : endRow;
  const last = Math.floor(stop / CHUNK_ROWS);
  const windowRows = autoVerify ? { words: new Uint32Array(stop-startRow+1), mn: [], ops: [] } : null;
  const chunks = [];
  const symbolNameEntries = [];
  const symbolLabelEntries = [];
  const seenAddrs = new Set();
  const symbols = app?.symbols || null;

  const recordSymbol = (addr) => {
    if (!symbols || addr == null || seenAddrs.has(addr)) return;
    seenAddrs.add(addr);
    const n = typeof symbols.nameAt === 'function' ? symbols.nameAt(addr) : null;
    if (n) symbolNameEntries.push([addr, n]);
    if (autoVerify) return; // The automatic verifier uses names only.
    const l = typeof symbols.label === 'function' ? symbols.label(addr) : null;
    if (l) symbolLabelEntries.push([addr, l]);
  };

  recordSymbol(owner.vmAddr + BigInt(startRow) * 4n);

  const awaitAbortableChunk = (request) => {
    const bound = bindCancellation(request, [signal]);
    if (!signal) return bound;
    if (signal.aborted) {
      try { bound?.cancel?.(); } catch { recordFallback('pinpoint-runtime:catch_L407'); }
      Promise.resolve(bound).catch(() => {});
      return Promise.reject(abortError(signal));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(abortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(bound).then(
        (value) => {
          if (settled) return;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          cleanup();
          reject(err);
        },
      );
    });
  };

  for (let c = first; c <= last; c++) {
    if (signal?.aborted) throw abortError(signal);
    const entry = await awaitAbortableChunk(app.backend.fetchChunk(owner.id, c, true, { signal }));
    if (signal?.aborted) throw abortError(signal);
    const bytes = entry?.bytes instanceof Uint8Array
      ? entry.bytes
      : (Array.isArray(entry?.bytes) ? entry.bytes : (entry?.bytes ? new Uint8Array(entry.bytes) : null));
    if (windowRows) {
      const base = c * CHUNK_ROWS, from = Math.max(startRow, base);
      const count = Math.min(stop + 1, base + CHUNK_ROWS) - from;
      const words = windowRows.words.subarray(from-startRow, from-startRow+count);
      captureAutoWords(bytes, from-base, count, words);
      for (let j=from-base; j<from-base+count; ++j) {
        windowRows.mn.push(entry?.mn?.[j] || '');
        windowRows.ops.push(entry?.ops?.[j] || '');
      }
      if (symbols) {
        const pc = owner.vmAddr + BigInt(from)*4n;
        for (const target of autoWordTargets(words, pc)) recordSymbol(target);
      }
      continue;
    }
    const mn = entry?.mn ? Array.from(entry.mn) : [];
    const ops = entry?.ops ? Array.from(entry.ops) : [];
    chunks.push([c, { mn, ops, bytes }]);

    if (symbols) {
      const base = c * CHUNK_ROWS;
      const from = Math.max(startRow, base);
      const to = Math.min(endRow, base + CHUNK_ROWS - 1);
      for (let row = from; row <= to; row++) {
        const opStr = ops[row - base];
        if (!opStr || !opStr.includes('0x')) continue;
        const matches = opStr.match(/0x[0-9a-fA-F]+/g);
        if (!matches) continue;
        for (const hex of matches) {
          try { recordSymbol(BigInt(hex)); } catch { recordFallback('pinpoint-runtime:catch_L458'); }
        }
      }
    }
  }

  const rows = {
    region: {
      id: owner.id,
      vmAddr: owner.vmAddr,
      size: owner.size,
      revision: owner.revision ?? owner.gen ?? owner.generation ?? 0,
    },
    startRow,
    endRow,
    ...(windowRows ? { autoWindow:windowRows } : { chunks }),
    symbols: symbols ? { gen: symbols.gen ?? 0, names: symbolNameEntries, labels: symbolLabelEntries } : null,
  };
  if (windowRows) workerTransfers.set(rows, [windowRows.words.buffer]);
  return rows;
}

export function makePinpointAnalyzer(
  app,
  region,
  parentSignal = null,
  analyze = analyzeFunctionCached,
  runtimeOptions = {},
) {
  if (!app?.store?.get?.('canDisassemble')) return null;
  if (!region && typeof app?.executableRegionFor !== 'function') return null;
  const legacyArm64 = isLegacyArm64Candidate(app);
  const disposeController = new AbortController();
  let callCount = 0;

  const hasWorkerCtor = typeof runtimeOptions?.WorkerCtor === 'function' || typeof globalThis.Worker === 'function';
  const workerEnabledByDefault = runtimeOptions?.useWorker !== false
    && hasWorkerCtor
    && (analyze === analyzeFunctionCached || typeof runtimeOptions?.WorkerCtor === 'function');

  const workerClient = workerEnabledByDefault
    ? createPinpointWorkerClient({
        WorkerCtor: runtimeOptions?.WorkerCtor ?? globalThis.Worker,
        workerUrl: runtimeOptions?.workerUrl ?? DEFAULT_PINPOINT_WORKER_URL,
        autoVerify: runtimeOptions?.autoVerify === true,
        idleTimeoutMs: runtimeOptions?.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS,
      })
    : null;

  let onParentAbort = null;
  if (workerClient && parentSignal) {
    if (parentSignal.aborted) {
      workerClient.dispose(parentSignal.reason ?? 'parent-aborted');
    } else {
      onParentAbort = () => {
        onParentAbort = null;
        workerClient.dispose(parentSignal.reason ?? 'parent-aborted');
      };
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  let bootFailed = false;
  const analyzer = async (addr, end, options = {}) => {
    const rawBudget = options?.perFunctionBudgetMs === undefined
      ? DEFAULT_PER_FUNCTION_BUDGET_MS
      : Number(options?.perFunctionBudgetMs);
    const budgetMs = options?.perFunctionBudgetMs === null
      ? null
      : (Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : null);
    if (disposeController.signal.aborted) {
      throw abortError(disposeController.signal);
    }
    const budgetController = budgetMs != null ? new AbortController() : null;
    const linked = combineSignals(disposeController.signal, parentSignal, options?.signal || null, budgetController?.signal || null);
    let budgetTimer = null;
    try {
      if (linked.signal?.aborted) throw abortError(linked.signal);
      if (callCount > 0 && options?.yieldBetweenFunctions !== false) {
        await yieldToEventLoop(linked.signal);
        if (linked.signal?.aborted) throw abortError(linked.signal);
      }
      callCount++;
      if (budgetController && budgetMs != null) {
        budgetTimer = setTimeout(() => {
          if (!budgetController.signal.aborted) budgetController.abort('per-function-budget-exceeded');
        }, budgetMs);
      }

      const autoVerify = runtimeOptions?.autoVerify === true || options?.autoVerify === true;
      if (autoVerify && !supportsPinpointVerifier(app)) return null;
      const shouldUseWorker = !!workerClient && !bootFailed
        && options?.useWorker !== false
        && (options?.rows != null || typeof app?.backend?.fetchChunk === 'function');

      let resolvedWindow = undefined;
      const resolveLegacyArm64Window = () => {
        if (resolvedWindow !== undefined) return resolvedWindow;
        const owner = analysisRegionFor(app, addr, region);
        if (!owner || owner.size == null || owner.vmAddr == null) { resolvedWindow = null; return null; }
        const ownerSize = typeof owner.size === 'bigint' ? owner.size : BigInt(owner.size);
        const ownerVmAddr = typeof owner.vmAddr === 'bigint' ? owner.vmAddr : BigInt(owner.vmAddr);
        const totalRows = Number(ownerSize / 4n);
        const target = BigInt(addr);
        const delta = target - ownerVmAddr;
        if (delta < 0n || delta % 4n !== 0n) { resolvedWindow = null; return null; }
        const startRow = Number(delta / 4n);
        if (startRow >= totalRows) { resolvedWindow = null; return null; }
        /* end が未証明でも隣接関数へは伸びない: 局所的な境界（証明済み end か
           次の関数開始、#464 ガード付き）で窓を締める。 */
        const stop = end != null ? BigInt(end) : app.symbols?.functionWindowBound?.(target) ?? null;
        const ownerEnd = ownerVmAddr + ownerSize;
        const boundedStop = stop != null && stop > ownerEnd ? ownerEnd : stop;
        if (boundedStop != null && boundedStop <= target) { resolvedWindow = null; return null; }
        const endRow = boundedStop != null
          ? Math.min(totalRows - 1, Number((boundedStop - ownerVmAddr) / 4n) - 1)
          : Math.min(totalRows - 1, startRow + 512);
        if (endRow < startRow) { resolvedWindow = null; return null; }
        resolvedWindow = { owner, target, startRow, endRow };
        return resolvedWindow;
      };

      // For proven 4-byte ARM64/AArch64 streams with an active Pinpoint Worker,
      // offload analysis + dataflow to the Worker BEFORE canonicalPinpointModel
      // so main-thread UI never blocks on heavy IR/SSA construction.
      if (legacyArm64 && shouldUseWorker) {
        const win = options?.rows != null ? null : resolveLegacyArm64Window();
        if (options?.rows != null || win != null) {
          try {
            const target = win ? win.target : BigInt(addr);
            const workerRows = options?.rows != null
              ? options.rows
              : await collectWorkerRows(app, win.owner, win.startRow, win.endRow, linked.signal, autoVerify);
            if (linked.signal?.aborted) throw abortError(linked.signal);
            const workerRes = await workerClient.run({
              addr: target,
              rows: workerRows,
              options: cloneableAnalyzeOptions(autoVerify ? { ...options, autoVerify } : options),
              signal: linked.signal,
            });
            return workerRes?.model || null;
          } catch (workerErr) {
            if (isAbortError(workerErr, linked.signal) || !workerErr?.pinpointWorkerFallback) {
              throw workerErr;
            }
            // Fall back gracefully to canonical/in-thread analysis when worker
            // instantiation, CSP/blob loading, or structured-clone transport fails.
          }
        }
      }

      if (autoVerify) {
        // CSP can prevent a module Worker boot. The same WASM verifier runs
        // locally in that case. A failed WASM request is never retried.
        if (!legacyArm64) return null;
        const win = options?.rows == null ? resolveLegacyArm64Window() : null;
        if (options?.rows == null && !win) return null;
        const rows = options?.rows ?? await collectWorkerRows(app, win.owner, win.startRow, win.endRow, linked.signal, autoVerify);
        if (linked.signal?.aborted) throw abortError(linked.signal);
        return verifyAutoRows(BigInt(addr), rows, CHUNK_ROWS).model;
      }

      const canonical = await canonicalPinpointModel(app, addr, linked.signal, options);
      if (canonical !== undefined) return canonical;

      // Compatibility fallback is deliberately finite: the row-based analyzer is
      // valid only for proven 4-byte ARM64/AArch64 instruction streams. Resolve
      // the owning executable region from the candidate address; the caller's UI
      // region is only a presentation hint and must not select another byte range.
      if (!legacyArm64) return null;
      const win = resolveLegacyArm64Window();
      if (!win) return null;

      const res = await analyze(app.backend, win.owner, win.startRow, win.endRow,
        app.symbols, null, { ...(options || {}), texts: false, signal: linked.signal });
      return res?.model || null;
    } catch (err) {
      if (budgetController?.signal.aborted) {
        if (err && typeof err === 'object') {
          // #9993: a throwing reason setter/getter must never replace the
          // original rejection during timeout cleanup (ux-a5-cancel-classtree-pinpoint).
          try {
            if (err.reason === undefined && Object.isExtensible(err)) {
              const desc = Object.getOwnPropertyDescriptor(err, 'reason');
              if (!desc || desc.writable || desc.set) {
                err.reason = budgetController.signal.reason;
              }
            }
          } catch { recordFallback('pinpoint-runtime:abort_reason_annotation'); }
          throw err;
        }
        throw abortError(budgetController.signal);
      }
      throw err;
    } finally {
      if (budgetTimer != null) clearTimeout(budgetTimer);
      linked.dispose();
    }
  };

  if (legacyArm64 && workerClient && typeof app?.backend?.fetchChunk === 'function') {
    analyzer.prepareWorker = async (_addr, _end, options) => {
      if (bootFailed || options?.useWorker === false) return;
      try { await workerClient.prepare(options?.signal); }
      catch (error) {
        if (!error?.pinpointWorkerFallback) throw error;
        // The module failed to load. Use the ordinary local fallback for
        // this overview instead of repeating the cold start per function.
        bootFailed = true;
      }
    };
  }

  analyzer.dispose = () => {
    if (!disposeController.signal.aborted) {
      disposeController.abort('pinpoint-analyzer-disposed');
    }
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener('abort', onParentAbort);
      onParentAbort = null;
    }
    workerClient?.dispose();
  };

  return analyzer;
}

export function makePinpointAccessScanner(app, region, parentSignal = null, autoWasm = false) {
  if (!region) return null;
  return (list, options = {}) => {
    const abortedSignal = parentSignal?.aborted
      ? parentSignal
      : (options?.signal?.aborted ? options.signal : null);
    if (abortedSignal) return Promise.reject(abortError(abortedSignal));
    const offsets = (list || []).map((item) => ({ offset: item.offset, size: item.size || 0 }));
    if (!offsets.length) return Promise.resolve(new Map());
    const request = app.backend.fieldAccessMany(region.id, offsets, autoWasm);
    return bindCancellation(request, [parentSignal, options?.signal || null]);
  };
}
