/*
 * Shared consumer/wait ownership for app-level analysis producers.
 *
 * Multiple UI consumers can attach to one in-flight producer. Each waiter must
 * detach exactly once (even when the abort fires between the pre-check and the
 * listener subscription — #3195), and the last departing consumer aborts the
 * producer so cancelled work does not keep running underneath the UI.
 */

function safeAbortReason(signal) {
  let reason = null;
  try { reason = signal?.reason; } catch { return null; }
  try {
    if (reason instanceof Error) return reason;
    return reason == null ? null : String(reason);
  } catch {
    return null;
  }
}

export function appProducerAbortError(signal, message = 'Analysis producer aborted') {
  const reason = safeAbortReason(signal);
  if (reason instanceof Error) return reason;
  const error = new Error(reason == null ? message : reason);
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function appProducerAbortReason(signal, message = 'Analysis producer aborted') {
  // Consumer AbortSignal.reason is identity-bearing cancellation authority.
  // Preserve every provided value exactly; only missing/unsafe reads fall back.
  let reason;
  try { reason = signal?.reason; } catch { return appProducerAbortError(null, message); }
  return reason === undefined ? appProducerAbortError(null, message) : reason;
}

export function analysisAbortSignalMethods(signal) {
  if (signal == null) return null;
  const type = typeof signal;
  if (type !== 'object' && type !== 'function') throw new TypeError('analysis-invalid-abort-signal');
  let aborted;
  let addEventListener;
  let removeEventListener;
  try {
    aborted = signal.aborted;
    addEventListener = signal.addEventListener;
    removeEventListener = signal.removeEventListener;
  } catch {
    throw new TypeError('analysis-invalid-abort-signal');
  }
  if (
    typeof aborted !== 'boolean' ||
    typeof addEventListener !== 'function' ||
    typeof removeEventListener !== 'function'
  ) {
    throw new TypeError('analysis-invalid-abort-signal');
  }
  // Consumers must not be able to bypass waiter cleanup by throwing from a
  // later `aborted`/`reason` read. Keep event methods bound to the original
  // signal while exposing only fail-safe state to the shared-wait machinery.
  const signalView = Object.freeze({
    get aborted() {
      try { return signal.aborted === true; } catch { return true; }
    },
    get reason() { return safeAbortReason(signal); },
  });
  return {
    signal:signalView,
    addEventListener:(...args) => addEventListener.call(signal, ...args),
    removeEventListener:(...args) => removeEventListener.call(signal, ...args),
  };
}

function abortProducerWithoutConsumers(entry) {
  if (entry.settled || entry.waiters !== 0) return;
  // A producer may reject synchronously in response to controller.abort(). Keep
  // an explicit rejection observer attached before aborting so a consumer that
  // was already gone cannot leave an unhandled producer rejection behind.
  void Promise.resolve(entry.promise).catch(() => {});
  entry.controller?.abort('analysis-producer-no-consumers');
}

// #9993 B196: cancelling a UI wait on a shared restore must detach only that
// consumer. The dependency has no controller owned by this waiter, unlike
// a producer created by the app (tests/audit-9993-app-state.test.mjs).
export function waitForAppDependency(promise, signal) {
  if (!signal) return promise;
  return waitForAppProducer({ promise: Promise.resolve(promise), controller: null, waiters: 0, settled: false }, signal);
}

export function waitForAppProducer(entry, signal) {
  let subscription;
  try {
    subscription = analysisAbortSignalMethods(signal);
  } catch (error) {
    abortProducerWithoutConsumers(entry);
    return Promise.reject(error);
  }
  if (subscription?.signal.aborted) {
    abortProducerWithoutConsumers(entry);
    return Promise.reject(appProducerAbortReason(signal));
  }
  entry.waiters++;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value, abortIfLast = false) => {
      if (done) return;
      done = true;
      if (subscription) {
        try { subscription.removeEventListener.call(subscription.signal, 'abort', onAbort); } catch { /* accounting is authoritative */ }
      }
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (abortIfLast) abortProducerWithoutConsumers(entry);
      fn(value);
    };
    const onAbort = () => finish(reject, appProducerAbortReason(signal), true);
    if (subscription) {
      try {
        subscription.addEventListener.call(subscription.signal, 'abort', onAbort, { once:true });
      } catch (error) {
        finish(reject, error, true);
        return;
      }
    }
    // Register the producer handlers before the post-subscription abort check.
    // If that check aborts the final consumer, the producer can reject
    // immediately and must already have a rejection observer attached.
    entry.promise.then((value) => finish(resolve, value), (error) => finish(reject, error));
    /* #3195: an abort dispatched between the pre-check above and this
       subscription never re-fires for a later listener. Re-check after
       subscribing and route through onAbort so the consumer detaches
       immediately; the done guard keeps this a no-op when nothing raced. */
    if (subscription && !done) {
      let aborted;
      try { aborted = subscription.signal.aborted; }
      catch (error) { finish(reject, error, true); return; }
      if (aborted) onAbort();
    }
  });
}

/**
 * One native `abort` listener per signal, however many reads wait for it.
 *
 * REG-ABORT-LISTENER-CHURN (tests/bytesource/abort-hub.test.mjs): every page
 * miss of a range reader and every metadata read added and removed a listener
 * of its own. Opening a 44 MB Mach-O added 68,271 of them within 12 seconds in
 * 4c50d85, and still one per page afterwards.
 */

/** @type {WeakMap<AbortSignal, { waiters: Set<() => void>, attached: boolean, idle: boolean, fire: () => void }>} */
const hubs = new WeakMap();

/**
 * Run `callback` once when `signal` aborts. Returns the release function.
 * An already aborted signal calls back at once, like the code it replaces.
 * @param {AbortSignal} signal
 * @param {() => void} callback
 * @returns {() => void}
 */
export function onSignalAbort(signal, callback) {
  if (signal.aborted) {
    callback();
    return () => {};
  }
  let hub = hubs.get(signal);
  if (!hub) {
    const created = {
      waiters: new Set(), attached: false, idle: false,
      fire() {
        created.attached = false;
        // A callback may release a sibling. Visit only the ones still waiting.
        for (const waiter of created.waiters) {
          created.waiters.delete(waiter);
          // Separate listeners do not stop each other either.
          try { waiter(); } catch (error) { queueMicrotask(() => { throw error; }); }
        }
      },
    };
    hub = created;
    hubs.set(signal, hub);
  }
  // Two waiters may share one callback, so give each an identity of its own.
  const waiter = () => callback();
  hub.waiters.add(waiter);
  if (!hub.attached) {
    hub.attached = true;
    signal.addEventListener('abort', hub.fire, { once: true });
  }
  const { waiters } = hub;
  const current = hub;
  return () => {
    if (!waiters.delete(waiter) || waiters.size || !current.attached || current.idle) return;
    // Sequential reads leave the hub empty between two pages. Detach only when
    // no successor arrived by the next turn, so nothing outlives the work.
    current.idle = true;
    setTimeout(() => {
      current.idle = false;
      if (waiters.size || !current.attached) return;
      current.attached = false;
      signal.removeEventListener('abort', current.fire);
    }, 0);
  };
}

// #2622, #8712: app startup needs this wait, while program publication
// and the demand adapter stay lazy. Both paths share this one gate.
// The installed demand adapter and the staged producer share one backend.
// Never wait on a whole-program promise here: a foreground region request
// must be able to use the same worker pool while the index is paused.
const gates = new WeakMap();

export async function interactiveQuery(app, options, operation) {
  const backend = app.backend;
  if (!backend || options?.priority === 'background') return operation();
  let gate = gates.get(backend);
  if (!gate || gate.epoch !== backend.gen) {
    gate?.resolve();
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    gate = { epoch:backend.gen, count:0, promise, resolve };
    gates.set(backend, gate);
  }
  // REG-INTERACTIVE-GRAPH (tests/interactive-graph.test.mjs): simultaneous
  // xrefs and decompile must resume indexing only after the last consumer.
  // Reserve synchronously, including when the operation throws or aborts.
  ++gate.count;
  try {
    if (gate.count === 1) backend.setIndexPriority?.(true);
    return await waitForAppDependency(operation(), options?.signal);
  } finally {
    if (--gate.count === 0) {
      gate.resolve();
      if (gates.get(backend) === gate) {
        gates.delete(backend);
        backend.setIndexPriority?.(false);
      }
    }
  }
}

export async function waitForInteractive(app, signal) {
  for (;;) {
    const gate = gates.get(app.backend);
    if (!gate || gate.epoch !== app.backend.gen) return;
    await waitForAppDependency(gate.promise, signal);
  }
}

// REG-QUESTION-FIRST (tests/question-first.test.mjs): a question asked while the
// overview of a 43 MB game still ran shared the main thread and the workers with
// it and took 24 to 36 s instead of 3. The overview pauses between its steps as
// long as a question runs. Pause only where no result is being awaited by others:
// a question must never wait for something that a paused step would deliver.
export class QuestionGate {
  #open = 0;
  /** @type {Promise<void> | null} */
  #closed = null;
  #release = () => {};

  /** @template T @param {() => Promise<T>} question */
  async run(question) {
    if (!this.#open++) this.#closed = new Promise(resolve => { this.#release = resolve; });
    try {
      return await question();
    } finally {
      if (!--this.#open) {
        this.#closed = null;
        this.#release();
      }
    }
  }

  // REG-QUESTION-CHECKPOINT (tests/analysis-resume-persistence.test.mjs):
  // a question can begin between idle() resolving and a save starting. Run
  // the final check and start in one turn. Give a just-finished question a
  // chance to display its result before capturing the whole symbol table.
  // Like idle(), the caller checks its own signal on cancellation.
  async whenIdle(signal, start) {
    do {
      const waiting = !!this.#closed;
      await this.idle(signal);
      if (waiting && !signal?.aborted) await (await import('../core/steps.js')).nextTurn();
    } while (this.#closed && !signal?.aborted);
    return start();
  }

  /** Resolves once no question runs, or on abort: the caller checks its own signal. */
  async idle(signal = null) {
    while (this.#closed && !signal?.aborted) {
      await waitForAppDependency(this.#closed, signal).catch(() => {});
    }
  }
}

// REG-INDEX-PAINT (tests/question-first.test.mjs): share the existing
// overview gate with the visible index without loading the analysis service
// from the UI. Other open applications must remain independent.
const questionGates = new WeakMap();
export function questionGateFor(app) {
  let gate = questionGates.get(app);
  if (!gate) {
    gate = new QuestionGate();
    questionGates.set(app, gate);
  }
  return gate;
}

// REG-INDEX-PAINT-DELIVERY (tests/question-first.test.mjs): on bainary-test
// accepting an engineBlock and preparing its successor occupied 55 ms of a
// setPosterImage paint. An investigation can itself consume this scan. Wait
// for the published frame only, never for the whole question to finish.
const paints = new WeakMap();

export function beginIndexPaint(app, operation) {
  const paint = questionGateFor(app).run(operation);
  paints.set(app, paint);
  const clear = () => { if (paints.get(app) === paint) paints.delete(app); };
  void paint.then(clear, clear);
}

export function deliverScanBlock(app, job, signal, canWait = () => true) {
  if (!job) return job;
  const backend = app.backend;
  const epoch = backend?.gen;
  const delivery = Promise.resolve(job).then(async result => {
    const paint = paints.get(app);
    // Bind only to the frame already requested at delivery. Typing again
    // must not extend this wait indefinitely. Never hold a worker slot.
    if (paint && canWait()) {
      await waitForAppDependency(paint, signal);
      if (signal?.aborted || backend !== app.backend || epoch !== backend?.gen) {
        throw appProducerAbortError(null, 'Scan superseded during index paint');
      }
    }
    return result;
  });
  return Object.assign(delivery, { cancel:() => job.cancel?.() });
}
