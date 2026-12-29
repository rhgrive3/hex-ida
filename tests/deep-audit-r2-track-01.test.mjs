import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import { register } from 'node:module';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

register('data:text/javascript,' + encodeURIComponent(`
const runtimeSecrets = ${JSON.stringify(`export const RUNTIME_BUILD = Object.freeze({
  manifest: Object.freeze({ buildId: 'r2-track1-audit-build', assetPath: '/.runtime/runtime.test.bin', byteLength: 16 }),
  signingKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
});`)};
const privilegedAssets = ${JSON.stringify(`export const PRIVILEGED_BUILD = Object.freeze({
  buildId: 'r2-track1-audit-build',
  parentSource: '/* private parent */',
  childSource: '/* private child */',
  adminSource: '/* private admin */',
});`)};

export function resolve(specifier, context, nextResolve) {
  if (specifier === 'cloudflare:workers') {
    return { url: 'data:text/javascript,export class DurableObject {}', shortCircuit: true };
  }
  if (specifier.endsWith('.runtime-build/runtime-secrets.js')) {
    return { url: 'data:text/javascript,' + encodeURIComponent(runtimeSecrets), shortCircuit: true };
  }
  if (specifier.endsWith('.runtime-build/privileged-assets.js')) {
    return { url: 'data:text/javascript,' + encodeURIComponent(privilegedAssets), shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`));

const { default: worker, AIQuota, __runtimeTest } = await import('../worker-entry.js');

// ---------------------------------------------------------------------------
// R2-T1-1: humaneval-reexec.yml validates inputs.sha before checkout and never
//          interpolates inputs.* directly inside run: blocks
// ---------------------------------------------------------------------------
test('R2-T1-1: humaneval-reexec.yml binds inputs.sha via env and validates 40-hex SHA before checkout', () => {
  const wfPath = path.join(ROOT, '.github/workflows/humaneval-reexec.yml');
  const content = fs.readFileSync(wfPath, 'utf8');
  const lines = content.split(/\r?\n/);

  // Ensure no run: block directly interpolates ${{ inputs.* }}
  let inRun = false;
  let runIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const stripped = line.trimStart();
    const indent = line.length - stripped.length;
    if (inRun) {
      if (stripped && !stripped.startsWith('#') && indent <= runIndent) {
        inRun = false;
      } else {
        assert.doesNotMatch(
          line,
          /\$\{\{\s*inputs\./,
          `humaneval-reexec.yml:${i + 1} must not interpolate inputs.* directly in run:`,
        );
      }
    }
    const m = /^(\s*)(?:-\s*)?run:\s*(.*)$/.exec(line);
    if (m) {
      const rest = m[2].trim();
      if (/^[|>][+-]?$/.test(rest)) {
        inRun = true;
        runIndent = m[1].length;
      } else {
        assert.doesNotMatch(
          rest,
          /\$\{\{\s*inputs\./,
          `humaneval-reexec.yml:${i + 1} must not interpolate inputs.* directly in single-line run:`,
        );
      }
    }
  }

  // SHA format validation must appear before actions/checkout
  const validateIdx = content.indexOf('^[0-9a-f]{40}$');
  const checkoutIdx = content.indexOf('uses: actions/checkout');
  assert.ok(validateIdx > 0, 'Expected 40-hex SHA format validation in humaneval-reexec.yml');
  assert.ok(checkoutIdx > validateIdx, 'SHA format validation must run before actions/checkout');

  // Verify exact SHA step must compare against "$SHA"
  assert.match(content, /test "\$\(git rev-parse HEAD\)" = "\$SHA"/);
});

// ---------------------------------------------------------------------------
// R2-T1-3: handleOpenJevSystemOne converts AIQuota retryAfterMs to seconds
//          while keeping retryAfterSec fallback compatibility
// ---------------------------------------------------------------------------
function makeOpenJevRequest(token = 'sk-openjev-test-token-123456') {
  return new Request('https://ida.rhgrive.workers.dev/api/openjev/v1/systemone', {
    method: 'POST',
    headers: {
      origin: 'https://chatgpt.com',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'cf-connecting-ip': '198.51.100.77',
    },
    body: JSON.stringify({ prompt: 'test' }),
  });
}

test('R2-T1-3: handleOpenJevSystemOne computes Retry-After from retryAfterMs (ms -> ceil sec)', async () => {
  const env = {
    AI_QUOTA: {
      getByName() {
        return {
          async acquire() { return { allowed: false, reason: 'rate', retryAfterMs: 45_200 }; },
          async release() { return { released: false }; },
        };
      },
    },
  };
  const res = await __runtimeTest.handleOpenJevSystemOne(makeOpenJevRequest(), {
    env,
    fetchImpl: async () => { throw new Error('upstream must not be called when rate-limited'); },
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '46');
});

test('R2-T1-3: handleOpenJevSystemOne clamps sub-second retryAfterMs to 1 and keeps retryAfterSec fallback', async () => {
  const subSecEnv = {
    AI_QUOTA: {
      getByName() {
        return {
          async acquire() { return { allowed: false, reason: 'rate', retryAfterMs: 150 }; },
          async release() { return { released: false }; },
        };
      },
    },
  };
  const res1 = await __runtimeTest.handleOpenJevSystemOne(makeOpenJevRequest(), {
    env: subSecEnv,
    fetchImpl: async () => { throw new Error('unexpected fetch'); },
  });
  assert.equal(res1.status, 429);
  assert.equal(res1.headers.get('retry-after'), '1');

  const legacyFallbackEnv = {
    AI_QUOTA: {
      getByName() {
        return {
          async acquire() { return { allowed: false, reason: 'rate', retryAfterSec: 12 }; },
          async release() { return { released: false }; },
        };
      },
    },
  };
  const res2 = await __runtimeTest.handleOpenJevSystemOne(makeOpenJevRequest(), {
    env: legacyFallbackEnv,
    fetchImpl: async () => { throw new Error('unexpected fetch'); },
  });
  assert.equal(res2.status, 429);
  assert.equal(res2.headers.get('retry-after'), '12');
});

test('R2-T1-3: real AIQuota DurableObject emits multi-second Retry-After on rate exhaustion', async () => {
  const backing = new Map();
  const stub = new AIQuota({
    storage: {
      async get(key) { return backing.get(key); },
      async put(key, val) { backing.set(key, val); },
    },
  }, {});
  // Pre-seed exhausted rate window (30 requests used 5s ago -> ~55s left)
  const now = Date.now();
  backing.set('quota', {
    windowStarted: now - 5_000,
    count: 30,
    sessions: {},
    leases: {},
  });
  const env = {
    AI_QUOTA: {
      getByName() { return stub; },
    },
  };
  const res = await __runtimeTest.handleOpenJevSystemOne(makeOpenJevRequest(), {
    env,
    fetchImpl: async () => { throw new Error('unexpected fetch'); },
  });
  assert.equal(res.status, 429);
  const retryAfter = Number(res.headers.get('retry-after'));
  assert.ok(retryAfter >= 50 && retryAfter <= 60, `Expected Retry-After in [50, 60], got ${retryAfter}`);
});

// ---------------------------------------------------------------------------
// R2-T1-4: non-ok response body streams are cancelled safely (including
//          non-Promise and throwing cancel() mocks) in serveUserscript & loader
// ---------------------------------------------------------------------------
test('R2-T1-4: serveUserscript cancels non-ok asset response body safely (async, sync, throwing)', async () => {
  for (const mode of ['async', 'sync-undef', 'throws']) {
    let cancelCalls = 0;
    const env = {
      ASSETS: {
        async fetch() {
          return {
            ok: false,
            status: 404,
            body: {
              cancel() {
                cancelCalls += 1;
                if (mode === 'async') return Promise.resolve();
                if (mode === 'throws') throw new Error('mock cancel failure');
                return undefined;
              },
            },
          };
        },
      },
    };
    const res = await worker.fetch(new Request('https://ida.rhgrive.workers.dev/hex.user.js'), env, {});
    assert.equal(res.status, 503, `mode=${mode}`);
    assert.equal(cancelCalls, 1, `mode=${mode} must cancel non-ok asset body exactly once`);
  }
});

test('R2-T1-4: js/userscript/loader.js cancels response.body in try/catch on non-200 status', () => {
  const loaderSrc = fs.readFileSync(path.join(ROOT, 'js/userscript/loader.js'), 'utf8');
  const non200Blocks = [...loaderSrc.matchAll(/if \(response\.status !== 200\)\s*\{([\s\S]*?throw (?:err|new Error\([^;]+\));\s*)\}/g)];
  assert.equal(non200Blocks.length, 2, 'Expected both fetchJson and fetchBytes to guard non-200 status');
  for (const [, body] of non200Blocks) {
    assert.match(body, /try\s*\{\s*await response\.body\?\.cancel\?\.\(\);\s*\}\s*catch\s*\{\s*\}/);
    assert.doesNotMatch(body, /\.cancel\?\.\(\)\.catch/, 'Must not chain .catch() directly on cancel?.()');
  }
});
