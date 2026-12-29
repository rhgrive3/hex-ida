export const MAX_REQUEST_BYTES = 512 * 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_CONTEXT_CHARS = 160000;
export const REQUEST_TIMEOUT_MS = 110000;
export const MAX_UPSTREAM_ATTEMPTS = 3;
export const RETRY_BASE_DELAY_MS = 1000;
export const RETRY_MAX_DELAY_MS = 4000;
export const RETRYABLE_UPSTREAM_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const AI_QUOTA_BINDING = 'AI_QUOTA';

export function isJsonRequest(request) {
  const mediaType = (request.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}
export function byteLength(value) { return new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)).byteLength; }
export function boundedText(value, max) { return typeof value === 'string' ? value.slice(0, max) : ''; }

function bodyReadAbortError() {
  const error = new Error('Body read aborted.');
  error.name = 'AbortError';
  return error;
}

export async function readLimitedText(request, limit = MAX_REQUEST_BYTES, { signal = null } = {}) {
  const announced = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(announced) && announced > limit) throw new HttpError(413, 'request_too_large', 'The analysis request is too large.');
  if (!request.body) throw new HttpError(400, 'missing_body', 'A JSON request body is required.');
  if (signal?.aborted) {
    throw bodyReadAbortError();
  }
  const reader = request.body.getReader(), chunks = []; let size = 0;
  // T03-4b: propagate abort signals into streaming body reads so disconnected
  // or timed-out requests cancel immediately instead of hanging in reader.read().
  const cancelOnAbort = () => reader.cancel().catch((cancelErr) => console.debug('[body-read] cancel on abort', cancelErr?.message || cancelErr));
  let onAbort = null;
  const aborted = signal && typeof signal.addEventListener === 'function'
    ? new Promise((_resolve, reject) => {
      onAbort = () => {
        reject(bodyReadAbortError());
        void cancelOnAbort();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    })
    : null;
  if (aborted) aborted.catch(() => {});
  try {
    while (true) {
      if (signal?.aborted) {
        const err = bodyReadAbortError();
        await cancelOnAbort();
        throw err;
      }
      const { done, value } = await (aborted ? Promise.race([reader.read(), aborted]) : reader.read());
      if (signal?.aborted) throw bodyReadAbortError();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel().catch((cancelErr) => console.debug('[body-read] cancel on limit', cancelErr?.message || cancelErr)); throw new HttpError(413, 'request_too_large', 'The analysis request is too large.'); }
      chunks.push(value);
    }
  } finally {
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
    reader.releaseLock();
  }
  const joined = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal: true }).decode(joined);
}

export function quotaClientKey(request) { return boundedText(request.headers.get('cf-connecting-ip'), 128).trim() || 'unknown'; }
// T03-4a: prefer verified principal identity (auth.sid) over IP so users
// behind NAT are isolated, and never fall back to a global shared 'ip:unknown'
// bucket when neither verified principal nor CF-Connecting-IP is present.
export function quotaPrincipalKey(request, auth = null) {
  if (auth && typeof auth.sid === 'string' && auth.sid.trim()) {
    return 'principal:' + boundedText(auth.sid.trim(), 128);
  }
  const ip = typeof request?.headers?.get === 'function' ? boundedText(request.headers.get('cf-connecting-ip'), 128).trim() : '';
  if (ip) return 'ip:' + ip;
  return null;
}
export function quotaSessionId(value) { return boundedText(value, 128).trim() || 'anonymous'; }
// Quota control-plane RPCs are bounded: a hung Durable Object must neither
// outlive the turn deadline nor block the fail-closed response forever (#5617).
export const QUOTA_RPC_TIMEOUT_MS = 10_000;
function rpcTimeoutMs(env) {
  const value = Number(env?.AI_QUOTA_RPC_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? Math.min(value, QUOTA_RPC_TIMEOUT_MS) : QUOTA_RPC_TIMEOUT_MS;
}
function boundedRpc(promise, label, env, abortSignal = null) {
  Promise.resolve(promise).catch(() => {});
  let timer;
  let onAbort;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`quota-${label}-timeout`)), rpcTimeoutMs(env));
    if (abortSignal && typeof abortSignal.addEventListener === 'function') {
      onAbort = () => reject(new Error(`quota-${label}-aborted`));
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
    if (onAbort && abortSignal && typeof abortSignal.removeEventListener === 'function') {
      abortSignal.removeEventListener('abort', onAbort);
    }
  });
}
export async function acquireDistributedQuota(request, env, sessionId, auth = null) {
  const binding = env?.[AI_QUOTA_BINDING];
  if (!binding || typeof binding.getByName !== 'function') return { response: jsonError(503, 'quota_unavailable', 'AI quota enforcement is unavailable; requests are blocked fail-closed.'), lease: null };
  const principalKey = quotaPrincipalKey(request, auth);
  if (!principalKey) {
    return { response: jsonError(503, 'quota_principal_unavailable', 'A trustworthy quota principal is required; requests without verified identity or client IP are blocked fail-closed.'), lease: null };
  }
  try {
    const stub = binding.getByName(principalKey);
    if (!stub || typeof stub.acquire !== 'function' || typeof stub.release !== 'function') throw new Error('invalid quota stub');
    // A client disconnect while the quota wait is pending also ends the wait
    // here: the turn must never start an upstream fetch after the client is
    // gone (#5617/#5626). If the signal is already aborted, fail immediately
    // without invoking stub.acquire().
    const signal = request?.signal;
    if (signal?.aborted) throw new Error('quota-acquire-disconnected');
    let onAbort = null;
    const disconnect = signal && typeof signal.addEventListener === 'function'
      ? new Promise((_resolve, reject) => {
        onAbort = () => reject(new Error('quota-acquire-disconnected'));
        signal.addEventListener('abort', onAbort, { once: true });
      })
      : null;
    if (disconnect) disconnect.catch(() => {});
    let result;
    try {
      const acquirePromise = stub.acquire({ sessionId: quotaSessionId(sessionId) });
      const settledAcquire = Promise.resolve(acquirePromise);
      let abandoned = false;
      let acquiredToken = null;
      let releaseSent = false;
      const releaseOrphan = (token) => {
        if (releaseSent || !token) return;
        releaseSent = true;
        try {
          const rel = stub.release(token);
          if (rel && typeof rel.catch === 'function') rel.catch(() => {});
        } catch {}
      };
      settledAcquire.then((res) => {
        if (res?.allowed && res?.token) {
          acquiredToken = res.token;
          if (abandoned) releaseOrphan(acquiredToken);
        }
      }).catch(() => {});
      try {
        const acquireRpc = boundedRpc(settledAcquire, 'acquire', env, signal);
        acquireRpc.catch(() => {});
        result = await (disconnect
          ? Promise.race([acquireRpc, disconnect])
          : acquireRpc);
      } catch (err) {
        abandoned = true;
        if (acquiredToken) releaseOrphan(acquiredToken);
        throw err;
      }
    } finally {
      if (onAbort && typeof signal?.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
    if (!result?.allowed) {
      const retrySeconds = Math.max(1, Math.ceil(Number(result?.retryAfterMs || 1000) / 1000));
      const code = result?.reason === 'concurrency' ? 'concurrency_limited' : 'rate_limited';
      const message = result?.reason === 'concurrency' ? 'Too many concurrent AI requests. Please retry shortly.' : 'Too many AI requests. Please retry shortly.';
      return { response: jsonError(429, code, message, { 'retry-after': String(retrySeconds) }), lease: null };
    }
    if (!result.token) throw new Error('quota lease token missing');
    return { response: null, lease: { stub, token: result.token, env } };
  } catch (error) {
    console.error('[ai-quota] acquire failed', { message: error?.message || String(error) });
    return { response: jsonError(503, 'quota_unavailable', 'AI quota enforcement is temporarily unavailable; requests are blocked fail-closed.'), lease: null };
  }
}
// Stream completion, cancellation and the request's finally block can each
// trigger cleanup. Release the lease at most once, even across concurrent calls.
export function startUpstreamRequest(request, quota, timeoutMessage) {
  let quotaReleased = false;
  const upstreamAbort = new AbortController();
  const timeout = setTimeout(() => upstreamAbort.abort(new Error(timeoutMessage)), REQUEST_TIMEOUT_MS);
  const abortOnDisconnect = () => upstreamAbort.abort(new Error('Client disconnected.'));
  request.signal.addEventListener('abort', abortOnDisconnect, { once: true });
  if (request.signal.aborted) abortOnDisconnect();
  async function cleanup() {
    clearTimeout(timeout);
    request.signal.removeEventListener('abort', abortOnDisconnect);
    if (quotaReleased) return;
    quotaReleased = true;
    await releaseDistributedQuota(quota.lease);
  }
  return { upstreamAbort, cleanup };
}

export async function releaseDistributedQuota(lease) { if (!lease?.stub || !lease.token) return; try { await boundedRpc(lease.stub.release(lease.token), 'release', lease.env); } catch (error) { console.error('[ai-quota] release failed', { message: error?.message || String(error) }); } }
function hasQuotaMetadata(details) {
  if (!Array.isArray(details)) return false;
  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue;
    if (typeof detail['@type'] === 'string' && detail['@type'].includes('QuotaFailure')) return true;
    if (typeof detail.reason === 'string' && detail.reason.toUpperCase().includes('QUOTA')) return true;
    if (Array.isArray(detail.violations) && detail.violations.some((violation) => violation && typeof violation === 'object'
      && (typeof violation.quotaMetric === 'string' || (typeof violation.reason === 'string' && violation.reason.toUpperCase().includes('QUOTA'))))) return true;
    const metadata = detail.metadata;
    if (metadata && typeof metadata === 'object' && Object.keys(metadata).some((key) => /quota/i.test(key))) return true;
  }
  return false;
}
function hasQuotaMessage(message) {
  return typeof message === 'string' && (/exceeded your current quota/i.test(message) || /check your (?:plan|billing)/i.test(message));
}
function normalizeUpstreamErrorCode(error) {
  if (typeof error.code === 'string') return error.code;
  if (typeof error.status !== 'string') return null;
  if (error.status.toUpperCase() === 'RESOURCE_EXHAUSTED' && (hasQuotaMetadata(error.details) || hasQuotaMessage(error.message))) return 'quota_exceeded';
  return error.status.toLowerCase();
}
export async function readUpstreamFailure(response, limit = MAX_RESPONSE_BYTES, { signal = null } = {}) {
  let code = null;
  try {
    const body = JSON.parse(await readLimitedText(response, limit, { signal }));
    if (body?.error && typeof body.error === 'object') code = normalizeUpstreamErrorCode(body.error);
  } catch { try { await response.body?.cancel(); } catch {} }
  return { code: typeof code === 'string' ? code.slice(0, 80) : null };
}
export function isRetryableUpstreamFailure(status, code) { return RETRYABLE_UPSTREAM_STATUSES.has(status) && !(status === 429 && code === 'quota_exceeded'); }
export function retryDelayMs(attempt, retryAfter) { const after = parseRetryAfterMs(retryAfter); if (after != null) return Math.min(after, RETRY_MAX_DELAY_MS); const exponential = Math.min(RETRY_BASE_DELAY_MS * (2 ** Math.max(0, attempt - 1)), RETRY_MAX_DELAY_MS); return Math.min(exponential + Math.floor(Math.random() * Math.min(250, Math.max(1, exponential / 4))), RETRY_MAX_DELAY_MS); }
// clock-ok: HTTP Retry-After header parsing
export function parseRetryAfterMs(value) { if (typeof value !== 'string' || !value.trim()) return null; const seconds = Number(value); if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000); const when = Date.parse(value); return Number.isFinite(when) ? Math.max(0, when - Date.now()) : null; }
export async function waitForRetry(attempt, retryAfter, signal) { const delay = retryDelayMs(attempt, retryAfter); if (signal.aborted) return false; if (delay <= 0) return true; return new Promise((resolve) => { let settled = false; const finish = (value) => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(value); }; const onAbort = () => finish(false); const timer = setTimeout(() => finish(true), delay); signal.addEventListener('abort', onAbort, { once: true }); if (signal.aborted) onAbort(); }); }
export function logRetryableFailure(attempt, status, code) { console.warn('[gemini] transient upstream failure', { attempt, maxAttempts: MAX_UPSTREAM_ATTEMPTS, status: status || null, code: code || null }); }
export function upstreamError(status, upstreamCode, retryAfter) { const headers = retryAfter ? { 'retry-after': retryAfter } : undefined; if (status === 429 && upstreamCode === 'quota_exceeded') return jsonError(429, 'upstream_quota_exceeded', 'The analysis service quota is exhausted. Please try again after the quota resets.', headers); if (status === 429) return jsonError(429, 'upstream_rate_limited', 'The analysis service is busy even after retrying. Please try again shortly.', headers); if (status === 408 || status === 504) return jsonError(504, 'upstream_timeout', 'The analysis service did not respond in time.'); if (status === 401 || status === 403) return jsonError(502, 'upstream_configuration_error', 'The analysis service rejected its configuration.'); if (status >= 400 && status < 500) return jsonError(502, 'upstream_request_rejected', 'The analysis service rejected the request.'); return jsonError(502, 'upstream_error', 'The analysis service returned an unexpected error after retrying.'); }
export function jsonResponse(value) { return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } }); }
export function jsonError(status, code, message, extraHeaders) { return new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...(extraHeaders || {}) } }); }
export class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
