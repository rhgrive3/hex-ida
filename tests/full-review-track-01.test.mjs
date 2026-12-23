import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProductionDeploy } from '../scripts/deploy-production.mjs';
import { loadChildModule } from '../js/auth/extension-loader.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function runWorkerVmScript(scriptBody) {
  const result = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--input-type=module', '-e', scriptBody],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
  assert.equal(
    result.status,
    0,
    `worker VM subprocess failed:\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
  );
}

test('T1-1 / T1-2: runProductionDeploy opt-in prebuild, esbuild entrypoint bundling, and build.command stripping', () => {
  const calls = [];
  let bundledOptions = null;
  let capturedHandoffConfig = null;
  let capturedHandoffEntry = null;

  const tmpRoot = fs.mkdtempSync(resolve(os.tmpdir(), 'hex-track01-deploy-'));
  const snapDir = resolve(tmpRoot, 'snapshots');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.mkdirSync(resolve(tmpRoot, 'dist'), { recursive: true });
  fs.writeFileSync(resolve(tmpRoot, 'dist', 'index.html'), '<html></html>');
  fs.writeFileSync(resolve(tmpRoot, 'worker-entry.js'), 'export default { fetch() { return new Response("orig"); } };\n');
  const tmpConfig = resolve(tmpRoot, 'wrangler.jsonc');
  fs.writeFileSync(tmpConfig, fs.readFileSync(resolve(repoRoot, 'wrangler.jsonc'), 'utf8'));

  let status;
  try {
    status = runProductionDeploy({
      configPath: tmpConfig,
      snapshotDirectory: snapDir,
      prebuild: true,
      bundleEntrypoint: true,
      stripBuildCommand: true,
      esbuildImpl(options) {
        bundledOptions = options;
        return {
          outputFiles: [
            { contents: Buffer.from('export default { async fetch() { return new Response("bundled"); } };\n', 'utf8') },
          ],
        };
      },
      run(command, args, options) {
        calls.push({ command, args, options });
        if (args[0]?.endsWith('wrangler.js')) {
          const dirFd = options.stdio[3];
          capturedHandoffConfig = fs.readFileSync(`/proc/self/fd/${dirFd}/wrangler.jsonc`, 'utf8');
          capturedHandoffEntry = fs.readFileSync(`/proc/self/fd/${dirFd}/worker-entry.js`, 'utf8');
        }
        return { status: 0 };
      },
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  assert.equal(status, 0);
  // Prebuild (userscript + deployment-identity) -> validator -> wrangler deploy
  assert.equal(calls.length, 4);
  assert.match(calls[0].args[0], /scripts\/build-userscript\.mjs$/);
  assert.match(calls[1].args[0], /scripts\/write-deployment-identity\.mjs$/);
  assert.match(calls[2].args[0], /scripts\/validate-auth-config\.mjs$/);
  assert.match(calls[3].args[0], /node_modules\/wrangler\/bin\/wrangler\.js$/);

  // Entrypoint was bundled with esm + bundle:true + cloudflare:workers external
  assert.ok(bundledOptions, 'esbuildImpl must be invoked when bundleEntrypoint=true');
  assert.equal(bundledOptions.bundle, true);
  assert.equal(bundledOptions.format, 'esm');
  assert.deepEqual(bundledOptions.external, ['cloudflare:workers']);
  assert.match(capturedHandoffEntry, /return new Response\("bundled"\)/);

  // Handoff wrangler.jsonc stripped build.command while repo wrangler.jsonc retains it
  const parsedHandoff = JSON.parse(capturedHandoffConfig);
  assert.equal(parsedHandoff.build, undefined);
  const repoWrangler = JSON.parse(fs.readFileSync(resolve(repoRoot, 'wrangler.jsonc'), 'utf8'));
  assert.match(repoWrangler.build.command, /npm run userscript:build/);
});

test('T1-1: bundleEntrypoint fails closed when esbuild returns empty output', () => {
  const tmpRoot = fs.mkdtempSync(resolve(os.tmpdir(), 'hex-track01-empty-'));
  const snapDir = resolve(tmpRoot, 'snapshots');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.mkdirSync(resolve(tmpRoot, 'dist'), { recursive: true });
  fs.writeFileSync(resolve(tmpRoot, 'dist', 'index.html'), '<html></html>');
  fs.writeFileSync(resolve(tmpRoot, 'worker-entry.js'), 'export default {};\n');
  const tmpConfig = resolve(tmpRoot, 'wrangler.jsonc');
  fs.writeFileSync(tmpConfig, fs.readFileSync(resolve(repoRoot, 'wrangler.jsonc'), 'utf8'));
  try {
    assert.throws(
      () => runProductionDeploy({
        configPath: tmpConfig,
        snapshotDirectory: snapDir,
        bundleEntrypoint: true,
        esbuildImpl() {
          return { outputFiles: [] };
        },
        run() {
          return { status: 0 };
        },
      }),
      /produced no output/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('T1-H1: loadChildModule uses Blob URL script.src when no script[nonce] exists and revokes on all exit paths', async () => {
  const source = 'var HexPrivilegedChild={installChildExtension(){return "ok"}};';
  const hash = createHash('sha256').update(source).digest('hex');

  const createdBlobs = [];
  const revokedBlobs = [];
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    const id = `blob:https://hex.test/${createdBlobs.length + 1}`;
    createdBlobs.push({ id, blob });
    return id;
  };
  URL.revokeObjectURL = (url) => {
    revokedBlobs.push(url);
  };

  try {
    // 1. Success path without nonce -> uses script.src = blob:... (NOT textContent) and revokes
    {
      const fakeGlobal = {};
      let appendedScript = null;
      const fakeDocument = {
        querySelector: () => null,
        createElement: () => ({
          type: '',
          src: '',
          textContent: '',
          nonce: '',
          onerror: null,
          removed: false,
          remove() { this.removed = true; },
        }),
        head: {
          append(node) {
            appendedScript = node;
            const slotKey = Object.getOwnPropertyNames(fakeGlobal).find((k) => k.startsWith('__hexExtension_'));
            assert.ok(slotKey);
            fakeGlobal[slotKey]({ installChildExtension: () => 'installed-via-blob' });
          },
        },
      };
      const mod = await loadChildModule({ source, hash }, fakeDocument, fakeGlobal);
      assert.equal(mod.installChildExtension(), 'installed-via-blob');
      assert.equal(appendedScript.textContent, '', 'must not inject inline script.textContent when no nonce exists');
      assert.match(appendedScript.src, /^blob:https:\/\/hex\.test\//);
      assert.equal(appendedScript.removed, true);
      assert.equal(revokedBlobs.includes(appendedScript.src), true);
      assert.deepEqual(Object.getOwnPropertyNames(fakeGlobal), []);
    }

    // 2. onerror path without nonce -> revokes blob URL and rejects
    {
      const fakeGlobal = {};
      let appendedScript = null;
      const fakeDocument = {
        querySelector: () => null,
        createElement: () => ({
          type: '',
          src: '',
          textContent: '',
          onerror: null,
          remove() {},
        }),
        head: {
          append(node) {
            appendedScript = node;
            queueMicrotask(() => node.onerror());
          },
        },
      };
      await assert.rejects(
        () => loadChildModule({ source, hash }, fakeDocument, fakeGlobal),
        /blocked by browser policy/,
      );
      assert.equal(revokedBlobs.includes(appendedScript.src), true);
      assert.deepEqual(Object.getOwnPropertyNames(fakeGlobal), []);
    }

    // 3. append() throw path without nonce -> revokes blob URL and rejects
    {
      const fakeGlobal = {};
      let createdSrc = null;
      const fakeDocument = {
        querySelector: () => null,
        createElement: () => ({
          type: '',
          src: '',
          textContent: '',
          onerror: null,
          remove() {},
        }),
        head: {
          append(node) {
            createdSrc = node.src;
            throw new Error('DOM mount failed');
          },
        },
      };
      await assert.rejects(
        () => loadChildModule({ source, hash }, fakeDocument, fakeGlobal),
        /mount unavailable/,
      );
      assert.equal(revokedBlobs.includes(createdSrc), true);
      assert.deepEqual(Object.getOwnPropertyNames(fakeGlobal), []);
    }

    // 4. With script[nonce] present -> preserves inline nonce path (ChatGPT sandbox compatibility)
    {
      const fakeGlobal = {};
      let appendedScript = null;
      const fakeDocument = {
        querySelector: (sel) => (sel === 'script[nonce]' ? { nonce: 'chatgpt-nonce-123' } : null),
        createElement: () => ({
          type: '',
          src: '',
          textContent: '',
          nonce: '',
          onerror: null,
          remove() {},
        }),
        head: {
          append(node) {
            appendedScript = node;
            const slotKey = Object.getOwnPropertyNames(fakeGlobal).find((k) => k.startsWith('__hexExtension_'));
            fakeGlobal[slotKey]({ installChildExtension: () => 'installed-via-nonce' });
          },
        },
      };
      const mod = await loadChildModule({ source, hash }, fakeDocument, fakeGlobal);
      assert.equal(mod.installChildExtension(), 'installed-via-nonce');
      assert.equal(appendedScript.nonce, 'chatgpt-nonce-123');
      assert.equal(appendedScript.src, '');
      assert.ok(appendedScript.textContent.includes(source));
    }
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

test('T1-H2, T1-M1, T1-M2, T1-M3: worker-entry CORS, bootstrap error CORS, OpenJev token/quota hardening, and protectedRuntime stream cancel', () => {
  runWorkerVmScript(`
    import vm from 'node:vm';
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { webcrypto } from 'node:crypto';

    const root = new URL('./', 'file://' + process.cwd() + '/');
    const runtimeBuildId = 'a'.repeat(24);
    const privBuildId = runtimeBuildId + '.' + 'b'.repeat(24);
    const signingKey = Buffer.alloc(32, 7).toString('base64url');
    const contentKey = Buffer.alloc(32, 9).toString('base64url');
    const context = vm.createContext({
      fetch, Request, Response, Headers, URL, URLSearchParams, ReadableStream,
      TextEncoder, TextDecoder, AbortController, AbortSignal, AggregateError,
      crypto: webcrypto, console, setTimeout, clearTimeout, setInterval, clearInterval,
      atob, btoa, performance, structuredClone,
    });
    const cache = new Map();
    async function moduleFor(id) {
      if (cache.has(id)) return cache.get(id);
      let source;
      if (id === 'cloudflare:workers') source = 'export class DurableObject { constructor() {} }';
      else if (id.endsWith('/.runtime-build/runtime-secrets.js')) {
        source = 'export const RUNTIME_BUILD=' + JSON.stringify({
          manifest: {
            buildId: runtimeBuildId,
            assetPath: '/.runtime/runtime.' + runtimeBuildId + '.bin',
            byteLength: 16,
            privileged: { buildId: privBuildId },
          },
          contentKey,
          signingKey,
        }) + ';';
      } else if (id.endsWith('/.runtime-build/privileged-assets.js')) {
        source = 'export const PRIVILEGED_BUILD=' + JSON.stringify({
          buildId: privBuildId, parentSource: '/* p */', childSource: '/* c */', adminSource: '/* a */',
        }) + ';';
      } else {
        source = await readFile(new URL(id), 'utf8');
      }
      const mod = new vm.SourceTextModule(source, { context, identifier: id, initializeImportMeta(meta) { meta.url = id; } });
      cache.set(id, mod);
      return mod;
    }
    const entry = await moduleFor(new URL('worker-entry.js', root).href);
    await entry.link((specifier, referring) => moduleFor(specifier.startsWith('cloudflare:') ? specifier : new URL(specifier, referring.identifier).href));
    await entry.evaluate({ timeout: 10000 });

    const worker = entry.namespace.default;
    const { handleOpenJevSystemOne } = entry.namespace.__runtimeTest;
    const securityMod = await moduleFor(new URL('js/userscript/runtime-security.js', root).href);
    const { signRuntimeSession, decodeBase64URL } = securityMod.namespace;

    const WORKER_ORIGIN = 'https://hex.test';
    const CHATGPT = 'https://chatgpt.com';

    // T1-H2: /api/ai/capabilities OPTIONS & GET include GET in Access-Control-Allow-Methods
    {
      const preflight = await worker.fetch(new Request(WORKER_ORIGIN + '/api/ai/capabilities', {
        method: 'OPTIONS',
        headers: { origin: CHATGPT },
      }), {}, {});
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), CHATGPT);
      assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');

      const getRes = await worker.fetch(new Request(WORKER_ORIGIN + '/api/ai/capabilities', {
        method: 'GET',
        headers: { origin: CHATGPT },
      }), {}, {});
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('access-control-allow-origin'), CHATGPT);
      assert.equal(getRes.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
    }

    // T1-M1: /runtime/bootstrap error responses (400, 409 wrong-build, 413) carry CORS headers for ChatGPT origin
    {
      const res400 = await worker.fetch(new Request(WORKER_ORIGIN + '/runtime/bootstrap', {
        method: 'POST',
        headers: { origin: CHATGPT, 'content-type': 'application/json' },
        body: 'not-json',
      }), {}, {});
      assert.equal(res400.status, 400);
      assert.equal(res400.headers.get('access-control-allow-origin'), CHATGPT);

      const res409 = await worker.fetch(new Request(WORKER_ORIGIN + '/runtime/bootstrap', {
        method: 'POST',
        headers: { origin: CHATGPT, 'content-type': 'application/json' },
        body: JSON.stringify({
          nonce: 'n'.repeat(24),
          requestId: 'r'.repeat(18),
          sessionIdentity: 's'.repeat(18),
          loaderVersion: '2.0.1',
          buildId: 'c'.repeat(24),
          clientPublicKey: { kty: 'EC', crv: 'P-256', x: 'x'.repeat(32), y: 'y'.repeat(32) },
        }),
      }), {}, {});
      assert.equal(res409.status, 409);
      assert.equal(res409.headers.get('access-control-allow-origin'), CHATGPT);
      assert.equal((await res409.json()).error, 'wrong-build');

      const res413 = await worker.fetch(new Request(WORKER_ORIGIN + '/runtime/bootstrap', {
        method: 'POST',
        headers: { origin: CHATGPT, 'content-type': 'application/json', 'content-length': String(32 * 1024) },
        body: '{}',
      }), {}, {});
      assert.equal(res413.status, 413);
      assert.equal(res413.headers.get('access-control-allow-origin'), CHATGPT);
    }

    // T1-M2: OpenJev strict Bearer validation & AI_QUOTA rate limit
    {
      const shortToken = await handleOpenJevSystemOne(new Request(WORKER_ORIGIN + '/api/jev/systemone', {
        method: 'POST',
        headers: { origin: 'null', authorization: 'Bearer short123' },
        body: '{}',
      }), { fetchImpl: async () => { throw new Error('must not fetch'); } });
      assert.equal(shortToken.status, 401);
      assert.equal(shortToken.headers.get('access-control-allow-origin'), 'null');

      const tooLongToken = await handleOpenJevSystemOne(new Request(WORKER_ORIGIN + '/api/jev/systemone', {
        method: 'POST',
        headers: { origin: 'null', authorization: 'Bearer ' + 'a'.repeat(513) },
        body: '{}',
      }), { fetchImpl: async () => { throw new Error('must not fetch'); } });
      assert.equal(tooLongToken.status, 401);

      const released = [];
      let allowNext = true;
      const quotaEnv = {
        AI_QUOTA: {
          getByName(name) {
            assert.equal(name, 'openjev:ip:203.0.113.10');
            return {
              async acquire() {
                if (!allowNext) return { allowed: false, retryAfterSec: 7 };
                return { allowed: true, token: 'lease-1' };
              },
              async release(tok) { released.push(tok); },
            };
          },
        },
      };
      const okRes = await handleOpenJevSystemOne(new Request(WORKER_ORIGIN + '/api/jev/systemone', {
        method: 'POST',
        headers: { origin: 'null', 'cf-connecting-ip': '203.0.113.10', authorization: 'Bearer valid-openjev-token-1234' },
        body: '{"q":1}',
      }), {
        env: quotaEnv,
        fetchImpl: async () => new Response('{"ok":true}', { status: 200 }),
      });
      assert.equal(okRes.status, 200);

      const brokenQuotaRes = await handleOpenJevSystemOne(new Request(WORKER_ORIGIN + '/api/jev/systemone', {
        method: 'POST',
        headers: { origin: 'null', 'cf-connecting-ip': '203.0.113.10', authorization: 'Bearer valid-openjev-token-1234' },
        body: '{"q":1}',
      }), {
        env: { AI_QUOTA: { getByName() { return {}; } } },
        fetchImpl: async () => { throw new Error('must not fetch when quota stub is broken'); },
      });
      assert.equal(brokenQuotaRes.status, 503);
      assert.equal(brokenQuotaRes.headers.get('access-control-allow-origin'), 'null');
      assert.deepEqual(released, ['lease-1']);

      allowNext = false;
      const limitedRes = await handleOpenJevSystemOne(new Request(WORKER_ORIGIN + '/api/jev/systemone', {
        method: 'POST',
        headers: { origin: 'null', 'cf-connecting-ip': '203.0.113.10', authorization: 'Bearer valid-openjev-token-1234' },
        body: '{"q":2}',
      }), {
        env: quotaEnv,
        fetchImpl: async () => { throw new Error('must not fetch when rate limited'); },
      });
      assert.equal(limitedRes.status, 429);
      assert.equal(limitedRes.headers.get('retry-after'), '7');
      assert.equal(limitedRes.headers.get('access-control-allow-origin'), 'null');
      assert.equal((await limitedRes.json()).error.code, 'rate_limited');
    }

    // T1-M3: protectedRuntime checks consume() before ASSETS.fetch (no unconsumed fetch on replay)
    // and cancels non-ok ASSETS response bodies while releasing the consumed session.
    {
      let assetsFetched = 0;
      let bodyCancelled = false;
      let releasedCount = 0;
      let assetStatus = 200;
      const makeStream = () => new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(16)); },
        cancel() { bodyCancelled = true; },
      });
      const session = await signRuntimeSession(
        { v: 1, sid: 'session-12345678', bid: runtimeBuildId, rid: 'request-12345678', exp: Math.floor(Date.now() / 1000) + 120 },
        decodeBase64URL(signingKey),
      );
      const env = {
        ASSETS: {
          async fetch() {
            assetsFetched += 1;
            return new Response(makeStream(), { status: assetStatus });
          },
        },
        RUNTIME_BOOTSTRAP: {
          idFromName: () => 'id-1',
          get: () => ({
            async consume() {
              return { ok: false, reason: 'replayed-session' };
            },
            async releaseConsume() {
              releasedCount += 1;
              return { released: true };
            },
          }),
        },
      };
      const res = await worker.fetch(new Request(WORKER_ORIGIN + '/_runtime/' + runtimeBuildId, {
        method: 'GET',
        headers: { origin: CHATGPT, authorization: 'Bearer ' + session },
      }), env, {});
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'replayed-session');
      assert.equal(assetsFetched, 0, 'ASSETS.fetch must not be called when consume() rejects');

      // When consume() succeeds and ASSETS returns non-ok, cancel body and release session
      assetStatus = 503;
      env.RUNTIME_BOOTSTRAP.get = () => ({
        async consume() { return { ok: true }; },
        async releaseConsume() { releasedCount += 1; return { released: true }; },
      });
      const unavailable = await worker.fetch(new Request(WORKER_ORIGIN + '/_runtime/' + runtimeBuildId, {
        method: 'GET',
        headers: { origin: CHATGPT, authorization: 'Bearer ' + session },
      }), env, {});
      assert.equal(unavailable.status, 503);
      assert.equal(assetsFetched, 1);
      assert.equal(bodyCancelled, true, 'non-ok ASSETS response body must be cancelled');
      assert.equal(releasedCount, 1, 'consumed session must be released on non-ok ASSETS response');
    }
  `);
});

test('T1-M4: standalone loader uses __HEX_RUNTIME_ORIGIN__ dynamic host origin while keeping single captureRuntimeHostLocation()', async () => {
  const buildSource = await readFile(resolve(repoRoot, 'scripts/build-userscript.mjs'), 'utf8');
  const loaderSource = await readFile(resolve(repoRoot, 'js/userscript/loader.js'), 'utf8');

  assert.match(buildSource, /const publicLoader = loaderForOrigin\('__HEX_RUNTIME_ORIGIN__'\);/);
  assert.doesNotMatch(buildSource, /const publicLoader = loaderForOrigin\('https:\/\/ida\.rhgrive\.workers\.dev'\);/);
  assert.match(buildSource, /const template = metadata \+ loaderForOrigin\(ORIGIN_TOKEN\);/);

  const captureMatches = loaderSource.match(/captureRuntimeHostLocation\(\)/g) || [];
  assert.equal(captureMatches.length, 1, 'captureRuntimeHostLocation() must be called exactly once');
  const hostLocIdx = loaderSource.indexOf('const RUNTIME_HOST_LOCATION = captureRuntimeHostLocation();');
  const hexOriginIdx = loaderSource.indexOf("const HEX_ORIGIN = RAW_HEX_ORIGIN === '__HEX_RUNTIME_ORIGIN__' ? RUNTIME_HOST_LOCATION.origin : RAW_HEX_ORIGIN;");
  assert.ok(hostLocIdx >= 0 && hexOriginIdx > hostLocIdx, 'RUNTIME_HOST_LOCATION must be initialized before HEX_ORIGIN');
});

test('T1-L1: obsolete root .assetsignore is deleted', () => {
  assert.equal(fs.existsSync(resolve(repoRoot, '.assetsignore')), false);
});

test('T1-L2: final-head-admission.yml pins actions/checkout to full commit SHA', async () => {
  const workflow = await readFile(resolve(repoRoot, '.github/workflows/final-head-admission.yml'), 'utf8');
  assert.match(workflow, /uses:\s*actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1\s+#\s*v7\.0\.1/);
  assert.doesNotMatch(workflow, /uses:\s*actions\/checkout@v\d+/);
});
