import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createPruningProxy } from '../jev-context/proxy/server.mjs';
import { createDecisionCache } from '../jev-context/core/decision-cache.mjs';
import { createPipeline } from '../jev-context/core/pipeline.mjs';
import { WorkerAIProvider, canSendCapabilityToEndpoint } from '../js/ai/provider/index.js';
import { UserscriptAIProvider } from '../js/ai/provider/chatgpt-web.js';
import { setAuthContext } from '../js/auth/runtime-context.js';
import { createLocalEngine } from '../js/ai/ui/local-engine-base.js';
import { handleAITurn } from '../js/ai/provider/worker-turn.js';
import { handleGemini } from '../js/ai/provider/worker-legacy.js';
import { normalizeRequest } from '../js/ai/provider/worker-protocol.js';
import { streamGemini } from '../js/gemini.js';
import { AIRuntime, storeNamespaceKey } from '../js/ai/runtime.js';
import { createScopedJobContextProvider } from '../js/ai/investigation/scoped-job-context.js';
import { createWorldScope, createAssumptionSet } from '../js/core/identity/world.js';

function rawHttpRequest({ host = '127.0.0.1', port, method = 'GET', reqPath = '/v1/test', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

test('T9-H1: jev-context proxy rejects non-loopback Host, non-loopback/null Origin, cross-site Sec-Fetch-Site, and does not prune missing Content-Type', async () => {
  let upstreamHeaders = null;
  let upstreamBody = null;
  const upstream = http.createServer((req, res) => {
    upstreamHeaders = req.headers;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      upstreamBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  let pipelineRunCalls = 0;
  const fakePipeline = {
    config: { usable: true, mode: 'active', background: false },
    async run() {
      pipelineRunCalls += 1;
      return { plan: { decisions: [], stats: { cacheMisses: 0 } } };
    },
    prewarm: async () => ({ classified: 0 }),
    saveState: () => ({ saved: false }),
  };

  const proxy = createPruningProxy({ pipeline: fakePipeline, upstream: `http://127.0.0.1:${upstreamPort}` });
  const server = await proxy.listen({ host: '127.0.0.1', port: 0 });
  const port = server.address().port;

  try {
    // Non-loopback Host (DNS rebinding) -> 403
    const badHost = await rawHttpRequest({ port, headers: { host: 'evil.example:8787' } });
    assert.equal(badHost.status, 403);

    const trickyHost = await rawHttpRequest({ port, headers: { host: 'localhost.evil.com:8787' } });
    assert.equal(trickyHost.status, 403);

    // Non-loopback Origin -> 403
    const badOrigin = await rawHttpRequest({
      port,
      headers: { host: `127.0.0.1:${port}`, origin: 'https://evil.example' },
    });
    assert.equal(badOrigin.status, 403);

    // Origin: null -> 403
    const nullOrigin = await rawHttpRequest({
      port,
      headers: { host: `127.0.0.1:${port}`, origin: 'null' },
    });
    assert.equal(nullOrigin.status, 403);

    // Sec-Fetch-Site: cross-site -> 403
    const crossSite = await rawHttpRequest({
      port,
      headers: { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(crossSite.status, 403);

    // Loopback Origin -> 200
    const goodOrigin = await rawHttpRequest({
      port,
      headers: { host: `localhost:${port}`, origin: 'http://localhost:5173' },
    });
    assert.equal(goodOrigin.status, 200);

    // Missing Content-Type POST must NOT invoke pruning pipeline
    const payload = JSON.stringify({
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'tool', tool_call_id: 'c1', name: 'bash', content: 'output' },
      ],
    });
    const noCt = await rawHttpRequest({
      port,
      method: 'POST',
      reqPath: '/v1/chat/completions',
      headers: { host: `127.0.0.1:${port}` },
      body: payload,
    });
    assert.equal(noCt.status, 200);
    assert.equal(pipelineRunCalls, 0);
    assert.equal(upstreamBody, payload);
    assert.ok(upstreamHeaders);
  } finally {
    server.close();
    upstream.close();
  }
});

test('T9-H2: WorkerAIProvider and UserscriptAIProvider do not leak x-hex-ai-capability to untrusted or plaintext non-loopback origins', async () => {
  const prevApiBase = globalThis.__HEX_API_BASE__;
  const capability = 'cap-secret-token-t9h2';
  const bearer = 'bearer-secret-token-t9h2';
  const releaseAuth = setAuthContext({
    auth: { aiCapability: async () => ({ capability, bearer, expiresAt: Date.now() + 60_000 }) },
    close() {},
  });

  try {
    assert.equal(canSendCapabilityToEndpoint('/api/ai/turn'), true);
    assert.equal(canSendCapabilityToEndpoint('http://127.0.0.1:9999/api/ai/turn'), false);
    assert.equal(canSendCapabilityToEndpoint('http://localhost:3000/api/ai/turn'), false);
    assert.equal(canSendCapabilityToEndpoint('http://127.0.0.1:8787/api/ai/turn', ['http://127.0.0.1:8787']), true);
    assert.equal(canSendCapabilityToEndpoint('http://localhost:3000/api/ai/turn', ['http://localhost:3000']), true);
    assert.equal(canSendCapabilityToEndpoint('http://127.0.0.1:9999/api/ai/turn', ['http://127.0.0.1:8787']), false);
    assert.equal(canSendCapabilityToEndpoint('http://evil.example/api/ai/turn', ['http://evil.example']), false);
    assert.equal(canSendCapabilityToEndpoint('https://evil.example/api/ai/turn'), false);

    // Untrusted external HTTP endpoint must not receive x-hex-ai-capability
    let seenHeaders = null;
    const untrustedProvider = new WorkerAIProvider({
      endpoint: 'http://evil.example/api/ai/turn',
      fetchImpl: async (_url, opts) => {
        seenHeaders = new Headers(opts.headers);
        return new Response(JSON.stringify({ decision: { type: 'final', answer: 'ok' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    await untrustedProvider.nextTurn({
      mode: 'chat', style: 'analyst', scope: 'auto', effectiveScope: 'auto',
      messages: [{ role: 'user', content: 'hi' }], context: { request: { goal: 'hi' } }, tools: [],
    });
    assert.equal(seenHeaders.get('x-hex-ai-capability'), null);
    assert.equal(seenHeaders.get('authorization'), null);

    // UserscriptAIProvider apiEndpoint rejects plaintext non-loopback __HEX_API_BASE__
    globalThis.__HEX_API_BASE__ = 'http://evil.example';
    const userProviderHttp = new UserscriptAIProvider({ bridge: { request: async () => ({}) } });
    assert.equal(userProviderHttp.gemini.endpoint, '/api/ai/turn');

    // UserscriptAIProvider apiEndpoint allows HTTPS __HEX_API_BASE__ and sends capability to it
    globalThis.__HEX_API_BASE__ = 'https://hex-trusted.example';
    let trustedSeen = null;
    const userProviderHttps = new UserscriptAIProvider({
      bridge: { request: async () => ({}) },
      fetchImpl: async (_url, opts) => {
        trustedSeen = new Headers(opts.headers);
        return new Response(JSON.stringify({ decision: { type: 'final', answer: 'ok' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    assert.equal(userProviderHttps.gemini.endpoint, 'https://hex-trusted.example/api/ai/turn');
    await userProviderHttps.gemini.nextTurn({
      mode: 'chat', style: 'analyst', scope: 'auto', effectiveScope: 'auto',
      messages: [{ role: 'user', content: 'hi' }], context: { request: { goal: 'hi' } }, tools: [],
    });
    assert.equal(trustedSeen.get('x-hex-ai-capability'), capability);
    assert.equal(trustedSeen.get('authorization'), `Bearer ${bearer}`);

    // Loopback HTTP in __HEX_API_BASE__ is allowed for dev
    globalThis.__HEX_API_BASE__ = 'http://127.0.0.1:8787';
    const userProviderDev = new UserscriptAIProvider({ bridge: { request: async () => ({}) } });
    assert.equal(userProviderDev.gemini.endpoint, 'http://127.0.0.1:8787/api/ai/turn');
  } finally {
    releaseAuth();
    if (prevApiBase === undefined) delete globalThis.__HEX_API_BASE__;
    else globalThis.__HEX_API_BASE__ = prevApiBase;
  }
});

test('T9-H3: decision-cache reaps stale dead-PID lock, respects live-PID lock with bounded maxWaitMs, and retries after unlock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-t9h3-'));
  const cachePath = path.join(dir, 'decision-cache.json');
  const lockPath = `${cachePath}.lock`;

  try {
    // 1. Dead PID + old mtime -> reaped automatically and saved synchronously
    fs.writeFileSync(lockPath, '999999 1000\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const cache = createDecisionCache({ path: cachePath, policyVersion: 'v1', staleLockMs: 30_000 });
    cache.set('digest-a', { action: 'drop', confidence: 0.95, dropProbability: 0.99, reason: 'stale-test' });
    const res1 = cache.save({ maxWaitMs: 150 });
    assert.equal(res1.saved, true);
    const onDisk = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(onDisk.entries['digest-a'].a, 'drop');

    // 2. Live PID (current process) + old mtime -> NOT reaped, returns within bounded maxWaitMs, keeps dirtyKeys for retry
    fs.writeFileSync(lockPath, `${process.pid} ${Date.now() - 60_000}\n`, { mode: 0o600 });
    fs.utimesSync(lockPath, oldTime, oldTime);

    cache.set('digest-b', { action: 'drop', confidence: 0.91, dropProbability: 0.95, reason: 'live-lock-test' });
    const started = Date.now();
    const res2 = cache.save({ maxWaitMs: 80 });
    const elapsed = Date.now() - started;
    assert.equal(res2.saved, false);
    assert.match(res2.error, /lock/i);
    assert.ok(elapsed < 1000, `expected bounded wait << 1000ms, got ${elapsed}ms`);

    // After releasing the lock, next save retries and persists digest-b
    fs.unlinkSync(lockPath);
    const res3 = cache.save({ maxWaitMs: 150 });
    assert.equal(res3.saved, true);
    const onDisk2 = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(onDisk2.entries['digest-b'].a, 'drop');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T9-H4: local-engine-base sends assembly + assemblyMeta for plain function questions and falls back when instructions are empty', async () => {
  const origFetch = globalThis.fetch;
  let capturedBody = null;
  let fetchCalls = 0;
  globalThis.fetch = async (_url, init) => {
    fetchCalls += 1;
    capturedBody = JSON.parse(init.body);
    return new Response(
      'data: {"event_type":"step.delta","delta":{"type":"text","text":"説明です"}}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };

  try {
    // 1. 250 instructions -> truncated=true in assemblyMeta and accepted by normalizeRequest()
    const manyInsns = Array.from({ length: 250 }, (_, i) => ({
      address: 0x1000n + BigInt(i * 4),
      mnemonic: i === 249 ? 'ret' : 'nop',
      operands: '',
      row: i,
    }));
    const mockApp = {
      store: { get: (k) => (k === 'currentRegion' ? { id: 'text', vmAddr: 0x1000n, size: 0x1000n, exec: true } : null) },
      analysisQueries: {
        async snapshot() { return { snapshotId: 's1' }; },
        async function() {
          return {
            value: { startAddress: 0x1000n, model: { instructions: manyInsns, blocks: [{ id: 0 }] } },
            completeness: 'complete',
            status: { completeness: 'complete' },
          };
        },
      },
    };
    const engine = createLocalEngine(mockApp, {});
    const res = await engine.run({
      mode: 'chat',
      style: 'beginner',
      scope: 'auto',
      question: 'この関数は何をしている？',
      context: { function: { name: 'sub_1000', address: '0x1000', addressValue: 0x1000n } },
    });
    assert.equal(res.answer, '説明です');
    assert.ok(capturedBody?.currentFunction?.assembly?.length > 0);
    assert.equal(capturedBody.currentFunction.assemblyMeta.totalInstructions, 250);
    assert.equal(capturedBody.currentFunction.assemblyMeta.includedInstructions, 240);
    assert.equal(capturedBody.currentFunction.assemblyMeta.truncated, true);
    // Must pass server-side /api/gemini validation without 422
    const normalized = normalizeRequest(capturedBody);
    assert.equal(normalized.context.currentFunction.assemblyMeta.truncated, true);

    // 2. Empty instructions -> falls back locally without calling /api/gemini
    fetchCalls = 0;
    const emptyApp = {
      store: { get: () => null },
      analysisQueries: {
        async snapshot() { return { snapshotId: 's2' }; },
        async function() { return { value: { startAddress: 0x2000n, model: { instructions: [] } }, completeness: 'complete' }; },
      },
    };
    const emptyEngine = createLocalEngine(emptyApp, {});
    const fallbackRes = await emptyEngine.run({
      mode: 'chat',
      style: 'beginner',
      scope: 'auto',
      question: 'この関数は何をしている？',
      context: { function: { name: 'sub_2000', address: '0x2000', addressValue: 0x2000n } },
    });
    assert.equal(fetchCalls, 0);
    assert.ok(fallbackRes.answer.length > 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('T9-M1: worker-turn releases quota lease on all exits and maps mid-body disconnect to 499 instead of 502', async () => {
  const origFetch = globalThis.fetch;
  let releasedTokens = [];
  let tokenSeq = 0;
  const env = {
    GEMINI_API_KEY: 'test-key',
    AI_QUOTA: {
      getByName() {
        return {
          async acquire() { return { allowed: true, token: `tok-${++tokenSeq}` }; },
          async release(tok) { releasedTokens.push(tok); return { released: true }; },
        };
      },
    },
  };

  try {
    const clientAbort = new AbortController();
    globalThis.fetch = async () => {
      const body = new ReadableStream({
        async pull() {
          clientAbort.abort();
          throw new DOMException('Aborted', 'AbortError');
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const req = new Request('https://example.test/api/ai/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
      signal: clientAbort.signal,
      body: JSON.stringify({
        mode: 'chat',
        style: 'analyst',
        scope: 'auto',
        messages: [{ role: 'user', content: 'analyze' }],
        context: { request: { goal: 'analyze' } },
        tools: [],
      }),
    });
    const res = await handleAITurn(req, env);
    assert.equal(res.status, 499);
    assert.equal((await res.json()).error.code, 'client_cancelled');
    assert.deepEqual(releasedTokens, ['tok-1']);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('T9-M2: worker-legacy handleGemini uses pull-based backpressure and releases quota on cancel', async () => {
  const origFetch = globalThis.fetch;
  let upstreamReads = 0;
  let released = 0;
  const env = {
    GEMINI_API_KEY: 'test-key',
    AI_QUOTA: {
      getByName() {
        return {
          async acquire() { return { allowed: true, token: 'legacy-tok-1' }; },
          async release() { released += 1; return { released: true }; },
        };
      },
    },
  };

  try {
    globalThis.fetch = async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        pull(controller) {
          upstreamReads += 1;
          if (upstreamReads > 20) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(`data: {"n":${upstreamReads}}\n\n`));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };

    const req = new Request('https://example.test/api/gemini', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
      body: JSON.stringify({
        question: 'explain',
        thinkingLevel: 'high',
        currentFunction: { address: '0x1000', assembly: 'ret' },
      }),
    });
    const res = await handleGemini(req, env);
    assert.equal(res.status, 200);
    // Before consumer reads, upstream must NOT have been drained unboundedly
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(upstreamReads <= 2, `expected pull-based backpressure (<=2 reads), got ${upstreamReads}`);

    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await reader.cancel('stop');
    assert.equal(released, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('T9-M3: js/gemini.js retries transient HTTP 503/429 upstream_rate_limited but does not retry upstream_quota_exceeded', async () => {
  const origFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { code: 'upstream_rate_limited', message: 'busy' } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        'event: step.delta\ndata: {"event_type":"step.delta","delta":{"type":"text","text":"ok"}}\n\n'
        + 'event: interaction.completed\ndata: {"event_type":"interaction.completed"}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    };
    let text = '';
    await streamGemini({ question: 'x' }, { onText: (c) => { text += c; } });
    assert.equal(calls, 2);
    assert.equal(text, 'ok');

    // Daily quota exhausted must NOT retry
    let quotaCalls = 0;
    globalThis.fetch = async () => {
      quotaCalls += 1;
      return new Response(JSON.stringify({ error: { code: 'upstream_quota_exceeded', message: 'quota' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    };
    await assert.rejects(
      () => streamGemini({ question: 'x' }, {}),
      (err) => err.code === 'upstream_quota_exceeded' && err.status === 429,
    );
    assert.equal(quotaCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('T9-M4: WorkerAIProvider.prepareCapabilities retries after transient 503/network failure and latches only on 200 OK JSON', async () => {
  let calls = 0;
  const provider = new WorkerAIProvider({
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return new Response('unavailable', { status: 503 });
      if (calls === 2) throw new Error('network down');
      return new Response(JSON.stringify({ configured: true, capabilities: { maxTools: 16 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await provider.prepareCapabilities();
  assert.equal(provider.capabilitiesPrepared, false);
  assert.equal(provider.configured, null);

  await provider.prepareCapabilities();
  assert.equal(provider.capabilitiesPrepared, false);

  const caps = await provider.prepareCapabilities();
  assert.equal(provider.capabilitiesPrepared, true);
  assert.equal(provider.configured, true);
  assert.equal(caps.maxTools, 16);

  // Subsequent call uses memoized capabilities without another fetch
  await provider.prepareCapabilities();
  assert.equal(calls, 3);
});

test('T9-M5: AIRuntime.storesFor and createScopedJobContextProvider share escaped storeNamespaceKey for binaryId with % and ::', async () => {
  const binaryId = 'content:abc%20::def';
  const runtime = new AIRuntime({ context: { binaryId } });
  const session = await runtime.sessionStore.create({ binaryId, goal: 'test' });
  const stores = runtime.storesFor(session, binaryId);
  assert.equal(runtime.storeNamespaces.get(storeNamespaceKey(binaryId, session.id)), stores);

  const job = await runtime.createJob({ goal: 'test', sessionId: session.id });
  const provider = createScopedJobContextProvider(runtime, { binaryId });
  const world = createWorldScope({
    binarySet: [{
      binaryId,
      sliceId: 'arm64:0',
      sourceIdentity: { kind: 'complete-content', sha256: '0'.repeat(64) },
      loadMapHash: 'lm-1',
      relocationViewHash: 'rv-1',
    }],
    profile: {
      isaRevision: 'armv8.5-a',
      features: [],
      abi: 'aapcs64',
      abiRevision: '1',
      osModel: 'darwin',
      endianness: 'le',
      addressBits: 64,
      exceptionModel: 'dwarf',
      memoryModel: 'flat',
    },
    environment: {
      dynamicLoading: 'open',
      concurrency: 'unknown',
      interposition: 'possible',
      ambientState: 'unknown',
    },
    coverage: 'full',
    generation: 'g1',
  });
  const assumptions = createAssumptionSet({}, world);
  const borrowed = await provider(job.id, {
    world,
    assumptions,
    snapshotId: 'snap-1',
    work: { await: (fn) => fn(null) },
  });
  assert.ok(borrowed, 'borrowed context must resolve for binaryId containing % and ::');
  assert.equal(borrowed.evidenceStore, stores.evidenceStore);
  assert.equal(borrowed.hypothesisStore, stores.hypothesisStore);
});

test('T9-L1: jev-context proxy returns 504 on upstream timeout and omits content-length: 0 on empty GET/HEAD', async () => {
  let getHeaders = null;
  let headHeaders = null;
  const upstream = http.createServer((req, res) => {
    if (req.url === '/hang') {
      // intentionally never respond
      return;
    }
    if (req.method === 'GET') getHeaders = req.headers;
    if (req.method === 'HEAD') headHeaders = req.headers;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.method === 'HEAD' ? undefined : '{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  const pipeline = createPipeline({ env: { OPENJEV_API_KEY: '' }, logger: () => {} });
  const proxy = createPruningProxy({
    pipeline,
    upstream: `http://127.0.0.1:${upstreamPort}`,
    upstreamTimeoutMs: 120,
  });
  const server = await proxy.listen({ host: '127.0.0.1', port: 0 });
  const port = server.address().port;

  try {
    const getRes = await rawHttpRequest({ port, method: 'GET', reqPath: '/v1/models', headers: { host: `127.0.0.1:${port}` } });
    assert.equal(getRes.status, 200);
    assert.equal(getHeaders['content-length'], undefined);

    const headRes = await rawHttpRequest({ port, method: 'HEAD', reqPath: '/v1/models', headers: { host: `127.0.0.1:${port}` } });
    assert.equal(headRes.status, 200);
    assert.equal(headHeaders['content-length'], undefined);

    const hangRes = await rawHttpRequest({ port, method: 'GET', reqPath: '/hang', headers: { host: `127.0.0.1:${port}` } });
    assert.equal(hangRes.status, 504);
    assert.match(hangRes.body, /timeout/i);
  } finally {
    server.close();
    upstream.close();
  }
});
