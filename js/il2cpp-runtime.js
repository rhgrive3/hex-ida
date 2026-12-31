let sequence = 1;

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error(signal?.reason == null ? 'IL2CPP metadata parsing was cancelled.' : String(signal.reason));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

export function parseMetadataFileInWorker(file, options = {}) {
  const signal = options.signal ?? null;
  if (signal != null && (typeof signal !== 'object'
      || typeof signal.addEventListener !== 'function'
      || typeof signal.removeEventListener !== 'function')) {
    return Promise.reject(new TypeError('IL2CPP metadata signal must be AbortSignal-compatible.'));
  }
  const workerFactory = options.workerFactory || (() => new Worker(new URL('./il2cpp-worker.js', import.meta.url), { type:'module' }));
  if (signal?.aborted) return Promise.reject(abortError(signal));
  const id = sequence++;
  let worker;
  try {
    worker = workerFactory();
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      // REG-IL2CPP-DETACH (tests/issue-4500-il2cpp-abort-race.mjs):
      // abort racing a queued result must release every handler before termination.
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      try { worker.terminate(); }
      catch (error) { console.warn('[il2cpp] worker termination failed', error); }
      fn(value);
    };
    const onAbort = () => finish(reject, abortError(signal));
    signal?.addEventListener('abort', onAbort, { once:true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    worker.onmessage = (event) => {
      const message = event.data || {};
      if (message.id !== id) return;
      if (message.ok) finish(resolve, message.result);
      else {
        const error = new Error(message.error?.message || 'IL2CPP metadata worker failed.');
        error.name = message.error?.name || 'Error';
        if (message.error?.code) error.code = message.error.code;
        finish(reject, error);
      }
    };
    const fail = (event) => finish(reject, event?.error || new Error(event?.message || 'IL2CPP metadata worker failed.'));
    worker.onerror = fail;
    worker.onmessageerror = fail;
    try {
      // File/Blob is structured-cloneable. Do not call file.arrayBuffer() here.
      const maxInputBytes = options.maxInputBytes ?? options.budget?.maxInputBytes;
      const payload = { t:'parse', id, file };
      if (typeof maxInputBytes === 'number' && Number.isSafeInteger(maxInputBytes) && maxInputBytes > 0) {
        payload.maxInputBytes = maxInputBytes;
      }
      worker.postMessage(payload);
    } catch (error) {
      finish(reject, error);
    }
  });
}
