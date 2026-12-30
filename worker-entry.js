import { DurableObject } from 'cloudflare:workers';
import worker from './worker.js';
import { AI_QUOTA, acquireQuotaState, releaseQuotaState } from './js/ai/quota.js';
import { RUNTIME_BUILD } from './.runtime-build/runtime-secrets.js';
import { PRIVILEGED_BUILD } from './.runtime-build/privileged-assets.js';
import { createAuthHandler } from './js/auth/server/router.js';
import { AuthRepository } from './js/auth/server/repository.js';
import { consumeOAuthStartWindow, pruneOAuthStartWindow } from './js/auth/server/oauth-start-rate-limit.js';
import { AI_CAPABILITY_HEADER, verifyAICapability } from './js/auth/server/ai-capability.js';
import { DEPLOYMENT_COMMIT } from './js/userscript/deployment-identity.generated.js';
import { CHATGPT_ORIGINS, isAllowedRequestOrigin, isAllowedOpenJevOrigin } from './js/userscript/request-origin-policy.js';
import {
  decodeBase64URL, encodeBase64URL, publicRuntimeManifest,
  signRuntimeSession, validateRuntimeBootstrap, verifyRuntimeSession,
} from './js/userscript/runtime-security.js';
import {
  RUNTIME_BOOTSTRAP_ADMISSION,
  abortRuntimeBootstrapIssuance,
  beginRuntimeBootstrapIssuance,
  consumeRuntimeBootstrapSession,
  finishRuntimeBootstrapIssuance,
  pruneRuntimeBootstrapState,
  releaseRuntimeBootstrapSession,
} from './js/userscript/runtime-bootstrap-admission.js';

const AI_CAPABILITY_SIGNING_KEY = runtimeAICapabilitySigningKey();
const handleAuth = createAuthHandler({
  privileged: PRIVILEGED_BUILD,
  requireDistributedOAuthStartLimit: true,
  aiCapability: AI_CAPABILITY_SIGNING_KEY ? { signingKey: AI_CAPABILITY_SIGNING_KEY, buildId: RUNTIME_BUILD.manifest.buildId } : null,
});
const QUOTA_STATE_KEY = 'quota';
const USER_SCRIPT_TEMPLATE = '/userscript/hex.user.template.js';
const BOOTSTRAP_MAX_BYTES = 16 * 1024;
const SESSION_TTL_MS = 2 * 60 * 1000;
const PRIVATE_PREFIXES = ['/.runtime-build/', '/migrations/', '/.wrangler/', '/.git/', '/node_modules/', '/auth-assets/', '/.runtime/', '/userscript-assets/', '/js/', '/css/', '/scripts/', '/tests/', '/.github/', '/userscript/'];
const PRIVATE_FILES = new Set(['/package.json', '/package-lock.json', '/worker-entry.js', '/worker.js', '/wrangler.jsonc']);
const AUTH_ALIAS_PREFIX_RE = /^\/(?:admin|auth|_privileged|_runtime|api)(?:\/|$)/;

export class AIQuota extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.ctx = ctx; }
  async acquire(input = {}) {
    const token = crypto.randomUUID();
    const previous = await this.ctx.storage.get(QUOTA_STATE_KEY);
    const { state, result } = acquireQuotaState(previous, { now: Date.now(), token, sessionId: input.sessionId }, AI_QUOTA);
    await this.ctx.storage.put(QUOTA_STATE_KEY, state); return result;
  }
  async release(token) {
    const previous = await this.ctx.storage.get(QUOTA_STATE_KEY);
    const { state, released } = releaseQuotaState(previous, token, Date.now(), AI_QUOTA);
    await this.ctx.storage.put(QUOTA_STATE_KEY, state); return { released };
  }
}

export class OAuthStartRateLimit extends DurableObject {
  consume() { return consumeOAuthStartWindow(this.ctx.storage); }
  alarm() { return pruneOAuthStartWindow(this.ctx.storage); }
}

export class RuntimeBootstrap extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.ctx = ctx; }
  async beginIssue(input) {
    const now = Date.now();
    const result = await beginRuntimeBootstrapIssuance(this.ctx.storage, input, { now, authenticated: input?.authenticated === true });
    if (!result.ok) return result;
    try {
      await scheduleRuntimeBootstrapCleanup(this.ctx.storage, Math.min(input.expiry, result.leaseExpiry));
      return result;
    } catch {
      // Never publish a lease whose eventual cleanup cannot be scheduled. The
      // rate counter remains charged, but provisional nonce/session/lease rows
      // are rolled back before the caller can start expensive crypto work.
      await abortRuntimeBootstrapIssuance(this.ctx.storage, { leaseId: result.leaseId, sessionId: input.sessionId });
      return { ok: false, reason: 'bootstrap-cleanup-scheduling-failed' };
    }
  }
  async finishIssue(input) {
    return finishRuntimeBootstrapIssuance(this.ctx.storage, { ...input, now: Date.now() });
  }
  async abortIssue(input) {
    return abortRuntimeBootstrapIssuance(this.ctx.storage, input);
  }
  async consume(input) {
    return consumeRuntimeBootstrapSession(this.ctx.storage, { ...input, now: Date.now() });
  }
  async releaseConsume(input) {
    return releaseRuntimeBootstrapSession(this.ctx.storage, { ...input, now: Date.now() });
  }
  async prune(options = {}) {
    return pruneRuntimeBootstrapState(this.ctx.storage, {
      now: options.now ?? Date.now(),
      maxPagesPerPrefix: options.maxPagesPerPrefix ?? RUNTIME_BOOTSTRAP_ADMISSION.requestSweepPages,
    });
  }
  async alarm() {
    const now = Date.now();
    const result = await this.prune({ now, maxPagesPerPrefix: RUNTIME_BOOTSTRAP_ADMISSION.alarmSweepPages });
    if (result.more) await scheduleRuntimeBootstrapCleanup(this.ctx.storage, now + 1000, true);
    else if (result.earliestExpiry != null) await scheduleRuntimeBootstrapCleanup(this.ctx.storage, Math.max(now + 1000, result.earliestExpiry), true);
  }
}

export default {
  async scheduled(_controller, env) {
    const repo = new AuthRepository(env.AUTH_DB, env.HEX_OWNER_DISCORD_ID, Date.now);
    const results = await Promise.allSettled([
      repo.pruneOAuthTransactions(),
      repo.pruneSessions(),
    ]);
    const failures = results.filter((item) => item.status === 'rejected').map((item) => item.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Scheduled auth cleanup failed.');
  },
  async fetch(request, env, executionCtx) {
    const url = new URL(request.url);
    // The protected runtime route deliberately checks method and origin before
    // decoding its opaque build identifier. Keep the generic private-path
    // prefilter off that route so malformed bytes receive its stable 400 only
    // after the route's authorization boundary.
    if (!url.pathname.startsWith('/_runtime/')) {
      const normalized = normalizePathForProtection(url.pathname);
      if (normalized === null) return new Response('Not Found', { status: 404, headers: securityHeaders() });
      const canonicalRaw = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
      if (isPrivateNormalizedPath(normalized) || (normalized !== canonicalRaw && AUTH_ALIAS_PREFIX_RE.test(normalized))) {
        return new Response('Not Found', { status: 404, headers: securityHeaders() });
      }
    }
    const authResponse = await handleAuth(request, env);
    if (authResponse) return authResponse;
    if (url.pathname === '/hex.user.js') return serveUserscript(request, env, url, false);
    if (url.pathname === '/hex.meta.js') return serveUserscript(request, env, url, true);
    if (url.pathname === '/embed/chatgpt') return serveChatGPTEmbed(request, env, url);
    if (url.pathname === '/runtime/bootstrap') return runtimeBootstrap(request, env, url);
    if (url.pathname.startsWith('/_runtime/')) return protectedRuntime(request, env, url);
    if (isPrivatePath(url.pathname)) return new Response('Not Found', { status: 404, headers: securityHeaders() });
    if (url.pathname === '/api/jev/systemone') {
      return handleOpenJevSystemOne(request, { env, requireCapability: true, requireQuota: true });
    }
    if (url.pathname.startsWith('/api/')) {
      const origin = request.headers.get('origin');
      if (request.method === 'OPTIONS') return apiPreflight(origin);
      let verifiedAuth = null;
      if (isProviderSpendPath(url.pathname)) {
        const capability = request.headers.get(AI_CAPABILITY_HEADER);
        const verifyOptions = {
          signingKey: AI_CAPABILITY_SIGNING_KEY,
          buildId: RUNTIME_BUILD.manifest.buildId,
        };
        const authHeader = request.headers.get('authorization');
        // REG-AI-CAPABILITY-ONLY: page code holds only the short-lived signed
        // capability; js/auth/rpc.js must never expose the session secret. A
        // request without Authorization is therefore admitted on the capability
        // alone, and a presented bearer must be the capability's own subject.
        // Regression: tests/audit-t03-security.test.mjs (T03-2b).
        if (authHeader !== null) {
          const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authHeader);
          if (!match) {
            return withApiCors(json({ error: { code: 'unauthorized', message: 'A valid Hex AI capability is required.' } }, 401), origin);
          }
          const raw = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(match[1])));
          let hex = ''; for (let i = 0; i < raw.length; i++) hex += raw[i].toString(16).padStart(2, '0');
          verifyOptions.subject = hex;
          verifyOptions.requireSubject = true;
        } else {
          verifyOptions.requireSubject = false;
        }
        const sessionHeader = request.headers.get('x-hex-session');
        if (sessionHeader !== null && !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionHeader.trim())) {
          return withApiCors(json({ error: { code: 'invalid_session', message: 'Invalid X-Hex-Session header.' } }, 401), origin);
        }
        if (AI_CAPABILITY_SIGNING_KEY && typeof capability === 'string' && capability.length > 0) {
          try {
            const verifiedCap = await verifyAICapability(capability, verifyOptions);
            if (verifiedCap && typeof verifiedCap.sid === 'string' && verifiedCap.sid.trim()) {
              verifiedAuth = {
                sid: verifiedCap.sid.trim(),
                bid: verifiedCap.bid,
                jti: verifiedCap.jti,
                exp: verifiedCap.exp,
              };
            }
          } catch {
            verifiedAuth = null;
          }
        }
        if (!verifiedAuth) return withApiCors(json({ error: { code: 'unauthorized', message: 'A valid Hex AI capability is required.' } }, 401), origin);
      }
      return withApiCors(await worker.fetch(request, env, executionCtx, verifiedAuth), origin);
    }
    return withStandaloneDocumentHeaders(await worker.fetch(request, env, executionCtx), url.pathname);
  },
};

const OPENJEV_MAX_BODY_BYTES = 512 * 1024;
const OPENJEV_DEFAULT_TIMEOUT_MS = 15_000;
const OPENJEV_NULL_BODY_STATUSES = new Set([204, 205, 304]);

async function readBoundedOpenJevText(message, limit = OPENJEV_MAX_BODY_BYTES, { signal = null } = {}) {
  const contentLength = message?.headers?.get?.('content-length');
  if (contentLength && (!/^\d+$/.test(contentLength) || Number(contentLength) > limit)) {
    const error = new Error('openjev-payload-too-large');
    error.openJevPayloadTooLarge = true;
    try { await message.body?.cancel?.(); } catch { /* preserve overflow classification */ }
    throw error;
  }
  const body = message?.body;
  if (!body) return '';
  const reader = body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        const abortError = new Error('openjev-upstream-timeout');
        abortError.name = 'AbortError';
        try { await reader.cancel(); } catch { /* ignore */ }
        throw abortError;
      }
      const { done, value } = await reader.read();
      if (signal?.aborted) {
        const abortError = new Error('openjev-upstream-timeout');
        abortError.name = 'AbortError';
        try { await reader.cancel(); } catch { /* ignore */ }
        throw abortError;
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > limit) {
        const error = new Error('openjev-payload-too-large');
        error.openJevPayloadTooLarge = true;
        try { await reader.cancel(); } catch { /* preserve overflow classification */ }
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal: false }).decode(joined);
}

async function handleOpenJevSystemOne(request, { fetchImpl = (...args) => fetch(...args), timeoutMs = OPENJEV_DEFAULT_TIMEOUT_MS, env = null, requireCapability = false, requireQuota = false } = {}) {
  const origin = request.headers.get('origin');
  const workerOrigin = new URL(request.url).origin;
  if (request.method === 'OPTIONS') return openJevPreflight(origin, workerOrigin);
  if (origin !== null && !isAllowedOpenJevOrigin(origin, workerOrigin)) {
    return withOpenJevCors(json({ error: { code: 'origin_not_allowed', message: 'Origin not allowed.' } }, 403), origin, workerOrigin);
  }
  if (request.method !== 'POST') return withOpenJevCors(methodNotAllowed('POST, OPTIONS'), origin, workerOrigin);
  let verifiedSid = null;
  if (requireCapability) {
    if (!AI_CAPABILITY_SIGNING_KEY) {
      return withOpenJevCors(json({ error: { code: 'auth_unavailable', message: 'Hex AI capability verification is unavailable.' } }, 503), origin, workerOrigin);
    }
    const capability = request.headers.get(AI_CAPABILITY_HEADER);
    let verifiedCap = null;
    if (typeof capability === 'string' && capability.length > 0) {
      try {
        // OpenJev's Authorization header carries the upstream api.openjev.sh key,
        // not the Hex session token, so subject binding cannot be compared here.
        verifiedCap = await verifyAICapability(capability, {
          signingKey: AI_CAPABILITY_SIGNING_KEY,
          buildId: RUNTIME_BUILD.manifest.buildId,
          requireSubject: false,
        });
      } catch {
        verifiedCap = null;
      }
    }
    if (!verifiedCap || typeof verifiedCap.sid !== 'string' || !verifiedCap.sid.trim()) {
      return withOpenJevCors(json({ error: { code: 'unauthorized', message: 'A valid Hex AI capability is required.' } }, 401), origin, workerOrigin);
    }
    verifiedSid = verifiedCap.sid.trim();
  }
  const auth = request.headers.get('authorization') || '';
  const bearerMatch = /^Bearer[ \t]+([^\s\x00-\x1f\x7f]{12,512})$/i.exec(auth);
  if (!bearerMatch) {
    return withOpenJevCors(json({ error: { code: 'unauthorized', message: 'OpenJev Bearer token is required.' } }, 401), origin, workerOrigin);
  }
  let rawBody;
  try {
    rawBody = await readBoundedOpenJevText(request, OPENJEV_MAX_BODY_BYTES);
  } catch (error) {
    if (error?.openJevPayloadTooLarge) {
      return withOpenJevCors(json({ error: { code: 'payload_too_large', message: 'Request body exceeds 512 KB.' } }, 413), origin, workerOrigin);
    }
    return withOpenJevCors(json({ error: { code: 'invalid_request', message: 'Failed to read request body.' } }, 400), origin, workerOrigin);
  }
  let quotaLease = null;
  const quotaBinding = env?.AI_QUOTA;
  if ((requireQuota || env != null) && (!quotaBinding || (typeof quotaBinding.getByName !== 'function' && !(typeof quotaBinding.idFromName === 'function' && typeof quotaBinding.get === 'function')))) {
    return withOpenJevCors(json({ error: { code: 'quota_unavailable', message: 'OpenJev rate limit enforcement is unavailable.' } }, 503), origin, workerOrigin);
  }
  if (quotaBinding) {
    try {
      const ip = (request.headers.get('cf-connecting-ip') || '').trim().slice(0, 128);
      const tokenHash = await shortHash(bearerMatch[1]);
      const quotaKey = verifiedSid
        ? `openjev:principal:${verifiedSid}`
        : ip
          ? `openjev:ip:${ip}`
          : null;
      if (!quotaKey) {
        return withOpenJevCors(json({ error: { code: 'quota_principal_unavailable', message: 'OpenJev rate limit principal is unavailable.' } }, 503), origin, workerOrigin);
      }
      const stub = typeof quotaBinding.getByName === 'function'
        ? quotaBinding.getByName(quotaKey)
        : quotaBinding.get(quotaBinding.idFromName(quotaKey));
      if (!stub || typeof stub.acquire !== 'function' || typeof stub.release !== 'function') {
        return withOpenJevCors(json({ error: { code: 'quota_unavailable', message: 'OpenJev rate limit enforcement is unavailable.' } }, 503), origin, workerOrigin);
      }
      const quota = await stub.acquire({ sessionId: `openjev:${tokenHash}` });
      if (!quota?.allowed) {
        const retryAfterMs = Number(quota?.retryAfterMs);
        const retryAfterSec = Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? Math.ceil(retryAfterMs / 1000)
          : Math.ceil(Number(quota?.retryAfterSec) || 1);
        const retryAfter = String(Math.max(1, retryAfterSec));
        return withOpenJevCors(json({ error: { code: 'rate_limited', message: 'OpenJev relay rate limit exceeded.' } }, 429, null, { 'retry-after': retryAfter }), origin, workerOrigin);
      }
      if (quota.token) {
        quotaLease = { stub, token: quota.token };
      }
    } catch {
      return withOpenJevCors(json({ error: { code: 'quota_unavailable', message: 'OpenJev rate limit enforcement is unavailable.' } }, 503), origin, workerOrigin);
    }
  }
  const controller = new AbortController();
  const effectiveTimeout = Math.max(1, Math.floor(Number(timeoutMs) || OPENJEV_DEFAULT_TIMEOUT_MS));
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const upstream = await fetchImpl('https://api.openjev.sh/v1/systemone', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: auth },
      body: rawBody,
      signal: controller.signal,
    });
    if (OPENJEV_NULL_BODY_STATUSES.has(upstream.status)) {
      try { await upstream.body?.cancel?.(); } catch { /* ignore */ }
      return withOpenJevCors(new Response(null, {
        status: upstream.status,
        headers: { ...securityHeaders(), 'cache-control': 'no-store' },
      }), origin, workerOrigin);
    }
    const text = await readBoundedOpenJevText(upstream, OPENJEV_MAX_BODY_BYTES, { signal: controller.signal });
    return withOpenJevCors(new Response(text, {
      status: upstream.status,
      headers: { ...securityHeaders(), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    }), origin, workerOrigin);
  } catch (error) {
    if (controller.signal.aborted || error?.name === 'AbortError') {
      return withOpenJevCors(json({ error: { code: 'upstream_timeout', message: 'OpenJev upstream request timed out.' } }, 504), origin, workerOrigin);
    }
    if (error?.openJevPayloadTooLarge) {
      return withOpenJevCors(json({ error: { code: 'upstream_payload_too_large', message: 'OpenJev upstream response exceeds 512 KB.' } }, 502), origin, workerOrigin);
    }
    return withOpenJevCors(json({ error: { code: 'upstream_error', message: 'OpenJev upstream request failed.' } }, 502), origin, workerOrigin);
  } finally {
    clearTimeout(timer);
    if (quotaLease) {
      try { await quotaLease.stub.release(quotaLease.token); } catch { /* best effort */ }
    }
  }
}

async function serveUserscript(request, env, url, metadataOnly) {
  if (!['GET', 'HEAD'].includes(request.method)) return methodNotAllowed('GET, HEAD');
  const source = await asset(env, url, USER_SCRIPT_TEMPLATE);
  if (!source.ok) {
    try { await source.body?.cancel?.(); } catch { /* best effort */ }
    return new Response('Hex userscript has not been built.', { status: 503 });
  }
  let body = (await source.text()).replaceAll('__HEX_ORIGIN__', url.origin);
  if (body.includes('__HEX_UPDATE_VERSION__')) {
    // Cloudflare stamps the immutable version at upload. Preserve fractional
    // seconds beyond Date's millisecond precision and ignore request order.
    const timestamp = env.CF_VERSION_METADATA?.timestamp;
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(timestamp);
    const seconds = match ? Date.parse(match[1] + 'Z') / 1000 : NaN;
    if (!Number.isSafeInteger(seconds) || seconds < 1) {
      return new Response('Worker version unavailable.', {
        status: 503, headers: { ...securityHeaders(), 'cache-control': 'no-store' },
      });
    }
    const nanos = Number((match[2] || '').padEnd(9, '0'));
    body = body.replace('__HEX_UPDATE_VERSION__', '2.1.' + seconds + '.' + nanos);
  }
  if (metadataOnly) { const marker = '// ==/UserScript=='; const end = body.indexOf(marker); if (end < 0) return new Response('Invalid userscript metadata.', { status: 500 }); body = body.slice(0, end + marker.length) + '\n'; }
  return new Response(request.method === 'HEAD' ? null : body, { headers: { ...securityHeaders(), 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache, no-store, must-revalidate' } });
}

async function serveChatGPTEmbed(request, env, url) {
  const headers = embedDocumentHeaders();
  if (!['GET', 'HEAD'].includes(request.method)) {
    headers.set('allow', 'GET, HEAD');
    return new Response('Method Not Allowed', { status: 405, headers });
  }
  if (!env.ASSETS?.fetch) return new Response(request.method === 'HEAD' ? null : 'Hex shell is unavailable.', { status: 503, headers });
  const source = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), { method: request.method }));
  return new Response(request.method === 'HEAD' ? null : source.body, { status: source.status, statusText: source.statusText, headers });
}

// #8703: bounded streaming read that enforces the request cap during ingress.
async function readBoundedBootstrapText(request, limit) {
  const body = request.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > limit) {
        // Once the cap has been crossed, the semantic classification is fixed.
        // Cancellation is best-effort transport cleanup and must never replace
        // the deterministic 413 outcome if an underlying source rejects it.
        const error = new Error('bootstrap-request-too-large');
        error.bootstrapRequestTooLarge = true;
        try { await reader.cancel(); } catch { /* preserve the overflow classification */ }
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already released after cancel */ }
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder('utf-8', { fatal: true }).decode(joined);
}

async function runtimeBootstrap(request, env, url) {
  if (request.method === 'OPTIONS') return runtimePreflight(request.headers.get('origin'), url.origin);
  if (request.method !== 'POST') return methodNotAllowed('POST, OPTIONS');
  const origin = request.headers.get('origin');
  if (!isAllowedRequestOrigin(origin, url.origin)) return json({ error: 'origin-not-allowed' }, 403);
  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > BOOTSTRAP_MAX_BYTES) return json({ error: 'request-too-large' }, 413, origin);
  let text;
  try { text = await readBoundedBootstrapText(request, BOOTSTRAP_MAX_BYTES); }
  catch (error) {
    if (error && error.bootstrapRequestTooLarge) return json({ error: 'request-too-large' }, 413, origin);
    return json({ error: 'invalid-bootstrap-request' }, 400, origin);
  }
  let input;
  try { input = JSON.parse(text); } catch { return json({ error: 'invalid-bootstrap-request' }, 400, origin); }
  const validation = validateRuntimeBootstrap(input, { buildId: RUNTIME_BUILD.manifest.buildId });
  if (validation) return json({ error: validation }, validation === 'wrong-build' ? 409 : 400, origin);

  const sessionId = crypto.randomUUID(), expiryMs = Date.now() + SESSION_TTL_MS;
  // REG-N1-3 (tests/deep-audit-track-01.test.mjs): missing RUNTIME_BOOTSTRAP
  // must fail closed with CORS headers on /runtime/bootstrap as well.
  if (!env?.RUNTIME_BOOTSTRAP) return json({ error: 'runtime-unavailable' }, 503, origin);
  const replay = runtimeState(env);
  let authenticatedSid = null;
  const capability = request.headers.get(AI_CAPABILITY_HEADER);
  const authHeader = request.headers.get('authorization');
  if (AI_CAPABILITY_SIGNING_KEY && typeof capability === 'string' && capability.length > 0 && typeof authHeader === 'string') {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authHeader);
    if (match) {
      try {
        const raw = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(match[1])));
        let hex = ''; for (let i = 0; i < raw.length; i++) hex += raw[i].toString(16).padStart(2, '0');
        const verifiedCap = await verifyAICapability(capability, {
          signingKey: AI_CAPABILITY_SIGNING_KEY,
          buildId: RUNTIME_BUILD.manifest.buildId,
          subject: hex,
          requireSubject: true,
        });
        if (verifiedCap && typeof verifiedCap.sid === 'string' && verifiedCap.sid.trim()) {
          authenticatedSid = verifiedCap.sid.trim();
        }
      } catch {
        authenticatedSid = null;
      }
    }
  }
  const bucket = await runtimeBootstrapAuthorityBucket(request, input.sessionIdentity, authenticatedSid);
  const issued = await replay.beginIssue({
    nonce: input.nonce,
    sessionId,
    expiry: expiryMs,
    requestId: input.requestId,
    bucket,
    authenticated: Boolean(authenticatedSid),
  });
  if (!issued.ok) {
    const status = issued.reason === 'replayed-nonce' ? 403 : 429;
    const retry = status === 429 ? { 'retry-after': '1' } : {};
    return json({ error: issued.reason }, status, origin, retry);
  }
  let committed = false;
  try {
    const envelope = await wrapContentKey(input.clientPublicKey, sessionId);
    const payload = { v: 1, sid: sessionId, bid: RUNTIME_BUILD.manifest.buildId, exp: Math.floor(expiryMs / 1000), rid: input.requestId, cid: await shortHash(input.sessionIdentity) };
    const session = await signRuntimeSession(payload, decodeBase64URL(RUNTIME_BUILD.signingKey));
    const finalized = await replay.finishIssue({ leaseId: issued.leaseId, sessionId });
    if (!finalized.ok) throw new Error(finalized.reason || 'bootstrap-issuance-finalize-failed');
    committed = true;
    return json({
      session, sessionId, expiry: new Date(expiryMs).toISOString(), buildId: RUNTIME_BUILD.manifest.buildId,
      sourceCommit: DEPLOYMENT_COMMIT,
      manifest: publicRuntimeManifest(RUNTIME_BUILD.manifest), runtimeLocator: `/_runtime/${RUNTIME_BUILD.manifest.buildId}`,
      serverPublicKey: envelope.serverPublicKey, keyEnvelope: envelope.keyEnvelope,
    }, 200, origin, { 'cache-control': 'no-store, private' });
  } catch {
    if (!committed) await replay.abortIssue({ leaseId: issued.leaseId, sessionId });
    return json({ error: 'key-envelope-failed' }, 400, origin);
  }
}

function isTrustedSameOriginGet(request, workerOrigin) {
  const secFetchSite = request.headers.get('sec-fetch-site');
  if (typeof secFetchSite === 'string' && secFetchSite.length > 0) {
    return secFetchSite === 'same-origin';
  }
  const referer = request.headers.get('referer');
  if (typeof referer !== 'string' || referer.length === 0) return false;
  try {
    return new URL(referer).origin === workerOrigin;
  } catch {
    return false;
  }
}

async function protectedRuntime(request, env, url) {
  let origin = request.headers.get('origin');
  if (request.method === 'OPTIONS') return runtimeAssetPreflight(origin, url.origin);
  if (request.method !== 'GET') return methodNotAllowed('GET, OPTIONS');
  if (!origin && isTrustedSameOriginGet(request, url.origin)) origin = url.origin;
  if (!isAllowedRequestOrigin(origin, url.origin)) return json({ error: 'origin-not-allowed' }, 403);
  let buildId;
  try {
    buildId = decodeURIComponent(url.pathname.slice('/_runtime/'.length));
  } catch {
    return json({ error: 'invalid-runtime-path' }, 400, origin);
  }
  if (buildId !== RUNTIME_BUILD.manifest.buildId) return json({ error: 'wrong-build' }, 403, origin);
  const raw = request.headers.get('authorization') || '';
  const token = raw.startsWith('Bearer ') ? raw.slice(7) : '';
  const payload = await verifyRuntimeSession(token, decodeBase64URL(RUNTIME_BUILD.signingKey));
  if (!payload || payload.bid !== buildId) return json({ error: 'invalid-or-expired-session' }, 403, origin);
  // REG-N1-3 (tests/deep-audit-track-01.test.mjs): missing RUNTIME_BOOTSTRAP
  // must fail closed with CORS headers rather than throwing without CORS.
  if (!env?.RUNTIME_BOOTSTRAP) return json({ error: 'runtime-unavailable' }, 503, origin);
  const state = runtimeState(env);
  const consumed = await state.consume({ sessionId: payload.sid, requestId: payload.rid });
  if (!consumed.ok) {
    return json({ error: consumed.reason }, 403, origin);
  }
  const releaseConsumed = async () => {
    if (typeof state.releaseConsume !== 'function') return;
    try {
      await state.releaseConsume({ sessionId: payload.sid, requestId: payload.rid });
    } catch { /* best effort */ }
  };
  let response;
  try {
    response = await asset(env, url, RUNTIME_BUILD.manifest.assetPath);
  } catch {
    await releaseConsumed();
    return json({ error: 'runtime-unavailable' }, 503, origin);
  }
  if (!response.ok) {
    try { await response.body?.cancel?.(); } catch { /* best effort */ }
    await releaseConsumed();
    return json({ error: 'runtime-unavailable' }, 503, origin);
  }
  const headers = new Headers(securityHeaders()); headers.set('content-type', 'application/octet-stream'); headers.set('content-length', String(RUNTIME_BUILD.manifest.byteLength)); headers.set('cache-control', 'private, max-age=120'); headers.set('x-hex-runtime-build', buildId);
  if (origin && CHATGPT_ORIGINS.has(origin)) { headers.set('access-control-allow-origin', origin); headers.set('vary', 'Origin'); }
  return new Response(response.body, { status: 200, headers });
}

async function wrapContentKey(clientJwk, sessionId) {
  const clientKey = await crypto.subtle.importKey('jwk', clientJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const serverKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: clientKey }, serverKeys.privateKey, 256);
  const salt = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const wrappingKey = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(`hex-runtime-wrap:${RUNTIME_BUILD.manifest.buildId}`) }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(`${RUNTIME_BUILD.manifest.buildId}:${sessionId}`), tagLength: 128 }, wrappingKey, decodeBase64URL(RUNTIME_BUILD.contentKey));
  new Uint8Array(shared).fill(0);
  return { serverPublicKey: await crypto.subtle.exportKey('jwk', serverKeys.publicKey), keyEnvelope: { algorithm: 'ECDH-P256+HKDF-SHA256+A256GCM', salt: encodeBase64URL(salt), iv: encodeBase64URL(iv), ciphertext: encodeBase64URL(new Uint8Array(ciphertext)) } };
}

async function runtimeBootstrapAuthorityBucket(request, _sessionIdentity, authenticatedSid = null) {
  // T03-1c: never let an unauthenticated caller vary self-declared
  // sessionIdentity to mint distinct buckets and exhaust maxTrackedBuckets.
  if (typeof authenticatedSid === 'string' && authenticatedSid.trim()) {
    return shortHash(`auth:${authenticatedSid.trim()}`);
  }
  const connectingIp = (request.headers.get('cf-connecting-ip') || '').trim();
  return shortHash(connectingIp ? `ip:${connectingIp}` : 'untrusted:no-ip');
}

async function scheduleRuntimeBootstrapCleanup(storage, when, replace = false) {
  if (typeof storage?.setAlarm !== 'function') return;
  if (!replace && typeof storage.getAlarm === 'function') {
    const current = await storage.getAlarm();
    if (current != null && current <= when) return;
  }
  await storage.setAlarm(when);
}

function runtimeState(env) { if (!env.RUNTIME_BOOTSTRAP) throw new Error('RUNTIME_BOOTSTRAP binding is unavailable'); return env.RUNTIME_BOOTSTRAP.get(env.RUNTIME_BOOTSTRAP.idFromName('runtime-v1')); }
function normalizePathForProtection(path) {
  if (typeof path !== 'string') return null;
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return null; }
  if (decoded.includes('%') || decoded.includes('\\') || decoded.includes('\0')) return null;
  const segments = [];
  for (const segment of decoded.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return '/' + segments.join('/');
}
function isPrivateNormalizedPath(normalized) {
  return PRIVATE_FILES.has(normalized) || PRIVATE_PREFIXES.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix));
}
function isPrivatePath(path) {
  const normalized = normalizePathForProtection(path);
  if (normalized === null) return true;
  return isPrivateNormalizedPath(normalized);
}
async function asset(env, url, path) { if (!env.ASSETS?.fetch) return new Response(null, { status: 503 }); return env.ASSETS.fetch(new Request(new URL(path, url.origin), { method: 'GET' })); }
function methodNotAllowed(allow) { return new Response('Method Not Allowed', { status: 405, headers: { ...securityHeaders(), allow } }); }
function securityHeaders() { return { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'same-site' }; }
function withStandaloneDocumentHeaders(response, pathname) {
  const ct = (response.headers.get('content-type') || '').toLowerCase();
  const isHtmlDoc = ct.includes('text/html') || pathname === '/' || pathname === '/index.html';
  if (!isHtmlDoc) return response;
  const headers = new Headers(response.headers);
  if (!headers.has('content-security-policy')) headers.set('content-security-policy', "frame-ancestors 'none'");
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-cache, no-store, must-revalidate');
  for (const [k, v] of Object.entries(securityHeaders())) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
function embedDocumentHeaders() { return new Headers({ 'content-security-policy': 'frame-ancestors https://chatgpt.com https://chat.openai.com', 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }); }
function utf8(value) { return new TextEncoder().encode(String(value)); }
async function shortHash(value) { const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(value))); return encodeBase64URL(digest.slice(0, 12)); }


function runtimeAICapabilitySigningKey() {
  try {
    if (typeof RUNTIME_BUILD?.signingKey !== 'string') return null;
    const key = decodeBase64URL(RUNTIME_BUILD.signingKey);
    return key.byteLength >= 32 ? key : null;
  } catch { return null; }
}
function isProviderSpendPath(path) {
  const normalized = normalizePathForProtection(path);
  return normalized === '/api/ai/turn' || normalized === '/api/gemini';
}

function runtimePreflight(origin, workerOrigin) {
  if (!isAllowedRequestOrigin(origin, workerOrigin)) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization, X-Hex-AI-Capability', 'access-control-max-age': '600', vary: 'Origin' } });
}
function runtimeAssetPreflight(origin, workerOrigin) {
  if (!isAllowedRequestOrigin(origin, workerOrigin)) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'Authorization', 'access-control-max-age': '600', vary: 'Origin' } });
}
function openJevPreflight(origin, workerOrigin) {
  if (origin === null || !isAllowedOpenJevOrigin(origin, workerOrigin)) {
    return new Response(null, {
      status: 403,
      headers: {
        ...securityHeaders(),
        vary: 'Origin',
        'cache-control': 'no-store',
      },
    });
  }
  return new Response(null, {
    status: 204,
    headers: {
      ...securityHeaders(),
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization, X-Hex-AI-Capability',
      'access-control-max-age': '86400',
      vary: 'Origin',
      'cache-control': 'no-store',
      'cross-origin-resource-policy': 'cross-origin',
    },
  });
}
function withOpenJevCors(response, origin, workerOrigin) {
  const headers = new Headers(response.headers);
  headers.set('vary', appendVary(headers.get('vary'), 'Origin'));
  headers.set('cache-control', 'no-store');
  if (isAllowedOpenJevOrigin(origin, workerOrigin)) {
    headers.set('access-control-allow-origin', origin);
    headers.set('access-control-allow-methods', 'POST, OPTIONS');
    headers.set('access-control-allow-headers', 'Content-Type, Authorization, X-Hex-AI-Capability');
    headers.set('cross-origin-resource-policy', 'cross-origin');
    headers.delete('access-control-allow-credentials');
  }
  const body = OPENJEV_NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
function apiPreflight(origin) { if (!CHATGPT_ORIGINS.has(origin)) return new Response(null, { status: 403 }); return new Response(null, { status: 204, headers: { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Authorization, X-Hex-Session, X-Hex-AI-Capability', 'access-control-max-age': '86400', vary: 'Origin' } }); }
function withApiCors(response, origin) { if (!CHATGPT_ORIGINS.has(origin)) return response; const headers = new Headers(response.headers); headers.set('access-control-allow-origin', origin); headers.set('access-control-allow-methods', 'GET, POST, OPTIONS'); headers.set('access-control-allow-headers', 'Content-Type, Authorization, X-Hex-Session, X-Hex-AI-Capability'); headers.set('vary', appendVary(headers.get('vary'), 'Origin')); return new Response(response.body, { status: response.status, statusText: response.statusText, headers }); }
function appendVary(current, value) { const parts = String(current || '').split(',').map((item) => item.trim()).filter(Boolean); if (!parts.some((item) => item.toLowerCase() === value.toLowerCase())) parts.push(value); return parts.join(', '); }
function json(body, status = 200, origin = null, extra = {}) { const headers = new Headers({ ...securityHeaders(), 'content-type': 'application/json; charset=utf-8', ...extra }); if (origin && CHATGPT_ORIGINS.has(origin)) { headers.set('access-control-allow-origin', origin); headers.set('vary', 'Origin'); } return new Response(JSON.stringify(body), { status, headers }); }

export const __runtimeTest = {
  isPrivatePath,
  readBoundedBootstrapText,
  runtimeBootstrap,
  runtimeBootstrapAuthorityBucket,
  handleOpenJevSystemOne,
};
