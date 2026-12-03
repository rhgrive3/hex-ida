import { resolveInferenceAdapter } from './js/ai/provider/worker-adapters.js';
import { handleAICapabilities, handleAITurn } from './js/ai/provider/worker-turn.js';
import { handleGemini } from './js/ai/provider/worker-legacy.js';
import { normalizeAITurnRequest, normalizeAIInteraction, normalizeRequest } from './js/ai/provider/worker-protocol.js';
import {
  acquireDistributedQuota, isRetryableUpstreamFailure, jsonError, parseRetryAfterMs,
  quotaClientKey, quotaSessionId, readLimitedText, releaseDistributedQuota, retryDelayMs,
} from './js/ai/provider/worker-transport.js';

export default {
  async fetch(request, env, executionCtx, auth = null) {
    const url = new URL(request.url);
    if (url.pathname === '/api/ai/capabilities') return handleAICapabilities(request, env);
    if (url.pathname === '/api/ai/turn' || url.pathname === '/api/gemini') {
      const sessionHeader = request.headers.get('x-hex-session');
      if (sessionHeader !== null && !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionHeader.trim())) {
        return jsonError(401, 'invalid_session', 'Invalid X-Hex-Session header.');
      }
      return url.pathname === '/api/ai/turn'
        ? handleAITurn(request, env, auth)
        : handleGemini(request, env, executionCtx, auth);
    }
    if (!env.ASSETS || typeof env.ASSETS.fetch !== 'function') {
      return jsonError(500, 'static_assets_unavailable', 'Static assets binding is unavailable.');
    }
    const assetResponse = await env.ASSETS.fetch(request);
    const ct = (assetResponse.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || url.pathname === '/' || url.pathname === '/index.html') {
      const headers = new Headers(assetResponse.headers);
      if (!headers.has('content-security-policy')) headers.set('content-security-policy', "frame-ancestors 'none'");
      if (!headers.has('cache-control')) headers.set('cache-control', 'no-cache, no-store, must-revalidate');
      if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
      if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'no-referrer');
      return new Response(assetResponse.body, { status: assetResponse.status, statusText: assetResponse.statusText, headers });
    }
    return assetResponse;
  },
};

export const __test = {
  normalizeRequest, normalizeAITurnRequest, normalizeAIInteraction, readLimitedText,
  isRetryableUpstreamFailure, retryDelayMs, parseRetryAfterMs,
  acquireDistributedQuota, releaseDistributedQuota, quotaClientKey, quotaSessionId,
  resolveInferenceAdapter,
};
