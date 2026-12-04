import { AIError } from './schema.js';

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export async function requestJSON(url, body, {
  signal,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch,
  headers = null,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new AIError('provider_error', 'Fetch is unavailable.');
  const external = normalizeExternalSignal(signal);
  if (external?.initiallyAborted) throw externalAbortError(readExternalAbortReason(external.source));
  const responseLimit = normalizeLimit(maxResponseBytes);
  const timeoutDelay = normalizeTimeout(timeoutMs);
  const controller = new AbortController();
  let timeout = null;
  let listenerAttached = false;
  let externalAborted = false;
  let externalAbortReason = 'cancelled';
  const abort = () => {
    externalAborted = true;
    externalAbortReason = readExternalAbortReason(external?.source);
    controller.abort(externalAbortReason);
  };
  try {
    if (external) {
      try {
        external.addEventListener('abort', abort, { once: true });
        listenerAttached = true;
      } catch {
        // EventTarget-like shims can throw after partially registering. Roll
        // back best-effort before any timeout or transport I/O is allocated.
        try { external.removeEventListener('abort', abort); } catch { /* best effort */ }
        throw new AIError('provider_error', 'AI transport signal must be AbortSignal-compatible.');
      }
      // Close the race between the initial snapshot and listener setup. A
      // hostile/unreadable live abort state is a malformed signal, not a
      // reason to proceed with transport I/O after validation.
      const afterRegistrationAborted = readExternalAborted(external.source);
      if (afterRegistrationAborted === null) {
        throw new AIError('provider_error', 'AI transport signal must be AbortSignal-compatible.');
      }
      if (afterRegistrationAborted) abort();
    }
    timeout = setTimeout(() => controller.abort('timeout'), timeoutDelay);
    if (controller.signal.aborted) {
      throw externalAborted ? externalAbortError(externalAbortReason) : new AIError('cancelled', 'AI investigation was cancelled.');
    }
    const requestHeaders = new Headers({ 'content-type': 'application/json', accept: 'application/json' });
    if (headers) new Headers(headers).forEach((value, key) => requestHeaders.set(key, value));
    requestHeaders.set('content-type', 'application/json');
    requestHeaders.set('accept', 'application/json');
    const response = await fetchImpl(url, {
      method: 'POST', headers: requestHeaders,
      body: JSON.stringify(body), signal: controller.signal,
    });
    if (externalAborted) throw externalAbortError(externalAbortReason);
    const contentLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(contentLength) && contentLength > responseLimit) {
      controller.abort('response-too-large');
      throw new AIError('context_too_large', `The AI service response exceeded ${responseLimit} bytes.`, { bytes: contentLength, maxBytes: responseLimit });
    }
    const text = await readBoundedText(response, responseLimit, controller);
    if (externalAborted) throw externalAbortError(externalAbortReason);
    let payload = null;
    let jsonValid = true;
    try { payload = JSON.parse(text); }
    catch { jsonValid = false; }
    if (!response.ok) {
      const remoteCode = jsonValid ? payload?.error?.code : undefined;
      const errorKind = classifyRemoteErrorKind(response.status, remoteCode, !jsonValid);
      const type = normalizeRemoteError(remoteCode, response.status, controller.signal, externalAborted, externalAbortReason);
      const message = (jsonValid && payload?.error?.message) || `AI service failed (${response.status}).`;
      throw new AIError(type, message, { status: response.status, code: remoteCode || (errorKind === 'invalid_json' ? 'invalid_json' : undefined), errorKind });
    }
    if (!jsonValid) {
      throw new AIError('provider_error', 'The AI service returned invalid JSON.', { status: response.status, code: 'invalid_json', errorKind: 'invalid_json' });
    }
    return payload;
  } catch (error) {
    if (error instanceof AIError) {
      // An inner controller can report a generic cancellation after the
      // caller's timeout reason has crossed the transport boundary. Restore
      // the caller's semantic deadline before rethrowing (#4451).
      if (error.type === 'cancelled' && externalAborted) throw externalAbortError(externalAbortReason);
      throw error;
    }
    if (externalAborted) throw externalAbortError(externalAbortReason);
    if (controller.signal.aborted) {
      if (controller.signal.reason === 'response-too-large') throw new AIError('context_too_large', `The AI service response exceeded ${responseLimit} bytes.`);
      throw new AIError('model_timeout', 'The AI model request timed out.');
    }
    throw new AIError('provider_error', error?.message || String(error), { code: 'network_error', errorKind: 'network_error' });
  } finally {
    if (timeout != null) clearTimeout(timeout);
    if (listenerAttached) {
      try { external.removeEventListener('abort', abort); } catch { /* cleanup must not replace the request outcome */ }
    }
  }
}

function normalizeExternalSignal(value) {
  if (value == null) return null;
  try {
    if (typeof value !== 'object' && typeof value !== 'function') {
      throw new AIError('provider_error', 'AI transport signal must be AbortSignal-compatible.');
    }
    const initiallyAborted = value.aborted;
    const addEventListener = value.addEventListener;
    const removeEventListener = value.removeEventListener;
    if (typeof initiallyAborted !== 'boolean'
        || typeof addEventListener !== 'function'
        || typeof removeEventListener !== 'function') {
      throw new AIError('provider_error', 'AI transport signal must be AbortSignal-compatible.');
    }
    return {
      source: value,
      initiallyAborted,
      addEventListener: (...args) => Reflect.apply(addEventListener, value, args),
      removeEventListener: (...args) => Reflect.apply(removeEventListener, value, args),
    };
  } catch (error) {
    if (error instanceof AIError) throw error;
    throw new AIError('provider_error', 'AI transport signal must be AbortSignal-compatible.');
  }
}

function readExternalAborted(signal) {
  try {
    const aborted = signal?.aborted;
    return typeof aborted === 'boolean' ? aborted : null;
  } catch {
    return null;
  }
}

function readExternalAbortReason(signal) {
  try {
    return signal?.reason ?? 'cancelled';
  } catch {
    return 'cancelled';
  }
}

export async function readBoundedText(response, maxBytes, controller) {
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parts = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value || 0);
        bytes += chunk.byteLength;
        if (bytes > maxBytes) {
          controller.abort('response-too-large');
          try { await reader.cancel('response-too-large'); } catch { /* best effort */ }
          throw new AIError('context_too_large', `The AI service response exceeded ${maxBytes} bytes.`, { bytes, maxBytes });
        }
        parts.push(decoder.decode(chunk, { stream: true }));
      }
      parts.push(decoder.decode());
      return parts.join('');
    } finally {
      try { reader.releaseLock(); } catch { /* already released/cancelled */ }
    }
  }

  // Non-streaming Response implementations are mainly test/polyfill paths.
  // We still enforce the cap immediately after materialization; real browsers
  // expose response.body and therefore take the bounded streaming path above.
  const text = typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json());
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > maxBytes) {
    controller.abort('response-too-large');
    throw new AIError('context_too_large', `The AI service response exceeded ${maxBytes} bytes.`, { bytes, maxBytes });
  }
  return text;
}

function normalizeTimeout(value) {
  if (typeof value === 'boolean') return DEFAULT_TIMEOUT_MS;
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_TIMEOUT_MS;
  if (typeof value !== 'number' && typeof value !== 'string') return DEFAULT_TIMEOUT_MS;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(1, Math.floor(n));
}

function normalizeLimit(value) {
  // Only primitive finite positive numbers may become the response byte
  // authority; structured/boolean values fall back to the default (#5430).
  if (typeof value !== 'number') return DEFAULT_MAX_RESPONSE_BYTES;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_RESPONSE_BYTES;
  return Math.max(1024, Math.min(16 * 1024 * 1024, Math.floor(n)));
}

function normalizeRemoteError(code, status, localSignal, externalAborted, externalAbortReason) {
  if (externalAborted) return externalAbortReason === 'timeout' ? 'budget_exhausted' : 'cancelled';
  if (localSignal?.aborted || code === 'upstream_timeout' || status === 504) return 'model_timeout';
  if (code === 'invalid_model_output') return 'invalid_model_output';
  if (code === 'request_too_large') return 'context_too_large';
  if (code === 'rate_limited' || code === 'upstream_rate_limited' || code === 'upstream_quota_exceeded') return 'provider_error';
  return 'provider_error';
}

function externalAbortError(reason) {
  const timedOut = reason === 'timeout';
  return new AIError(
    timedOut ? 'budget_exhausted' : 'cancelled',
    timedOut ? 'The AI investigation timed out.' : 'AI investigation was cancelled.',
  );
}

function classifyRemoteErrorKind(status, code, invalidJson = false) {
  if (status === 401 || status === 403 || code === 'invalid_session' || code === 'unauthorized' || code === 'authentication_required') return 'auth_error';
  if (status === 501 || code === 'not_implemented') return 'not_implemented';
  if (code === 'service_not_configured' || code === 'not_configured') return 'not_configured';
  if (status === 404) return 'not_configured';
  if (status === 429 || code === 'rate_limited' || code === 'upstream_rate_limited' || code === 'upstream_quota_exceeded' || code === 'concurrency_limited') return 'rate_limited';
  if (status === 504 || code === 'upstream_timeout') return 'timeout';
  if (invalidJson) return 'invalid_json';
  return null;
}
