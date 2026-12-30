'use strict';

importScripts('./words.js', './worker-budget.js', './address-provenance.js', './scan-core.js');

const MAX_CANCELLED_REQUESTS = 4096;
let currentEpoch = 0;
const cancelledRequests = new Set();
const cancelledWildcardEpochs = new Map();
const activeJobsById = new Map();
const pendingWasmInit = new Set();
function notifyWasmCancellation() {
  for (const notify of pendingWasmInit) notify();
}

function allowWasm() {
  const g = globalThis.HEX_ENGINE ?? globalThis.__HEX_ENGINE_MODE__;
  if (g != null) return String(g).trim().toLowerCase() !== 'js';
  const proc = globalThis.process;
  if (proc && proc.env && proc.env.HEX_ENGINE != null) {
    return String(proc.env.HEX_ENGINE).trim().toLowerCase() !== 'js';
  }
  return true;
}

function requestKey(epoch, requestId) {
  return `${epoch == null ? '*' : epoch}:${requestId ?? ''}`;
}

function addCancelledRequest(epoch, requestId) {
  const key = requestKey(epoch, requestId);
  if (cancelledRequests.has(key)) cancelledRequests.delete(key);
  while (cancelledRequests.size >= MAX_CANCELLED_REQUESTS) {
    const oldest = cancelledRequests.values().next().value;
    if (oldest === undefined) break;
    cancelledRequests.delete(oldest);
    cancelledWildcardEpochs.delete(oldest);
  }
  cancelledRequests.add(key);
  if (epoch == null) {
    cancelledWildcardEpochs.set(key, currentEpoch);
  }
}

function pruneCancelledRequestsBefore(minEpoch) {
  for (const key of [...cancelledRequests]) {
    const sep = key.indexOf(':');
    const prefix = sep >= 0 ? key.slice(0, sep) : '';
    if (prefix === '*') {
      const recordedEpoch = cancelledWildcardEpochs.get(key);
      if (recordedEpoch == null || recordedEpoch < minEpoch) {
        cancelledRequests.delete(key);
        cancelledWildcardEpochs.delete(key);
      }
      continue;
    }
    const keyEpoch = Number(prefix);
    if (!Number.isFinite(keyEpoch) || keyEpoch < minEpoch) {
      cancelledRequests.delete(key);
    }
  }
}

function isCancelled(requestId, epoch, jobEntry) {
  if (epoch != null && (!Number.isSafeInteger(epoch) || epoch < currentEpoch)) return true;
  if (jobEntry && jobEntry.cancelled) return true;
  if (requestId != null) {
    if (cancelledRequests.has(requestKey(epoch, requestId))) return true;
    if (epoch != null && cancelledRequests.has(requestKey(null, requestId))) return true;
  }
  return false;
}

async function handleTask(msg) {
  const { t, id, epoch, requestId } = msg;
  if (epoch != null && !Number.isSafeInteger(epoch)) {
    throw new TypeError('scan-worker: epoch must be a safe integer');
  }
  if (epoch != null && epoch > currentEpoch) {
    currentEpoch = epoch;
    pruneCancelledRequestsBefore(currentEpoch);
    notifyWasmCancellation();
  }
  const jobEntry = id != null ? { id, cancelled: false } : null;
  if (jobEntry != null) {
    let bucket = activeJobsById.get(id);
    if (!bucket) {
      bucket = new Set();
      activeJobsById.set(id, bucket);
    }
    bucket.add(jobEntry);
  }
  try {
  const checkCancelled = () => isCancelled(requestId, epoch, jobEntry);
  if (checkCancelled()) {
    self.postMessage({ t: 'res', id, epoch, requestId, ok: true, result: { cancelled: true } });
    return;
  }

  const onProgress = (done, all, hits) => {
    if (checkCancelled()) return;
    self.postMessage({ t: 'progress', id, epoch, requestId, done, all, hits });
  };

  let bridge = null;
  if (allowWasm() && globalThis.Words && typeof globalThis.Words.initWasmBridge === 'function') {
    let notify;
    const cancelled = new Promise((resolve) => {
      notify = () => { if (checkCancelled()) resolve(undefined); };
    });
    pendingWasmInit.add(notify);
    try {
      bridge = await Promise.race([
        Promise.resolve().then(() => globalThis.Words.initWasmBridge()).catch(() => null),
        cancelled,
      ]);
    } finally {
      pendingWasmInit.delete(notify);
    }
    if (checkCancelled()) {
      self.postMessage({ t: 'res', id, epoch, requestId, ok: true, result: { cancelled: true } });
      return;
    }
  }
  let result;
  if (t === 'scanStage1') {
    result = await globalThis.HexScanCore.scanStage1Chunk({
      bridge, autoWasm:msg.autoWasm, background:msg.background,
      file: msg.file,
      region: msg.region,
      chunkStart: msg.chunkStart,
      chunkEnd: msg.chunkEnd,
      chunkIndex: msg.chunkIndex,
      functionStarts: msg.functionStarts,
      isCancelled: checkCancelled,
      onProgress,
    });
  } else if (t === 'scanProgramChunk') {
    result = await globalThis.HexScanCore.scanProgramChunk({
      bridge, autoWasm:msg.autoWasm, background:msg.background,
      file: msg.file,
      region: msg.region,
      chunkStart: msg.chunkStart,
      chunkEnd: msg.chunkEnd,
      chunkIndex: msg.chunkIndex,
      functionStarts: msg.functionStarts,
      incomingForwardTargets: msg.incomingForwardTargets,
      loopKillAddrs: msg.loopKillAddrs,
      loopKillMasks: msg.loopKillMasks,
      stringRanges: msg.stringRanges,
      callLimit: msg.callLimit,
      refLimit: msg.refLimit,
      globalKindCap: msg.globalKindCap,
      chunkBudgetBytes: msg.chunkBudgetBytes,
      isCancelled: checkCancelled,
      onProgress,
    });
  } else if (t === 'scanShapesChunk') {
    result = await globalThis.HexScanCore.scanValueShapesChunk({
      bridge,
      file: msg.file,
      region: msg.region,
      chunkStart: msg.chunkStart,
      chunkEnd: msg.chunkEnd,
      chunkIndex: msg.chunkIndex,
      shapeLimit: msg.shapeLimit,
      isCancelled: checkCancelled,
      onProgress,
    });
  } else if (t === 'engineBlock') {
    // REG-STATE-SCAN-WORKERS: a failure returns the block to the main thread's engine.
    if (typeof bridge?.wasmEngineBlock !== 'function') throw Object.assign(new Error('AUTO_WASM_REQUIRED: engine_block'), { code:'AUTO_WASM_REQUIRED' });
    result = bridge.wasmEngineBlock(msg.task);
    result.__transfer = [result.head, result.rows, result.counts].filter(Boolean);
  } else {
    throw new Error(`Unknown scan-worker request: ${String(t)}`);
  }

  const transfer = Array.isArray(result && result.__transfer) ? result.__transfer : [];
  if (result && Object.prototype.hasOwnProperty.call(result, '__transfer')) {
    delete result.__transfer;
  }
  self.postMessage({ t: 'res', id, epoch, requestId, ok: true, result }, transfer);
  } finally {
    if (msg.background) globalThis.HexScanCore.setIndexPaused(false);
    if (jobEntry != null) {
      const bucket = activeJobsById.get(id);
      if (bucket) {
        bucket.delete(jobEntry);
        if (bucket.size === 0) activeJobsById.delete(id);
      }
    }
  }
}

self.onmessage = function onScanWorkerMessage(event) {
  const msg = event && event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.t === 'indexPriority') {
    if (activeJobsById.has(msg.id)) globalThis.HexScanCore.setIndexPaused(msg.paused === true);
    return;
  }
  if (msg.t === 'cancel') {
    if (msg.id != null) {
      const bucket = activeJobsById.get(msg.id);
      if (bucket) {
        for (const entry of bucket) entry.cancelled = true;
      }
    } else if (msg.requestId != null) {
      addCancelledRequest(msg.epoch, msg.requestId);
    } else if (msg.epoch != null) {
      if (typeof msg.epoch === 'number' && Number.isSafeInteger(msg.epoch) && msg.epoch < Number.MAX_SAFE_INTEGER) {
        if (msg.epoch + 1 > currentEpoch) {
          currentEpoch = msg.epoch + 1;
          pruneCancelledRequestsBefore(currentEpoch);
        }
      }
    } else {
      // Global cancellation must also retire active jobs without an epoch.
      // Mark job instances, not IDs, so a later job reusing an ID is unaffected.
      for (const bucket of activeJobsById.values()) {
        for (const entry of bucket) entry.cancelled = true;
      }
      if (currentEpoch < Number.MAX_SAFE_INTEGER) currentEpoch++;
      pruneCancelledRequestsBefore(currentEpoch);
    }
    notifyWasmCancellation();
    globalThis.HexScanCore?.wakeIndex?.();
    return;
  }

  handleTask(msg).catch((err) => {
    self.postMessage({
      t: 'res',
      id: msg.id,
      epoch: msg.epoch,
      requestId: msg.requestId,
      ok: false,
      error: (err && err.message) || String(err),
      code: (err && err.code) || null,
    });
  });
};
