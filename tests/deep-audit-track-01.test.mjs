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
  manifest: Object.freeze({ buildId: 'track1-audit-test-build', assetPath: '/.runtime/runtime.test.bin', byteLength: 16 }),
  signingKey: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
});`)};
const privilegedAssets = ${JSON.stringify(`export const PRIVILEGED_BUILD = Object.freeze({
  buildId: 'track1-audit-test-build',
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
  if (specifier.endsWith('build-til-hub.mjs')) {
    return { url: 'data:text/javascript,export async function buildTilHub() {}', shortCircuit: true };
  }
  if (specifier.endsWith('.runtime-build/privileged-assets.js')) {
    return { url: 'data:text/javascript,' + encodeURIComponent(privilegedAssets), shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`));

const { default: worker } = await import('../worker-entry.js');
const { RUNTIME_BUILD } = await import('../.runtime-build/runtime-secrets.js');
const { decodeBase64URL, signRuntimeSession } = await import('../js/userscript/runtime-security.js');
const { readTextBounded, AuthError } = await import('../js/auth/server/primitives.js');
const { createAuthTransport } = await import('../js/auth/transport.js');
const {
  CLASSIC_ENTRIES,
  OPTIONAL_BUNDLED_CLASSIC_ENTRIES,
  MODULE_WORKER_ENTRIES,
  bundle,
} = await import('../scripts/build-userscript.mjs');

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// N1-1: All production worker URLs referenced via import.meta.url are registered
//       and bundle cleanly through assertStandardGraph
// ---------------------------------------------------------------------------
test('N1-1: every js/ worker referenced via new URL(..., import.meta.url) is registered in build-userscript.mjs', () => {
  const registered = new Set([
    ...CLASSIC_ENTRIES,
    ...OPTIONAL_BUNDLED_CLASSIC_ENTRIES,
    ...MODULE_WORKER_ENTRIES,
  ]);
  const jsRoot = path.join(ROOT, 'js');
  const urlImportMetaRe = /new\s+URL\s*\(\s*['"](\.[^'"]+\.js)['"]\s*,\s*import\.meta\.url\s*\)/g;
  const discovered = [];

  for (const file of walkJsFiles(jsRoot)) {
    const relFile = path.relative(ROOT, file).split(path.sep).join('/');
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(urlImportMetaRe)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(relFile), match[1]));
      discovered.push({ from: relFile, target });
    }
  }

  assert.ok(discovered.length >= 12, `Expected >= 12 worker URL references in js/, found ${discovered.length}`);
  const missing = discovered.filter(({ target }) => !registered.has(target));
  assert.deepEqual(
    missing,
    [],
    `Unregistered import.meta.url worker entries: ${JSON.stringify(missing)}`,
  );

  for (const required of [
    'js/platform/engine-worker.js',
    'js/diff/worker.js',
    'js/il2cpp-worker.js',
    'js/ui/dyld-runtime-worker.js',
    'js/ui/function-search-worker.js',
    'js/symbolic/solver/tiered-worker-entry.js',
  ]) {
    assert.ok(MODULE_WORKER_ENTRIES.includes(required), `MODULE_WORKER_ENTRIES must include ${required}`);
  }
});

test('N1-1: newly registered module workers bundle cleanly under standard graph policy', async () => {
  for (const entry of [
    'js/diff/worker.js',
    'js/il2cpp-worker.js',
    'js/ui/dyld-runtime-worker.js',
    'js/ui/function-search-worker.js',
    'js/symbolic/solver/tiered-worker-entry.js',
  ]) {
    const output = await bundle(entry, { format: 'esm', graph: 'standard' });
    assert.ok(Buffer.isBuffer(output) && output.byteLength > 0, `Expected non-empty ESM bundle for ${entry}`);
  }
});

test('Engine Worker IIFE and RPC client bundle without a Node module dependency', async () => {
  for (const entry of ['js/platform/engine-worker.js', 'js/platform/engine-worker-client.js']) {
    const output = await bundle(entry, {
      format: 'iife',
      graph: 'standard',
      stripInlineHexEngineWasm: true,
    });
    assert.ok(Buffer.isBuffer(output) && output.byteLength > 0, `Expected non-empty IIFE for ${entry}`);
  }
});

// ---------------------------------------------------------------------------
// N1-2: No untrusted workflow inputs interpolated directly inside run: blocks
// ---------------------------------------------------------------------------
test('N1-2: GitHub Actions workflows bind inputs via env: instead of interpolating directly in run:', () => {
  const workflowPaths = [
    '.github/workflows/stage2-release-validation.yml',
    '.github/workflows/battlecats-recomp-bench.yml',
    '.github/workflows/_phase-release-validation.yml',
  ];
  const dangerousExpr = /\$\{\{\s*(?:inputs\.|github\.event\.inputs\.)[^}]*\}\}/;

  for (const relPath of workflowPaths) {
    const lines = fs.readFileSync(path.join(ROOT, relPath), 'utf8').split('\n');
    let inRun = false;
    let runIndent = 0;
    const violations = [];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const stripped = line.trimStart();
      const indent = line.length - stripped.length;
      if (/^-?\s*run:\s*/.test(stripped)) {
        inRun = true;
        runIndent = indent;
        if (dangerousExpr.test(line)) violations.push(`${relPath}:${i + 1}: ${stripped}`);
      } else if (inRun) {
        if (stripped && !stripped.startsWith('#') && indent <= runIndent) {
          inRun = false;
        } else if (dangerousExpr.test(line)) {
          violations.push(`${relPath}:${i + 1}: ${stripped}`);
        }
      }
    }
    assert.deepEqual(violations, [], `Direct input interpolation in run: found: ${violations.join('; ')}`);
  }
});

// ---------------------------------------------------------------------------
// N1-3: /_runtime/:buildId error responses include CORS headers for ChatGPT
//       origins and cancel non-ok ASSETS.fetch bodies
// ---------------------------------------------------------------------------
test('N1-3: protectedRuntime error responses include CORS headers and cancel non-ok asset body', async () => {
  const origin = 'https://chatgpt.com';
  const workerOrigin = 'https://ida.rhgrive.workers.dev';
  const buildId = RUNTIME_BUILD.manifest.buildId;

  // 1. 400 invalid-runtime-path
  const r400 = await worker.fetch(new Request(`${workerOrigin}/_runtime/%ZZ`, { headers: { origin } }), {});
  assert.equal(r400.status, 400);
  assert.equal(r400.headers.get('access-control-allow-origin'), origin);
  assert.equal(r400.headers.get('vary'), 'Origin');

  // 2. 403 wrong-build
  const rWrongBuild = await worker.fetch(new Request(`${workerOrigin}/_runtime/000000000000000000000000`, { headers: { origin } }), {});
  assert.equal(rWrongBuild.status, 403);
  assert.equal(rWrongBuild.headers.get('access-control-allow-origin'), origin);
  assert.equal(rWrongBuild.headers.get('vary'), 'Origin');

  // 3. 403 invalid-or-expired-session
  const rBadSession = await worker.fetch(new Request(`${workerOrigin}/_runtime/${buildId}`, {
    headers: { origin, authorization: 'Bearer invalid.token' },
  }), {});
  assert.equal(rBadSession.status, 403);
  assert.equal(rBadSession.headers.get('access-control-allow-origin'), origin);
  assert.equal(rBadSession.headers.get('vary'), 'Origin');

  // Valid signed session for downstream checks
  const validToken = await signRuntimeSession(
    { v: 1, sid: 'session-id-1234', bid: buildId, rid: 'request-id-1234', exp: Math.floor(Date.now() / 1000) + 120 },
    decodeBase64URL(RUNTIME_BUILD.signingKey),
  );

  // 4a. 503 runtime-unavailable when RUNTIME_BOOTSTRAP binding is missing
  const rNoBinding = await worker.fetch(new Request(`${workerOrigin}/_runtime/${buildId}`, {
    headers: { origin, authorization: `Bearer ${validToken}` },
  }), {});
  assert.equal(rNoBinding.status, 503);
  assert.equal(rNoBinding.headers.get('access-control-allow-origin'), origin);
  assert.equal(rNoBinding.headers.get('vary'), 'Origin');

  const clientKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const clientPublicKey = await crypto.subtle.exportKey('jwk', clientKeys.publicKey);
  const rBootNoBinding = await worker.fetch(new Request(`${workerOrigin}/runtime/bootstrap`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      buildId,
      clientPublicKey,
      loaderVersion: '2.0.1',
      nonce: 'nonce-bootstrap-123456',
      requestId: 'req-bootstrap-no-binding',
      sessionIdentity: 'session-bootstrap-test',
    }),
  }), {});
  assert.equal(rBootNoBinding.status, 503);
  assert.equal(rBootNoBinding.headers.get('access-control-allow-origin'), origin);
  assert.equal(rBootNoBinding.headers.get('vary'), 'Origin');

  // 4b. 503 runtime-unavailable + body cancellation on non-ok ASSETS.fetch
  let cancelled503 = false;
  const env503 = {
    ASSETS: {
      async fetch() {
        return {
          ok: false,
          status: 500,
          body: { async cancel() { cancelled503 = true; } },
        };
      },
    },
    RUNTIME_BOOTSTRAP: {
      idFromName: () => 'id',
      get: () => ({ async consume() { return { ok: true }; }, async releaseConsume() {} }),
    },
  };
  const r503 = await worker.fetch(new Request(`${workerOrigin}/_runtime/${buildId}`, {
    headers: { origin, authorization: `Bearer ${validToken}` },
  }), env503);
  assert.equal(r503.status, 503);
  assert.equal(r503.headers.get('access-control-allow-origin'), origin);
  assert.equal(r503.headers.get('vary'), 'Origin');
  assert.equal(cancelled503, true, 'Non-ok ASSETS.fetch body must be cancelled before returning 503');

  // 5. 403 consume failure includes CORS
  const envReplay = {
    ASSETS: {
      async fetch() {
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({ start(c) { c.close(); } }),
        };
      },
    },
    RUNTIME_BOOTSTRAP: {
      idFromName: () => 'id',
      get: () => ({ async consume() { return { ok: false, reason: 'replayed-session' }; } }),
    },
  };
  const rReplay = await worker.fetch(new Request(`${workerOrigin}/_runtime/${buildId}`, {
    headers: { origin, authorization: `Bearer ${validToken}` },
  }), envReplay);
  assert.equal(rReplay.status, 403);
  assert.equal(rReplay.headers.get('access-control-allow-origin'), origin);
  assert.equal(rReplay.headers.get('vary'), 'Origin');
  assert.deepEqual(await rReplay.json(), { error: 'replayed-session' });
});

// ---------------------------------------------------------------------------
// N1-4: readTextBounded & boundedResponseText cancel response body on early
//       Content-Length rejection
// ---------------------------------------------------------------------------
test('N1-4: readTextBounded cancels response.body on oversized or malformed Content-Length', async () => {
  for (const contentLength of ['99999', 'not-a-number']) {
    let cancelled = false;
    const fakeResponse = {
      headers: new Headers({ 'content-length': contentLength }),
      body: { async cancel() { cancelled = true; } },
    };
    await assert.rejects(
      () => readTextBounded(fakeResponse, 1024),
      (err) => err instanceof AuthError && err.code === 'body-too-large' && err.status === 413,
    );
    assert.equal(cancelled, true, `Expected body.cancel() for content-length=${contentLength}`);
  }
});

test('N1-4: createAuthTransport cancels response.body on oversized Content-Length', async () => {
  let cancelled = false;
  const transport = createAuthTransport({
    apiOrigin: 'https://ida.rhgrive.workers.dev',
    fetchRef: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(1024 * 1024) }),
      body: { async cancel() { cancelled = true; } },
    }),
  });
  await assert.rejects(
    () => transport('/api/auth/me'),
    /HEX auth response too large/,
  );
  assert.equal(cancelled, true, 'Expected response.body.cancel() on oversized Content-Length');
});

// ---------------------------------------------------------------------------
// N1-5: Deterministic code-point sorting (no localeCompare) in cache-key & sigdb
// ---------------------------------------------------------------------------
test('N1-5: accuracy-partition-cache-key.mjs and import-rizin-sigdb.mjs do not use localeCompare', () => {
  for (const relPath of [
    'scripts/accuracy-partition-cache-key.mjs',
    'scripts/import-rizin-sigdb.mjs',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    assert.equal(src.includes('.localeCompare('), false, `${relPath} must not use locale-dependent localeCompare()`);
  }
});

// ---------------------------------------------------------------------------
// N1-6: Jev evaluation scripts classify non-JSON HTTP errors as http-status
//       and malformed 200 JSON as invalid-json (not network)
// ---------------------------------------------------------------------------
test('N1-6: evaluate-jev scripts read text before JSON.parse and classify http/invalid-json cleanly', () => {
  for (const relPath of [
    'scripts/evaluate-jev-compact-development.mjs',
    'scripts/evaluate-jev-recovery-selection.mjs',
  ]) {
    const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    assert.equal(src.includes('await response.json()'), false, `${relPath} must not call response.json() unconditionally`);
    assert.ok(src.includes('await response.text()'), `${relPath} must read response.text() first`);
    assert.ok(src.includes("'invalid-json'"), `${relPath} must classify malformed 200 JSON as invalid-json`);
    assert.ok(src.includes('!response.ok?`http-${status}`'), `${relPath} must classify non-2xx responses as http-\${status}`);
  }
});
