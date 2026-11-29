import test from 'node:test';
import assert from 'node:assert/strict';

import { canSendCapabilityToEndpoint } from '../js/ai/provider/index.js';
import { acquireDistributedQuota } from '../js/ai/provider/worker-transport.js';
import { spawnPrewarm } from '../jev-context/adapters/hooks/handler.mjs';
import { createOpenJevClient } from '../jev-context/core/openjev.mjs';

test('R2-T9-1: canSendCapabilityToEndpoint rejects backslash-prefixed and control-char relative paths', () => {
  assert.equal(canSendCapabilityToEndpoint('/api/ai/turn'), true);
  assert.equal(canSendCapabilityToEndpoint('/\\evil.com/api/ai/turn'), false);
  assert.equal(canSendCapabilityToEndpoint('/api\\evil'), false);
  assert.equal(canSendCapabilityToEndpoint('//evil.com/api/ai/turn'), false);
  assert.equal(canSendCapabilityToEndpoint('/api/ai/turn\r\nX-Injected: 1'), false);

  const origLocation = globalThis.location;
  try {
    Object.defineProperty(globalThis, 'location', {
      value: { origin: 'https://hex-ida.example' },
      configurable: true,
      writable: true,
    });
    assert.equal(canSendCapabilityToEndpoint('/api/ai/turn'), true);
    assert.equal(canSendCapabilityToEndpoint('/\\evil.com/api/ai/turn'), false);
  } finally {
    if (origLocation === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, 'location', { value: origLocation, configurable: true, writable: true });
  }
});

test('R2-T9-2: acquireDistributedQuota emits no unhandledRejection when client disconnects before RPC timeout', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  const origErr = console.error;
  console.error = () => {};
  process.on('unhandledRejection', onUnhandled);
  try {
    const ac = new AbortController();
    const stub = {
      acquire: () => new Promise(() => {}), // never settles
      release: async () => ({ ok: true }),
    };
    const env = {
      AI_QUOTA: { getByName: () => stub },
      AI_QUOTA_RPC_TIMEOUT_MS: 15,
    };
    const req = new Request('https://example.com/api/ai/turn', {
      method: 'POST',
      signal: ac.signal,
    });
    const pending = acquireDistributedQuota(req, env, 'sess-r2-t9-2');
    ac.abort();
    const res = await pending;
    assert.equal(res.lease, null);
    assert.equal(res.response.status, 503);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join(', ')}`);
  } finally {
    console.error = origErr;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('R2-T9-3: spawnPrewarm attaches stdin error listener so early child exit (EPIPE) never crashes parent', async () => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  try {
    // Oversized > 1 MiB job causes prewarm-worker.mjs readHookInput() to destroy stdin immediately.
    const ok = spawnPrewarm({
      scope: 'r2-t9-3',
      items: [{ id: 'big', role: 'tool', tool: 'bash', text: 'x'.repeat(1200 * 1024) }],
    });
    assert.equal(ok, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(uncaught.length, 0, `unexpected uncaughtException: ${uncaught.map(String).join(', ')}`);
  } finally {
    process.off('uncaughtException', onUncaught);
  }
});

test('R2-T9-4: openjev classify classifies mid-body timeout and abort as timeout/aborted and cancels reader', async () => {
  const config = {
    apiKey: 'oj_test.r2-t9-4-0000000000000000',
    baseUrl: 'https://api.openjev.sh',
    endpointPath: '/v1/systemone',
    model: 'openjev',
    timeoutMs: 25,
  };

  let cancelledOnTimeout = false;
  const timeoutClient = createOpenJevClient(config, {
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read() {
              return new Promise((_resolve, reject) => {
                const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
                if (signal.aborted) reject(abortErr);
                else signal.addEventListener('abort', () => reject(abortErr), { once: true });
              });
            },
            async cancel() { cancelledOnTimeout = true; },
            releaseLock() {},
          };
        },
      },
    }),
  });
  const rTimeout = await timeoutClient.classify({ state: 's', questions: { q: { type: 'choice' } } });
  assert.equal(rTimeout.ok, false);
  assert.equal(rTimeout.reason, 'timeout');
  assert.equal(cancelledOnTimeout, true);

  let cancelledOnAbort = false;
  const ac = new AbortController();
  const abortClient = createOpenJevClient({ ...config, timeoutMs: 2000 }, {
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            read() {
              return new Promise((_resolve, reject) => {
                const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
                signal.addEventListener('abort', () => reject(abortErr), { once: true });
                setTimeout(() => ac.abort(), 10);
              });
            },
            async cancel() { cancelledOnAbort = true; },
            releaseLock() {},
          };
        },
      },
    }),
  });
  const rAbort = await abortClient.classify({ state: 's', questions: { q: { type: 'choice' } }, signal: ac.signal });
  assert.equal(rAbort.ok, false);
  assert.equal(rAbort.reason, 'aborted');
  assert.equal(cancelledOnAbort, true);
});
