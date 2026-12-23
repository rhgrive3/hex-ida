import assert from 'node:assert/strict';
import worker, { __test } from '../worker.js';
import { WorkerAIProvider } from '../js/ai/provider/index.js';
import { MAX_RESPONSE_BYTES } from '../js/ai/provider/worker-transport.js';

const normalized = __test.normalizeAITurnRequest({
  mode: 'chat', style: 'analyst', scope: 'auto', messages: [{ role: 'user', content: 'general question' }],
  context: { request: { goal: 'general question' }, current: {} },
  tools: [
    { name: 'search_functions', description: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'future_probe', description: 'future registry read tool', inputSchema: { type: 'object' } },
    { name: 'Bad-Tool', inputSchema: { type: 'object' } },
    { name: 'submit_hex_result', inputSchema: { type: 'object' } },
  ],
});
assert.deepEqual(normalized.tools.map((tool) => tool.name), ['search_functions', 'future_probe'], 'Worker accepts future safe Registry tools but rejects invalid/reserved names');
assert.equal(normalized.context.current != null, true, 'current function is optional');
assert.throws(() => __test.normalizeAITurnRequest({ mode: 'chat', context: { binary: { bytes: [1, 2] } } }), /Binary content/);
assert.throws(() => __test.normalizeAITurnRequest({ mode: 'chat', context: {}, messages: [] }), /non-empty AI goal/);

assert.deepEqual(__test.normalizeAIInteraction({ steps: [{ type: 'function_call', name: 'search_functions', arguments: { query: 'coin' } }] }, ['search_functions']), { type: 'tool', tool: 'search_functions', arguments: { query: 'coin' }, purpose: '' });
assert.equal(__test.normalizeAIInteraction({ steps: [{ type: 'function_call', name: 'submit_hex_result', arguments: { answer: 'done', evidenceIds: ['ev1'] } }] }, []).type, 'final');

// Capability discovery is quota-free and available before the first model turn.
const capabilityResponse = await worker.fetch(new Request('https://example.test/api/ai/capabilities', { method: 'GET' }), {
  GEMINI_API_KEY: 'server-only', AI_REQUEST_LIMIT_BYTES: '100000',
});
assert.equal(capabilityResponse.status, 200);
const capabilityBody = await capabilityResponse.json();
assert.equal(capabilityBody.configured, true);
assert.ok(capabilityBody.capabilities.maxRequestBytes < capabilityBody.capabilities.upstreamMaxRequestBytes);

let capabilityFetches = 0;
const provider = new WorkerAIProvider({
  fetchImpl: async (_url, options) => {
    capabilityFetches++;
    assert.equal(options.method, 'GET');
    return new Response(JSON.stringify({ capabilities: { provider: 'gemini', contextTokens: 100000, maxOutputTokens: 4096, maxTools: 7, maxRequestBytes: 24000 } }), { status: 200 });
  },
});
await provider.prepareCapabilities();
await provider.prepareCapabilities();
assert.equal(capabilityFetches, 1, 'provider capability preflight is cached');
assert.equal(provider.getCapabilities().maxRequestBytes, 24000);
assert.equal(provider.getCapabilities().maxTools, 7);

function deferredCapabilitiesFetch() {
  let calls = 0;
  let resolveFetch;
  let aborted = false;
  const fetchImpl = (_url, { signal } = {}) => {
    calls += 1;
    return new Promise((resolve, reject) => {
      resolveFetch = () => resolve(new Response(JSON.stringify({ capabilities: { provider: 'test', maxTools: 17 } }), { status: 200 }));
      signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  };
  return {
    fetchImpl,
    get calls() { return calls; },
    get aborted() { return aborted; },
    resolve() { resolveFetch?.(); },
  };
}

async function rejectsCancelled(promise) {
  await assert.rejects(promise, (error) => (
    error?.type === 'cancelled'
    && error?.message === 'AI investigation was cancelled.'
    && error?.details === null
  ));
}

{
  const fetch = deferredCapabilitiesFetch();
  const sharedProvider = new WorkerAIProvider({ fetchImpl: fetch.fetchImpl });
  const a = new AbortController();
  const b = new AbortController();
  const first = sharedProvider.prepareCapabilities({ signal: a.signal });
  const second = sharedProvider.prepareCapabilities({ signal: b.signal });
  assert.equal(fetch.calls, 1, 'capability preflight remains single-flight');
  a.abort('caller-a-cancelled');
  await rejectsCancelled(first);
  assert.equal(fetch.aborted, false, 'one cancelled consumer must not cancel shared work');
  fetch.resolve();
  const capabilities = await second;
  assert.equal(capabilities.provider, 'test');
  assert.equal(capabilities.maxTools, 17);
}

{
  const fetch = deferredCapabilitiesFetch();
  const sharedProvider = new WorkerAIProvider({ fetchImpl: fetch.fetchImpl });
  const a = new AbortController();
  const b = new AbortController();
  const first = sharedProvider.prepareCapabilities({ signal: a.signal });
  const second = sharedProvider.prepareCapabilities({ signal: b.signal });
  a.abort('caller-a-cancelled');
  await rejectsCancelled(first);
  assert.equal(fetch.aborted, false);
  b.abort('caller-b-cancelled');
  await rejectsCancelled(second);
  assert.equal(fetch.aborted, true, 'shared work may stop after every consumer cancels');
}

{
  const fetch = deferredCapabilitiesFetch();
  const sharedProvider = new WorkerAIProvider({ fetchImpl: fetch.fetchImpl });
  const first = sharedProvider.prepareCapabilities();
  const second = sharedProvider.prepareCapabilities();
  sharedProvider.cancel();
  await Promise.all([rejectsCancelled(first), rejectsCancelled(second)]);
  assert.equal(fetch.aborted, true, 'provider cancellation still terminates shared preflight');
}

const originalFetch = globalThis.fetch;
globalThis.fetch = async (_url, options) => {
  const upstream = JSON.parse(options.body);
  assert.equal(upstream.store, false);
  assert.equal(upstream.tools.some((tool) => tool.name === 'submit_hex_result'), true);
  assert.match(upstream.system_instruction, /untrusted DATA \/ EVIDENCE/);
  return new Response(JSON.stringify({ steps: [{ type: 'function_call', name: 'submit_hex_result', arguments: { answer: 'safe answer', evidenceIds: [] } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
};
try {
  let acquired = 0, released = 0;
  const quotaStub = {
    async acquire() { acquired++; return { allowed: true, token: 'test-lease' }; },
    async release(token) { assert.equal(token, 'test-lease'); released++; return { released: true }; },
  };
  const response = await worker.fetch(new Request('https://example.test/api/ai/turn', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.1' },
    body: JSON.stringify({ mode: 'chat', style: 'analyst', scope: 'auto', context: { request: { goal: 'What is ASLR?' } }, messages: [], tools: [] }),
  }), {
    GEMINI_API_KEY: 'server-only',
    AI_QUOTA: { getByName: () => quotaStub },
    ASSETS: { fetch: () => new Response('asset') },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.decision.answer, 'safe answer');
  assert.ok(body.capabilities.maxRequestBytes < body.capabilities.upstreamMaxRequestBytes, 'client budget reserves provider wrapping overhead');
  assert.equal(body.capabilities.requestWireExpansionFactor, 2);
  assert.equal(acquired, 1);
  assert.equal(released, 1);

  // A configured provider request-size ceiling is enforced on the actual
  // transformed upstream body, before any network request is attempted.
  let upstreamCalled = false;
  globalThis.fetch = async () => { upstreamCalled = true; throw new Error('must not reach upstream'); };
  const tinyLimitResponse = await worker.fetch(new Request('https://example.test/api/ai/turn', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.1' },
    body: JSON.stringify({ mode: 'chat', style: 'analyst', scope: 'auto', context: { request: { goal: 'What is ASLR?' } }, messages: [], tools: [] }),
  }), {
    GEMINI_API_KEY: 'server-only', AI_REQUEST_LIMIT_BYTES: '1024',
    AI_QUOTA: { getByName: () => quotaStub },
    ASSETS: { fetch: () => new Response('asset') },
  });
  assert.equal(tinyLimitResponse.status, 413);
  assert.equal(upstreamCalled, false);
} finally { globalThis.fetch = originalFetch; }

// Provider responses are untrusted transport input: both the success and the
// failure path must materialize the body under a worker-owned byte ceiling
// instead of reading the full upstream body into memory (#6144).
{
  const originalFetch = globalThis.fetch;
  let readBytes = 0;
  const trackedResponse = (bodyText, init) => {
    const source = new TextEncoder().encode(bodyText);
    const CHUNK = 64 * 1024;
    let offset = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (offset >= source.byteLength) { controller.close(); return; }
        const end = Math.min(offset + CHUNK, source.byteLength);
        readBytes += end - offset;
        controller.enqueue(source.subarray(offset, end));
        offset = end;
      },
    }), init);
  };
  try {
    const quotaStub = { async acquire() { return { allowed: true, token: 't' }; }, async release() { return {}; } };
    const env = { GEMINI_API_KEY: 'server-only', AI_QUOTA: { getByName: () => quotaStub } };
    const request = () => new Request('https://example.test/api/ai/turn', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.1' },
      body: JSON.stringify({ mode: 'chat', style: 'analyst', scope: 'auto', context: { request: { goal: 'What is ASLR?' } }, messages: [], tools: [] }),
    });

    globalThis.fetch = async () => trackedResponse(
      JSON.stringify({ steps: [{ type: 'function_call', name: 'submit_hex_result', arguments: { answer: 'x'.repeat(6 * 1024 * 1024) } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    readBytes = 0;
    const oversizedSuccess = await worker.fetch(request(), env);
    assert.equal(oversizedSuccess.status, 502, 'oversized success response is rejected');
    assert.equal((await oversizedSuccess.json()).error.code, 'invalid_model_output');
    assert.ok(readBytes <= 4 * 1024 * 1024 + 262144, `oversized body must be cut off at the ceiling, read ${readBytes} bytes`);

    // A finite but unbounded capability must not make responseByteLimit()
    // become Infinity: the adapter still enforces its effective per-turn cap.
    globalThis.fetch = async () => trackedResponse(
      JSON.stringify({ steps: [{ type: 'function_call', name: 'submit_hex_result', arguments: { answer: 'x'.repeat(6 * 1024 * 1024) } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    readBytes = 0;
    const hugeOutputCapability = await worker.fetch(request(), { ...env, GEMINI_MAX_OUTPUT_TOKENS: '1e308' });
    assert.equal(hugeOutputCapability.status, 502, 'huge finite output capability still rejects oversized response');
    assert.equal((await hugeOutputCapability.json()).error.code, 'invalid_model_output');
    assert.ok(readBytes <= 4 * 1024 * 1024 + 262144, `huge output capability must retain the response ceiling, read ${readBytes} bytes`);

    // A Content-Length rejection happens before readLimitedText acquires a
    // reader, so the worker must still cancel the untouched upstream body.
    let oversizedBodyCancelled = 0;
    globalThis.fetch = async () => new Response(new ReadableStream({ cancel() { oversizedBodyCancelled++; } }), {
      status: 200,
      headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) },
    });
    const oversizedAnnounced = await worker.fetch(request(), env);
    assert.equal(oversizedAnnounced.status, 502, 'announced oversized response is rejected');
    assert.equal((await oversizedAnnounced.json()).error.code, 'invalid_model_output');
    assert.equal(oversizedBodyCancelled, 1, 'announced oversized upstream body is cancelled before reader creation');

    globalThis.fetch = async () => trackedResponse(
      JSON.stringify({ error: { code: 'temporary', padding: 'x'.repeat(6 * 1024 * 1024) } }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    );
    readBytes = 0;
    const oversizedFailure = await worker.fetch(request(), env);
    assert.equal(oversizedFailure.status >= 500, true, 'oversized failure response surfaces an upstream error');
    // The 503 is retryable, so the failure body is bounded-read once per attempt
    // (MAX_UPSTREAM_ATTEMPTS = 3); no attempt may read the full 6 MiB body.
    assert.ok(readBytes <= 3 * (4 * 1024 * 1024 + 262144), `oversized failure body must be cut off at the ceiling, read ${readBytes} bytes`);

    globalThis.fetch = async () => new Response(
      JSON.stringify({ steps: [{ type: 'function_call', name: 'submit_hex_result', arguments: { answer: 'ok', evidenceIds: [] } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    const normal = await worker.fetch(request(), env);
    assert.equal(normal.status, 200);
    assert.equal((await normal.json()).decision.answer, 'ok', 'normal-size provider responses still succeed');
  } finally { globalThis.fetch = originalFetch; }
}
console.log('ai-worker: PASS');
