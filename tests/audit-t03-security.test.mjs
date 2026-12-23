import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

if (typeof vm.SourceTextModule !== 'function' && !process.env.HEX_T03_VM_REEXEC) {
  // REG-T03-NESTED-RUNNER: with the outer runner's NODE_TEST_CONTEXT, a nested
  // `node --test` skips the file and exits 0, so no test here ran in CI.
  const env = { ...process.env, HEX_T03_VM_REEXEC: '1' };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-vm-modules', '--test', fileURLToPath(import.meta.url)],
    { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', env },
  );
  // Exit 0 with no executed test is a failure, not a pass.
  const ran = /^\S+ pass [1-9]\d*$/m.test(res.stdout ?? '');
  if (res.status !== 0 || !ran) console.error(res.stdout);
  process.exit(res.status === 0 && !ran ? 1 : res.status ?? 1);
}

import { mintAICapability, verifyAICapability } from '../js/auth/server/ai-capability.js';
import { signRuntimeSession, verifyRuntimeSession } from '../js/userscript/runtime-security.js';
import {
  RUNTIME_BOOTSTRAP_ADMISSION,
  beginRuntimeBootstrapIssuance,
  consumeRuntimeBootstrapSession,
  finishRuntimeBootstrapIssuance,
  releaseRuntimeBootstrapSession,
} from '../js/userscript/runtime-bootstrap-admission.js';
import {
  acquireDistributedQuota,
  readLimitedText,
} from '../js/ai/provider/worker-transport.js';
import { handleAITurn } from '../js/ai/provider/worker-turn.js';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const ROOT = new URL('../', import.meta.url);
const BUILD_ID = 'a'.repeat(24) + '.' + 'b'.repeat(24);
const RAW_SIGNING_KEY = new Uint8Array(32).fill(9);
const SIGNING_KEY_B64 = Buffer.from(RAW_SIGNING_KEY).toString('base64url');
const CONTENT_KEY_B64 = Buffer.alloc(32, 5).toString('base64url');

class MemoryStorage {
  constructor() { this.map = new Map(); this.alarm = null; }
  async get(key) { return this.map.get(key); }
  async put(key, value) { this.map.set(key, structuredClone(value)); }
  async delete(keys) {
    if (Array.isArray(keys)) { for (const k of keys) this.map.delete(k); return; }
    this.map.delete(keys);
  }
  async list({ prefix = '', limit = 1000, startAfter } = {}) {
    const out = new Map();
    const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort();
    for (const k of keys) {
      if (startAfter != null && k <= startAfter) continue;
      out.set(k, structuredClone(this.map.get(k)));
      if (out.size >= limit) break;
    }
    return out;
  }
  async transaction(fn) { return fn(this); }
  async getAlarm() { return this.alarm; }
  async setAlarm(v) { this.alarm = Number(v); }
}

async function loadWorkerEntry() {
  const context = vm.createContext({
    Request, Response, Headers, URL, URLSearchParams,
    TextEncoder, TextDecoder, AbortController, AbortSignal,
    crypto: webcrypto, console, setTimeout, clearTimeout,
    setInterval, clearInterval, atob, btoa, performance, structuredClone,
  });
  const cache = new Map();
  async function moduleFor(id) {
    if (cache.has(id)) return cache.get(id);
    let source;
    if (id === 'cloudflare:workers') source = 'export class DurableObject { constructor() {} }';
    else if (id.endsWith('/.runtime-build/runtime-secrets.js')) {
      source = `export const RUNTIME_BUILD=${JSON.stringify({
        manifest: { buildId: BUILD_ID, assetPath: '/.runtime/runtime.bin', byteLength: 8, privileged: { buildId: BUILD_ID } },
        signingKey: SIGNING_KEY_B64,
        contentKey: CONTENT_KEY_B64,
      })};`;
    } else if (id.endsWith('/.runtime-build/privileged-assets.js')) {
      source = `export const PRIVILEGED_BUILD=${JSON.stringify({
        buildId: BUILD_ID, parentSource: '/* p */', childSource: '/* c */', adminSource: '/* a */',
      })};`;
    } else {
      source = await readFile(new URL(id), 'utf8');
    }
    const mod = new vm.SourceTextModule(source, { context, identifier: id, initializeImportMeta(m) { m.url = id; } });
    cache.set(id, mod);
    return mod;
  }
  const entry = await moduleFor(new URL('worker-entry.js', ROOT).href);
  await entry.link((spec, ref) => moduleFor(spec.startsWith('cloudflare:') ? spec : new URL(spec, ref.identifier).href));
  await entry.evaluate({ timeout: 10000 });
  return entry.namespace;
}

async function legacyRawHmac(value, rawKey) {
  const key = await webcrypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await webcrypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(value))));
}

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

test('T03-1a: protectedRuntime calls DO consume() BEFORE loading runtime asset from ASSETS', async () => {
  const ns = await loadWorkerEntry();
  const worker = ns.default;
  const order = [];
  const token = await signRuntimeSession({
    v: 1,
    sid: 'session-id-012345',
    bid: BUILD_ID,
    rid: 'request-id-012345',
    exp: Math.floor(Date.now() / 1000) + 120,
  }, RAW_SIGNING_KEY);
  const env = {
    RUNTIME_BOOTSTRAP: {
      idFromName: () => 'runtime-v1',
      get: () => ({
        async consume() {
          order.push('consume');
          return { ok: false, reason: 'replayed-session' };
        },
      }),
    },
    ASSETS: {
      async fetch() {
        order.push('asset');
        return new Response(new Uint8Array(8), { status: 200 });
      },
    },
  };
  const res = await worker.fetch(new Request(`https://hex.test/_runtime/${BUILD_ID}`, {
    method: 'GET',
    headers: {
      origin: 'https://chatgpt.com',
      authorization: `Bearer ${token}`,
    },
  }), env, {});
  assert.equal(res.status, 403);
  assert.deepEqual(order, ['consume'], 'replayed/invalid runtime session must not trigger ASSETS.fetch');
});

test('T03-1b: anonymous runtime bootstrap callers cannot exhaust capacity reserved for authenticated users', async () => {
  const storage = new MemoryStorage();
  const policy = {
    ...RUNTIME_BOOTSTRAP_ADMISSION,
    maxGlobalPerWindow: 4,
    maxBucketPerWindow: 10,
    maxConcurrent: 4,
    maxOutstanding: 4,
    maxOutstandingPerBucket: 10,
    maxTrackedBuckets: 4,
  };
  const now = 10_000;
  // Fill anonymous share with distinct anonymous buckets
  for (let i = 0; i < 4; i++) {
    await beginRuntimeBootstrapIssuance(storage, {
      nonce: `anon-nonce-${String(i).padStart(16, '0')}`,
      sessionId: `anon-sess-${String(i).padStart(16, '0')}`,
      requestId: `anon-req-${String(i).padStart(16, '0')}`,
      bucket: `anon-${i}`,
      expiry: now + 60_000,
    }, { now, policy, authenticated: false });
  }
  const authed = await beginRuntimeBootstrapIssuance(storage, {
    nonce: 'auth-nonce-0000000000000001',
    sessionId: 'auth-sess-0000000000000001',
    requestId: 'auth-req-0000000000000001',
    bucket: 'auth:verified-user',
    expiry: now + 60_000,
  }, { now, policy, authenticated: true });
  assert.equal(authed.ok, true, 'authenticated user must still have reserved admission headroom after anonymous flood');
});

test('T03-1c: runtimeBootstrapAuthorityBucket without cf-connecting-ip does not let caller vary sessionIdentity to create buckets', async () => {
  const ns = await loadWorkerEntry();
  const { runtimeBootstrapAuthorityBucket } = ns.__runtimeTest;
  const req1 = new Request('https://hex.test/runtime/bootstrap', { method: 'POST' });
  const req2 = new Request('https://hex.test/runtime/bootstrap', { method: 'POST' });
  const b1 = await runtimeBootstrapAuthorityBucket(req1, 'attacker-identity-111111');
  const b2 = await runtimeBootstrapAuthorityBucket(req2, 'attacker-identity-222222');
  assert.equal(b1, b2, 'missing cf-connecting-ip must collapse to shared untrusted bucket instead of attacker-controlled sessionIdentity');
});

test('T03-2a: verifyAICapability requires subject strictly by default and fails closed', async () => {
  const subject = 'c'.repeat(64);
  const now = 1_700_000_000_000;
  const grant = await mintAICapability({ signingKey: RAW_SIGNING_KEY, buildId: BUILD_ID, subject, now });
  const withoutSubject = await verifyAICapability(grant.capability, {
    signingKey: RAW_SIGNING_KEY,
    buildId: BUILD_ID,
    now: now + 1000,
  });
  assert.equal(withoutSubject, null, 'verifyAICapability must fail closed when subject is omitted');
});

test('T03-2b: /api/ai/turn and /api/gemini admit a signed capability and reject a mismatched Bearer session', async () => {
  const ns = await loadWorkerEntry();
  const worker = ns.default;
  const bearerToken = b64url(new Uint8Array(32).fill(42)); // 43 base64url chars
  assert.equal(bearerToken.length, 43);
  const hashBuf = new Uint8Array(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(bearerToken)));
  const subject = [...hashBuf].map((b) => b.toString(16).padStart(2, '0')).join('');
  const { capability } = await mintAICapability({
    signingKey: RAW_SIGNING_KEY,
    buildId: BUILD_ID,
    subject,
    now: Date.now(),
  });
  const env = { GEMINI_API_KEY: 'fixture-key' };

  for (const path of ['/api/ai/turn', '/api/gemini']) {
    const send = (headers) => worker.fetch(new Request(`https://hex.test${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: 'null',
    }), env, {});
    // REG-AI-CAPABILITY-ONLY: shipped clients never hold the session secret.
    assert.equal((await send({ 'x-hex-ai-capability': capability })).status, 400, `${path} must admit the signed capability alone`);
    assert.equal((await send({})).status, 401, `${path} must reject a missing capability`);
    assert.equal((await send({ 'x-hex-ai-capability': `${capability.slice(0, -2)}AA` })).status, 401, `${path} must reject a forged capability`);
    const other = b64url(new Uint8Array(32).fill(43));
    for (const authorization of [`Bearer ${other}`, 'Bearer short', 'Basic x']) {
      assert.equal((await send({ 'x-hex-ai-capability': capability, authorization })).status, 401, `${path} must reject ${authorization}`);
    }
  }

  // With matching Authorization Bearer token, capability passes admission and reaches body validation (400 on 'null')
  const withAuth = await worker.fetch(new Request('https://hex.test/api/ai/turn', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hex-ai-capability': capability,
      authorization: `Bearer ${bearerToken}`,
    },
    body: 'null',
  }), env, {});
  assert.equal(withAuth.status, 400, '/api/ai/turn with matching Authorization Bearer token must pass admission');
});

test('T03-3: HKDF purpose-separated HMAC keys prevent cross-purpose verification while supporting rollover', async () => {
  const now = 1_700_000_000_000;
  const subject = 'e'.repeat(64);

  // Construct a legacy raw-key-signed runtime session token
  const sessionPayload = { v: 1, sid: 'session-legacy-1', bid: BUILD_ID, rid: 'req-legacy-1', exp: Math.floor(now / 1000) + 120 };
  const sessionEnc = b64url(new TextEncoder().encode(JSON.stringify(sessionPayload)));
  const legacySessionSig = b64url(await legacyRawHmac(sessionEnc, RAW_SIGNING_KEY));
  const legacySessionToken = `${sessionEnc}.${legacySessionSig}`;

  // By default (allowLegacyKey=false), raw-key-signed token MUST be rejected
  assert.equal(await verifyRuntimeSession(legacySessionToken, RAW_SIGNING_KEY, { now }), null,
    'legacy raw-key runtime session must be rejected by default');
  // Explicit allowLegacyKey: true supports migration rollover
  assert.ok(await verifyRuntimeSession(legacySessionToken, RAW_SIGNING_KEY, { now, allowLegacyKey: true }),
    'legacy raw-key runtime session verifies only when allowLegacyKey=true');

  // Newly minted runtime session must NOT verify under raw legacy key (proves HKDF separation)
  const freshSession = await signRuntimeSession(sessionPayload, RAW_SIGNING_KEY);
  const freshParts = freshSession.split('.');
  const rawExpected = b64url(await legacyRawHmac(freshParts[0], RAW_SIGNING_KEY));
  assert.notEqual(freshParts[1], rawExpected, 'fresh runtime session signature must use HKDF-derived key, not raw master key');

  // Newly minted AI capability must NOT verify under raw legacy key
  const freshCap = await mintAICapability({ signingKey: RAW_SIGNING_KEY, buildId: BUILD_ID, subject, now });
  const capParts = freshCap.capability.split('.');
  const rawCapExpected = b64url(await legacyRawHmac(capParts[0], RAW_SIGNING_KEY));
  assert.notEqual(capParts[1], rawCapExpected, 'fresh AI capability signature must use HKDF-derived key, not raw master key');

  // Legacy raw-key AI capability rejected by default (allowLegacyKey=false)
  const legacySid = b64url((await legacyRawHmac(`session:${subject}`, RAW_SIGNING_KEY)).slice(0, 16));
  const legacyCapPayload = { v: 1, aud: 'hex-ai-provider', bid: BUILD_ID, sid: legacySid, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 60, jti: b64url(new Uint8Array(16).fill(1)) };
  const legacyCapEnc = b64url(new TextEncoder().encode(JSON.stringify(legacyCapPayload)));
  const legacyCap = `${legacyCapEnc}.${b64url(await legacyRawHmac(legacyCapEnc, RAW_SIGNING_KEY))}`;
  assert.equal(await verifyAICapability(legacyCap, { signingKey: RAW_SIGNING_KEY, buildId: BUILD_ID, subject, now: now + 1000 }), null,
    'legacy raw-key AI capability must be rejected by default');
  assert.ok(await verifyAICapability(legacyCap, { signingKey: RAW_SIGNING_KEY, buildId: BUILD_ID, subject, now: now + 1000, allowLegacyKey: true }),
    'legacy raw-key AI capability verifies only when allowLegacyKey=true');
});

test('T03-4a: acquireDistributedQuota isolates by authenticated principal and fails closed without principal or IP', async () => {
  const seenKeys = [];
  const env = {
    AI_QUOTA: {
      getByName(name) {
        seenKeys.push(name);
        return {
          async acquire() { return { allowed: true, token: 'tok-1' }; },
          async release() { return { released: true }; },
        };
      },
    },
  };

  // Same NAT IP, two different verified principals -> different buckets
  const r1 = new Request('https://hex.test/api/ai/turn', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.5' } });
  const r2 = new Request('https://hex.test/api/ai/turn', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.5' } });
  const q1 = await acquireDistributedQuota(r1, env, 'sid-a', { sid: 'sid-a' });
  const q2 = await acquireDistributedQuota(r2, env, 'sid-b', { sid: 'sid-b' });
  assert.equal(q1.response, null);
  assert.equal(q2.response, null);
  assert.notEqual(seenKeys[0], seenKeys[1], 'distinct authenticated principals behind same IP must not share one quota bucket');

  // Missing both auth.sid and cf-connecting-ip -> fail closed (no shared ip:unknown bucket)
  const rNoIp = new Request('https://hex.test/api/ai/turn', { method: 'POST' });
  const qNoIp = await acquireDistributedQuota(rNoIp, env, 'anon');
  assert.equal(qNoIp.response?.status, 503, 'missing both principal and cf-connecting-ip must fail closed instead of sharing ip:unknown');
  assert.equal(seenKeys.includes('ip:unknown'), false, 'must never route to global shared ip:unknown bucket');
});

test('T03-4b: readLimitedText aborts and cancels reader immediately when AbortSignal fires', async () => {
  let cancelled = false;
  const controller = new AbortController();
  const stream = new ReadableStream({
    pull() {
      return new Promise(() => {}); // never emits unless cancelled
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(stream, { status: 200 });
  const readPromise = readLimitedText(response, 1024, { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('cancelled')), 15);
  await assert.rejects(
    Promise.race([
      readPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('HUNG_WITHOUT_ABORT')), 500)),
    ]),
    (err) => err?.name === 'AbortError',
    'readLimitedText must reject with AbortError when signal aborts',
  );
  assert.equal(cancelled, true, 'readLimitedText must cancel underlying stream reader on abort');
});

test('T03-4c: handleAITurn enforces server-side AI_TOOL_NAMES allowlist and JSON schema validation', async () => {
  const quotaStub = {
    async acquire() { return { allowed: true, token: 'tok' }; },
    async release() { return { released: true }; },
  };
  const env = {
    GEMINI_API_KEY: 'fixture-key',
    AI_QUOTA: { getByName: () => quotaStub },
  };
  const makeReq = (tools) => new Request('https://hex.test/api/ai/turn', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
    body: JSON.stringify({
      mode: 'agent',
      style: 'analyst',
      scope: 'auto',
      context: { request: { goal: 'test tools' } },
      messages: [],
      tools,
    }),
  });

  const unknownRes = await handleAITurn(makeReq([
    { name: 'exec_shell', description: 'arbitrary tool', inputSchema: { type: 'object', properties: {} } },
  ]), env, { sid: 'sid-test-1' });
  assert.equal(unknownRes.status, 422, 'unknown non-allowlisted tool must be rejected with 422');

  const badSchemaRes = await handleAITurn(makeReq([
    { name: 'search_functions', description: 'valid name bad schema', inputSchema: { type: 'not_a_real_type' } },
  ]), env, { sid: 'sid-test-1' });
  assert.equal(badSchemaRes.status, 422, 'invalid tool inputSchema must be rejected with 422');

  const badArrayRes = await handleAITurn(makeReq([
    { name: 'search_functions', description: 'array without items', inputSchema: { type: 'object', properties: { ids: { type: 'array' } } } },
  ]), env, { sid: 'sid-test-1' });
  assert.equal(badArrayRes.status, 422, 'array schema missing items must be rejected with 422');

  const badEnumRes = await handleAITurn(makeReq([
    { name: 'search_functions', description: 'empty enum', inputSchema: { type: 'object', properties: { q: { type: 'string', enum: [] } } } },
  ]), env, { sid: 'sid-test-1' });
  assert.equal(badEnumRes.status, 422, 'empty enum must be rejected with 422');

  const badLenRes = await handleAITurn(makeReq([
    { name: 'search_functions', description: 'min>max', inputSchema: { type: 'object', properties: { q: { type: 'string', minLength: 10, maxLength: 5 } } } },
  ]), env, { sid: 'sid-test-1' });
  assert.equal(badLenRes.status, 422, 'minLength > maxLength must be rejected with 422');

  for (const kw of ['oneOf', 'anyOf', 'allOf', '$ref', 'patternProperties', '$defs', 'definitions']) {
    const kwRes = await handleAITurn(makeReq([
      { name: 'search_functions', description: `disallowed ${kw}`, inputSchema: { type: 'object', [kw]: kw === '$ref' ? '#/definitions/X' : [] } },
    ]), env, { sid: 'sid-test-1' });
    assert.equal(kwRes.status, 422, `disallowed schema keyword "${kw}" must be rejected with 422`);
  }

  const tooManyProps = {};
  for (let i = 0; i < 65; i++) tooManyProps[`p${i}`] = { type: 'string' };
  const propsRes = await handleAITurn(makeReq([
    { name: 'search_functions', description: 'too many props', inputSchema: { type: 'object', properties: tooManyProps } },
  ]), env, { sid: 'sid-test-1' });
  assert.equal(propsRes.status, 422, 'object schema with >64 properties must be rejected with 422');

  // 1 root + 5 children * (1 node + 52 leaf properties) = 266 nodes (> 256 limit) while each object has <= 64 props
  const makeWideChild = () => {
    const props = {};
    for (let j = 0; j < 52; j++) props[`k${j}`] = { type: 'string' };
    return { type: 'object', properties: props };
  };
  const nodeBudgetProps = {};
  for (let i = 0; i < 5; i++) nodeBudgetProps[`c${i}`] = makeWideChild();
  const nodeRes = await handleAITurn(makeReq([
    { name: 'search_functions', description: 'too many nodes', inputSchema: { type: 'object', properties: nodeBudgetProps } },
  ]), env, { sid: 'sid-test-1' });
  assert.equal(nodeRes.status, 422, 'schema exceeding 256 visited nodes must be rejected with 422');
});

test('T03-R1-3: runtimeBootstrap forwards authenticated=true and auth bucket when verified capability+Bearer are presented', async () => {
  const ns = await loadWorkerEntry();
  const { runtimeBootstrap } = ns.__runtimeTest;
  const bearerToken = b64url(new Uint8Array(32).fill(55));
  const hashBuf = new Uint8Array(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(bearerToken)));
  const subject = [...hashBuf].map((b) => b.toString(16).padStart(2, '0')).join('');
  const { capability } = await mintAICapability({ signingKey: RAW_SIGNING_KEY, buildId: BUILD_ID, subject, now: Date.now() });

  const calls = [];
  const env = {
    RUNTIME_BOOTSTRAP: {
      idFromName: () => 'runtime-v1',
      get: () => ({
        async beginIssue(input) { calls.push(input); return { ok: false, reason: 'bootstrap-global-rate-limit' }; },
      }),
    },
  };
  const body = JSON.stringify({
    nonce: 'nonce-0123456789abcdef',
    requestId: 'request-0123456789',
    sessionIdentity: 'session-identity-0123456789',
    loaderVersion: '2.0.1',
    buildId: BUILD_ID,
    clientPublicKey: { kty: 'EC', crv: 'P-256', x: 'AAAAAAAAAAAAAAAAAAAA', y: 'BBBBBBBBBBBBBBBBBBBB' },
  });

  // Anonymous request
  const anonReq = new Request('https://hex.test/runtime/bootstrap', {
    method: 'POST',
    headers: { origin: 'https://chatgpt.com', 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
    body,
  });
  await runtimeBootstrap(anonReq, env, new URL(anonReq.url));
  assert.equal(calls[0].authenticated, false, 'anonymous bootstrap must pass authenticated=false');

  // Authenticated request with bound capability + Bearer
  const authReq = new Request('https://hex.test/runtime/bootstrap', {
    method: 'POST',
    headers: {
      origin: 'https://chatgpt.com',
      'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.10',
      'x-hex-ai-capability': capability,
      authorization: `Bearer ${bearerToken}`,
    },
    body,
  });
  await runtimeBootstrap(authReq, env, new URL(authReq.url));
  assert.equal(calls[1].authenticated, true, 'authenticated bootstrap must pass authenticated=true');
  assert.notEqual(calls[1].bucket, calls[0].bucket, 'authenticated caller must use auth:<sid> bucket distinct from IP bucket');
});

test('T03-R1-1: WorkerAIProvider and streamGemini attach Authorization Bearer alongside x-hex-ai-capability', async () => {
  const { setAuthContext } = await import('../js/auth/runtime-context.js');
  const { WorkerAIProvider } = await import('../js/ai/provider/index.js');
  const { streamGemini } = await import('../js/gemini.js');
  const bearerToken = b64url(new Uint8Array(32).fill(77));
  setAuthContext({
    auth: {
      aiCapability: async () => ({ capability: 'cap-fixture', bearer: bearerToken }),
    },
    childExtension: null,
    login: () => {},
    logout: async () => {},
  });

  try {
    let seenWorkerHeaders = null;
    const provider = new WorkerAIProvider({
      endpoint: '/api/ai/turn',
      fetchImpl: async (_url, opts) => {
        seenWorkerHeaders = new Headers(opts.headers);
        return new Response(JSON.stringify({
          decision: { type: 'final', answer: 'ok', evidenceIds: [], hypothesisIds: [], hypotheses: [], suggestedActions: [], proposals: [], followups: [] },
          capabilities: {},
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    await provider.nextTurn({
      mode: 'chat',
      context: { request: { goal: 'hi' } },
      tools: [],
    });
    assert.equal(seenWorkerHeaders.get('x-hex-ai-capability'), 'cap-fixture');
    assert.equal(seenWorkerHeaders.get('authorization'), `Bearer ${bearerToken}`);

    let seenGeminiHeaders = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, opts) => {
      seenGeminiHeaders = new Headers(opts.headers);
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    try {
      await streamGemini({ question: 'hi' }, {});
    } finally {
      globalThis.fetch = origFetch;
    }
    assert.equal(seenGeminiHeaders.get('x-hex-ai-capability'), 'cap-fixture');
    assert.equal(seenGeminiHeaders.get('authorization'), `Bearer ${bearerToken}`);
  } finally {
    setAuthContext(null);
  }
});

test('T03-1d: protectedRuntime releases consumed runtime session on ASSETS outage (non-ok and thrown) without allowing post-success replay', async () => {
  const ns = await loadWorkerEntry();
  const worker = ns.default;
  const storage = new MemoryStorage();
  const now = Date.now();
  const sessionId = 'session-rollback-012345';
  const requestId = 'request-rollback-012345';
  const begin = await beginRuntimeBootstrapIssuance(storage, {
    nonce: 'nonce-rollback-012345',
    sessionId,
    requestId,
    bucket: 'auth:rollback-user',
    expiry: now + 60_000,
  }, { now, authenticated: true });
  assert.equal(begin.ok, true);
  // Cannot release before finish/consume
  assert.deepEqual(
    await releaseRuntimeBootstrapSession(storage, { sessionId, requestId, now }),
    { released: false },
  );
  assert.equal((await finishRuntimeBootstrapIssuance(storage, { leaseId: begin.leaseId, sessionId, now })).ok, true);
  // Cannot release an unconsumed session
  assert.deepEqual(
    await releaseRuntimeBootstrapSession(storage, { sessionId, requestId, now }),
    { released: false },
  );

  const token = await signRuntimeSession({
    v: 1,
    sid: sessionId,
    bid: BUILD_ID,
    rid: requestId,
    exp: Math.floor(now / 1000) + 120,
  }, RAW_SIGNING_KEY);

  let mode = 'throw';
  let calls = 0;
  let releaseCalls = 0;
  const env = {
    RUNTIME_BOOTSTRAP: {
      idFromName: () => 'runtime-v1',
      get: () => ({
        async consume(input) {
          return consumeRuntimeBootstrapSession(storage, { ...input, now: Date.now() });
        },
        async releaseConsume(input) {
          releaseCalls += 1;
          return releaseRuntimeBootstrapSession(storage, { ...input, now: Date.now() });
        },
      }),
    },
    ASSETS: {
      async fetch() {
        calls += 1;
        if (mode === 'throw') throw new Error('ASSETS outage');
        if (mode === '503') return new Response('unavailable', { status: 503 });
        return new Response(new Uint8Array(8), { status: 200 });
      },
    },
  };
  const makeReq = () => new Request(`https://hex.test/_runtime/${BUILD_ID}`, {
    method: 'GET',
    headers: {
      origin: 'https://chatgpt.com',
      authorization: `Bearer ${token}`,
    },
  });

  // 1. Thrown exception rolls back lease and returns 503
  const thrownRes = await worker.fetch(makeReq(), env, {});
  assert.equal(thrownRes.status, 503);
  assert.equal((await thrownRes.json()).error, 'runtime-unavailable');
  assert.equal(releaseCalls, 1);

  // 2. Non-ok ASSETS response rolls back lease and returns 503
  mode = '503';
  const nonOkRes = await worker.fetch(makeReq(), env, {});
  assert.equal(nonOkRes.status, 503);
  assert.equal((await nonOkRes.json()).error, 'runtime-unavailable');
  assert.equal(releaseCalls, 2);

  // 3. Mismatched requestId cannot release a consumed session
  assert.equal((await consumeRuntimeBootstrapSession(storage, { sessionId, requestId, now: Date.now() })).ok, true);
  assert.deepEqual(
    await releaseRuntimeBootstrapSession(storage, { sessionId, requestId: 'wrong-request-id', now: Date.now() }),
    { released: false },
  );
  assert.deepEqual(
    await releaseRuntimeBootstrapSession(storage, { sessionId, requestId, now: Date.now() }),
    { released: true },
  );

  // 4. Retry succeeds once ASSETS recovers
  mode = 'ok';
  const okRes = await worker.fetch(makeReq(), env, {});
  assert.equal(okRes.status, 200);
  assert.equal(calls, 3);
  assert.equal(releaseCalls, 2);

  // 5. Post-success replay is still rejected with 403
  const replayRes = await worker.fetch(makeReq(), env, {});
  assert.equal(replayRes.status, 403);
  assert.equal((await replayRes.json()).error, 'replayed-session');
});


test('REG-AI-SERVER-TOOL-PARITY: every tool a client can register passes the server', async () => {
  const { createHexToolRegistry } = await import('../js/ai/tools/registry.js');
  const { AI_TOOL_NAMES, SCOPED_AI_TOOL_NAMES } = await import('../js/ai/tools/names.js');
  const registry = createHexToolRegistry({ analysisAuthority: 'AnalysisQueryAPI', runScopedAnalysis() {}, runtime: {}, binaryDiff: {} });
  const defs = registry.definitionsForModel({ scope: 'auto' });
  const plain = createHexToolRegistry({ runtime: {}, binaryDiff: {} }).names({ includeMutations: true });
  assert.deepEqual(registry.names({ includeMutations: true }).filter((n) => !plain.includes(n)).sort(), [...SCOPED_AI_TOOL_NAMES].sort());
  assert.ok(defs.some((d) => d.name === 'find_field_reads') && defs.length > AI_TOOL_NAMES.length);
  const env = {
    GEMINI_API_KEY: 'fixture-key',
    AI_QUOTA: { getByName: () => ({ async acquire() { return { allowed: true, token: 'tok' }; }, async release() { return { released: true }; } }) },
  };
  const post = (tool) => handleAITurn(new Request('https://hex.test/api/ai/turn', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' },
    body: JSON.stringify({ mode: 'agent', style: 'analyst', scope: 'auto', context: { request: { goal: 'x' } }, messages: [], tools: [tool] }),
  }), env, { sid: 'sid-parity' });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}', { status: 400 });
  try {
    for (const { name, description, inputSchema } of defs) {
      const res = await post({ name, description, inputSchema });
      assert.notEqual(res.status, 422, `${name}: ${res.status === 422 ? await res.text() : ''}`);
    }
    for (const anyOf of [[], {}, Array(9).fill({ type: 'string' }), [{ type: 'bogus' }], [{ $ref: '#/x' }]]) {
      const res = await post({ name: 'search_functions', description: 'x', inputSchema: { type: 'object', properties: { q: { anyOf } } } });
      assert.equal(res.status, 422, JSON.stringify(anyOf));
    }
  } finally { globalThis.fetch = realFetch; }
});
