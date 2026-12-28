/*
 * Shared bounded worker pool for lightweight Capstone-free scan workers.
 *
 * Placed directly in js/ so new URL('./scan-worker.js', import.meta.url)
 * resolves cleanly to js/scan-worker.js in both browser and userscript builds.
 */
import { computeMaxScanWorkers } from './scan-planner.js';

const DEFAULT_IDLE_TIMEOUT_MS = 15_000;
const DEFAULT_CANCEL_GRACE_MS = 250;

function makeAbortError(message = 'Analysis request cancelled.') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function makeStaleError() {
  const error = new Error('The analysis request belongs to a file or slice that is no longer active.');
  error.name = 'StaleRequestError';
  error.stale = true;
  return error;
}

function makeDisposedError() {
  const error = new Error('Scan worker pool has been disposed.');
  error.code = 'BACKEND_DISPOSED';
  return error;
}

// REG-POOL-THROWN (interactive-graph.test.mjs): thrown values may
// lack a prototype or have throwing getters. A second throw here would
// strand every queued job before the rejection or survivor drain.
function workerFailureDetails(event) {
  let cause;
  try {
    cause = event?.error;
    const message = String(cause?.message ?? event?.message ?? cause ?? 'Scan worker failed.');
    const name = cause?.name;
    return { cause, message, name:typeof name === 'string' && name ? name : 'Error' };
  } catch {
    return { cause, message:'Scan worker failed.', name:'Error' };
  }
}

function makeWorkerFailedError(event) {
  // REG-POOL-DOM (interactive-graph.test.mjs): UnknownError has a
  // read-only code. Set worker metadata only on an owned Error.
  const { cause, message, name } = workerFailureDetails(event);
  return Object.assign(new Error(message, { cause }), { name, code:'WORKER_FAILED', workerName:'scan' });
}

function requestKey(epoch, requestId) {
  return `${epoch ?? 0}:${requestId ?? ''}`;
}

export class ScanWorkerPool {
  constructor(options = {}) {
    this.maxWorkers = Math.max(1, Math.floor(Number(options.maxWorkers) || computeMaxScanWorkers({ document: { hidden: false } })));
    this.idleTimeoutMs = typeof options.idleTimeoutMs === 'number' && Number.isFinite(options.idleTimeoutMs)
      ? Math.max(0, options.idleTimeoutMs)
      : DEFAULT_IDLE_TIMEOUT_MS;
    this.cancelGraceMs = typeof options.cancelGraceMs === 'number' && Number.isFinite(options.cancelGraceMs)
      ? Math.max(0, options.cancelGraceMs)
      : DEFAULT_CANCEL_GRACE_MS;
    this._workerFactory = typeof options.workerFactory === 'function'
      ? options.workerFactory
      : () => new Worker(new URL('./scan-worker.js', import.meta.url));
    this.disposed = false;
    this._seq = 1;
    this._workers = new Set();
    this._queue = [];
    this._cancelledRequests = new Set();
    this._minEpoch = 0;
  }

  get activeWorkerCount() {
    return this._workers.size;
  }

  get busyWorkerCount() {
    let n = 0;
    for (const entry of this._workers) if (entry.busy) n++;
    return n;
  }

  get queuedCount() {
    return this._queue.length;
  }

  runTask({
    t,
    payload = {},
    transfer = [],
    epoch = 0,
    requestId = null,
    onProgress = null,
    priority = 0,
  }) {
    if (this.disposed) {
      const p = /** @type {any} */ (Promise.reject(makeDisposedError()));
      p.cancel = () => {};
      return p;
    }
    if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
      const p = /** @type {any} */ (Promise.reject(new TypeError('scan-pool: epoch must be a non-negative safe integer')));
      p.cancel = () => {};
      return p;
    }
    if (epoch < this._minEpoch) {
      const p = /** @type {any} */ (Promise.reject(makeStaleError()));
      p.cancel = () => {};
      return p;
    }
    if (requestId != null && this._cancelledRequests.has(requestKey(epoch, requestId))) {
      const p = /** @type {any} */ (Promise.reject(makeAbortError()));
      p.cancel = () => {};
      return p;
    }

    const job = {
      id: this._seq++,
      t,
      payload,
      transfer,
      epoch,
      requestId,
      onProgress,
      priority: Number(priority) || 0,
      settled: false,
      cancelled: false,
      workerEntry: null,
      resolve: null,
      reject: null,
    };

    const promise = new Promise((resolve, reject) => {
      job.resolve = resolve;
      job.reject = reject;
    });

    promise.cancel = () => {
      this._cancelJob(job, makeAbortError());
    };

    this._enqueue(job);
    this._pump();
    return promise;
  }

  cancelRequest(epoch, requestId) {
    if (requestId == null) return;
    const key = requestKey(epoch, requestId);
    if (this._cancelledRequests.size >= 4096) {
      const oldest = this._cancelledRequests.values().next().value;
      if (oldest !== undefined) this._cancelledRequests.delete(oldest);
    }
    this._cancelledRequests.add(key);

    for (let i = this._queue.length - 1; i >= 0; i--) {
      const job = this._queue[i];
      if (job.epoch === epoch && job.requestId === requestId) {
        this._queue.splice(i, 1);
        this._settleJobReject(job, makeAbortError());
      }
    }

    for (const entry of [...this._workers]) {
      if (entry.terminated) continue;
      if (entry.currentJob && entry.currentJob.epoch === epoch && entry.currentJob.requestId === requestId) {
        const job = entry.currentJob;
        job.cancelled = true;
        this._settleJobReject(job, makeAbortError());
        this._postCancellation(entry, job, { t: 'cancel', epoch, requestId });
      }
    }
  }

  cancelEpoch(epoch) {
    const targetEpoch = epoch == null ? this._minEpoch : Number(epoch);
    if (!Number.isSafeInteger(targetEpoch)) throw new TypeError('scan-pool: epoch must be a safe integer');
    if (targetEpoch + 1 > this._minEpoch) {
      this._minEpoch = targetEpoch + 1;
      for (const key of [...this._cancelledRequests]) {
        const sep = key.indexOf(':');
        const keyEpoch = sep > 0 ? Number(key.slice(0, sep)) : NaN;
        if (!Number.isFinite(keyEpoch) || keyEpoch < this._minEpoch) {
          this._cancelledRequests.delete(key);
        }
      }
    }

    for (let i = this._queue.length - 1; i >= 0; i--) {
      const job = this._queue[i];
      if (job.epoch <= targetEpoch) {
        this._queue.splice(i, 1);
        this._settleJobReject(job, makeStaleError());
      }
    }

    for (const entry of [...this._workers]) {
      if (entry.terminated) continue;
      const job = entry.currentJob;
      // A newer task already advanced this worker's epoch. An obsolete
      // cancellation must never terminate or settle it.
      if (job && job.epoch > targetEpoch) continue;
      if (job) {
        job.cancelled = true;
        this._settleJobReject(job, makeStaleError());
      }
      this._postCancellation(entry, job, { t: 'cancel', epoch: targetEpoch });
    }
  }

  onMemoryPressure() {
    for (const entry of [...this._workers]) {
      if (entry.busy) {
        entry.retireWhenIdle = true;
      } else {
        this._terminateWorker(entry);
      }
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;

    const queued = this._queue.splice(0, this._queue.length);
    for (const job of queued) {
      this._settleJobReject(job, makeDisposedError());
    }

    for (const entry of [...this._workers]) {
      const job = entry.currentJob;
      entry.currentJob = null;
      this._terminateWorker(entry);
      if (job) this._settleJobReject(job, makeDisposedError());
    }
    this._cancelledRequests.clear();
  }

  _enqueue(job) {
    if (this._queue.length === 0 || job.priority <= this._queue[this._queue.length - 1].priority) {
      this._queue.push(job);
      return;
    }
    let idx = this._queue.length;
    while (idx > 0 && this._queue[idx - 1].priority < job.priority) idx--;
    this._queue.splice(idx, 0, job);
  }

  _cancelJob(job, error) {
    if (job.settled) return;
    job.cancelled = true;
    const qIdx = this._queue.indexOf(job);
    if (qIdx >= 0) {
      this._queue.splice(qIdx, 1);
      this._settleJobReject(job, error);
      return;
    }
    const entry = job.workerEntry;
    this._settleJobReject(job, error);
    if (entry && !entry.terminated && entry.currentJob === job) {
      this._postCancellation(entry, job, { t: 'cancel', id: job.id, epoch: job.epoch, requestId: job.requestId });
    }
  }

  _postCancellation(entry, job, message) {
    try {
      entry.worker.postMessage(message);
    } catch {
      // An undelivered cancellation cannot be acknowledged. Never retire
      // a replacement job if a synchronous callback has already recycled the slot.
      if (!entry.terminated && entry.currentJob === job) {
        if (job) job.workerEntry = null;
        this._terminateWorker(entry);
        this._pump();
      }
      return;
    }
    if (job) this._scheduleCancelGrace(entry, job);
  }

  _scheduleCancelGrace(entry, job) {
    if (entry.terminated || entry.currentJob !== job || entry.cancelTimer != null) return;
    entry.cancelTimer = setTimeout(() => { // clock-ok: cancel grace period before terminating a worker; results are discarded, not changed
      entry.cancelTimer = null;
      if (entry.terminated || entry.currentJob !== job) return;
      entry.currentJob = null;
      entry.busy = false;
      job.workerEntry = null;
      this._terminateWorker(entry);
      this._pump();
    }, this.cancelGraceMs);
    if (typeof entry.cancelTimer.unref === 'function') entry.cancelTimer.unref();
  }

  _settleJobResolve(job, value) {
    if (job.settled) return;
    job.settled = true;
    job.resolve(value);
  }

  _settleJobReject(job, error) {
    if (job.settled) return;
    job.settled = true;
    job.reject(error);
  }

  _effectiveWorkerCap() {
    if (typeof document !== 'undefined' && document.hidden) return 1;
    return this.maxWorkers;
  }

  _pauseIndexJob(entry, paused) {
    const job = entry.currentJob;
    if (!job?.payload.background || job.settled || job.paused === paused) return;
    job.paused = paused;
    try { entry.worker.postMessage({ t:'indexPriority', id:job.id, paused }); }
    catch (error) { this._onWorkerError(entry, { error }); }
  }

  setIndexPriority(paused) {
    if (!!this.indexPaused === paused) return;
    this.indexPaused = paused;
    for (const entry of [...this._workers]) this._pauseIndexJob(entry, paused);
    this._pump();
  }

  _pump() {
    if (this.disposed) return;
    const cap = this._effectiveWorkerCap();

    while (this._queue.length > 0) {
      if (this.indexPaused && this._queue[0].payload.background) break;
      let entry = this._findIdleWorker();
      if (!entry) {
        if (this._workers.size < cap) entry = this._spawnWorker();
        if (!entry) {
          // REG-POOL-SPAWN (interactive-graph.test.mjs): at capacity or
          // after a failed spawn, an xref can be waiting on a pool of
          // parked workers. Drain one chunk to free a slot for that xref.
          // REG-POOL-MIXED (interactive-graph.test.mjs): a busy foreground
          // worker can itself be waiting on I/O. Drain at most one index
          // chunk even if several foreground tasks queue before it finishes.
          if (this.indexPaused) {
            const indexing = [...this._workers].filter(w => w.currentJob?.payload.background && !w.currentJob.settled);
            if (indexing.length && indexing.every(w => w.currentJob.paused)) this._pauseIndexJob(indexing[0], false);
          }
          break;
        }
      }

      const job = this._queue.shift();
      if (!job || job.settled) continue;
      if (!Number.isSafeInteger(job.epoch)) {
        this._settleJobReject(job, new TypeError('scan-pool: epoch must be a safe integer'));
        continue;
      }
      if (job.epoch < this._minEpoch) {
        this._settleJobReject(job, makeStaleError());
        continue;
      }
      if (job.requestId != null && this._cancelledRequests.has(requestKey(job.epoch, job.requestId))) {
        this._settleJobReject(job, makeAbortError());
        continue;
      }

      this._dispatch(entry, job);
    }
  }

  _findIdleWorker() {
    for (const entry of this._workers) {
      if (!entry.busy && !entry.terminated && !entry.retireWhenIdle) return entry;
    }
    return null;
  }

  _spawnWorker() {
    let worker;
    try {
      worker = this._workerFactory();
    } catch (error) {
      const failErr = makeWorkerFailedError({ error });
      const hasLiveWorker = [...this._workers].some((entry) => !entry.terminated);
      if (!hasLiveWorker) {
        const queued = this._queue.splice(0, this._queue.length);
        for (const job of queued) this._settleJobReject(job, failErr);
      }
      return null;
    }

    const entry = {
      worker,
      busy: false,
      currentJob: null,
      idleTimer: null,
      retireWhenIdle: false,
      terminated: false,
    };

    worker.onmessage = (event) => this._onWorkerMessage(entry, event && event.data);
    const onFailed = (event) => this._onWorkerError(entry, event);
    worker.onerror = onFailed;
    worker.onmessageerror = onFailed;

    this._workers.add(entry);
    return entry;
  }

  _dispatch(entry, job) {
    if (entry.idleTimer != null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.busy = true;
    entry.currentJob = job;
    job.workerEntry = entry;

    try {
      const msg = {
        ...job.payload,
        t: job.t,
        id: job.id,
        epoch: job.epoch,
        requestId: job.requestId,
      };
      if (job.transfer && job.transfer.length > 0) {
        entry.worker.postMessage(msg, job.transfer);
      } else {
        entry.worker.postMessage(msg);
      }
    } catch (error) {
      entry.currentJob = null;
      entry.busy = false;
      job.workerEntry = null;
      this._terminateWorker(entry);
      const failErr = makeWorkerFailedError({ error });
      this._settleJobReject(job, failErr);
      this._pump();
    }
  }

  _onWorkerMessage(entry, msg) {
    if (entry.terminated || !msg || typeof msg !== 'object') return;
    const job = entry.currentJob;

    if (msg.t === 'progress') {
      if (job && !job.settled && !job.cancelled && msg.id === job.id && typeof job.onProgress === 'function') {
        try {
          job.onProgress({
            done: msg.done,
            all: msg.all,
            hits: msg.hits,
            epoch: msg.epoch,
            requestId: msg.requestId,
          });
        } catch (postErr) {
          if (typeof console !== 'undefined' && typeof console.warn === 'function') {
            console.warn('[scan-pool] progress callback failed:', postErr?.message || String(postErr));
          }
        }
      }
      return;
    }

    if (msg.t !== 'res') return;

    if (job && msg.id === job.id) {
      if (entry.cancelTimer != null) {
        clearTimeout(entry.cancelTimer);
        entry.cancelTimer = null;
      }
      entry.currentJob = null;
      entry.busy = false;
      job.workerEntry = null;

      if (!job.settled) {
        if (this.disposed) {
          this._settleJobReject(job, makeDisposedError());
        } else if (job.epoch < this._minEpoch) {
          this._settleJobReject(job, makeStaleError());
        } else if (!msg.ok) {
          const err = new Error(msg.error || 'Scan worker task failed.');
          if (msg.code) err.code = msg.code;
          this._settleJobReject(job, err);
        } else if (msg.result && msg.result.cancelled) {
          this._settleJobReject(job, makeAbortError());
        } else {
          this._settleJobResolve(job, msg.result);
        }
      }

      this._onWorkerIdle(entry);
    }
  }

  _onWorkerError(entry, event) {
    const job = entry.currentJob;
    entry.currentJob = null;
    entry.busy = false;
    if (job) job.workerEntry = null;
    this._terminateWorker(entry);
    if (job && !job.settled) {
      this._settleJobReject(job, makeWorkerFailedError(event));
    }
    this._pump();
  }

  _onWorkerIdle(entry) {
    if (entry.terminated) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (this.disposed || entry.retireWhenIdle || hidden) {
      if (hidden && !this.disposed && !entry.retireWhenIdle && this._queue.length > 0 && this._workers.size <= 1) {
        this._pump();
        if (!entry.busy && !entry.terminated) this._terminateWorker(entry);
        return;
      }
      this._terminateWorker(entry);
      if (!this.disposed && this._queue.length > 0) this._pump();
      return;
    }

    if (this._queue.length > 0) {
      this._pump();
      return;
    }

    if (entry.idleTimer != null) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (!entry.busy) this._terminateWorker(entry);
    }, this.idleTimeoutMs);
    if (typeof entry.idleTimer.unref === 'function') {
      entry.idleTimer.unref();
    }
  }

  _terminateWorker(entry) {
    if (entry.terminated) return;
    entry.terminated = true;
    entry.busy = false;
    entry.currentJob = null;
    if (entry.idleTimer != null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.cancelTimer != null) {
      clearTimeout(entry.cancelTimer);
      entry.cancelTimer = null;
    }
    this._workers.delete(entry);
    try {
      entry.worker.onmessage = null;
      entry.worker.onerror = null;
      entry.worker.onmessageerror = null;
      entry.worker.terminate();
    } catch {}
  }
}
