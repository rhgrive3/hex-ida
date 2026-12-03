import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = realpathSync(process.env.HEX_ACCEPTANCE_ROOT ?? fileURLToPath(new URL('../../../', import.meta.url)));
const workerEntry = 'js/platform/engine-worker.js';
const parentUrl = 'https://chatgpt.com/__hex_engine_worker_acceptance__';
const nonce = 'hex-engine-worker-acceptance';

async function protectedBuild() {
  assert.ok(existsSync(join(root, workerEntry)), 'Engine Worker source is absent from the selected checkout');
  return import(pathToFileURL(join(root, 'scripts/build-userscript.mjs')));
}

async function exerciseWorker() {
  const virtualUrl = new URL('https://ida.rhgrive.workers.dev/embed/chatgpt');
  const host = { href: virtualUrl.href, origin: virtualUrl.origin, pathname: virtualUrl.pathname, search: virtualUrl.search };
  globalThis.__HEX_RUNTIME_HOST_HREF__ = host.href;
  globalThis.__HEX_RUNTIME_HOST_ORIGIN__ = host.origin;
  globalThis.__HEX_RUNTIME_HOST_PATHNAME__ = host.pathname;
  globalThis.__HEX_RUNTIME_HOST_SEARCH__ = host.search;
  globalThis.__HEX_RUNTIME_HOST_LOCATION__ = host;
  const runtime = installProtectedWorkers();
  const client = createEngineClient();
  try {
    const pong = await client.call('ping', { echo: 'protected' });
    const loaded = await client.loadBinary('retained', Uint8Array.of(1, 2, 3), { retainForRespawn: true });
    const before = client.generation;
    const controller = new AbortController();
    const pending = client.call('work.loop', { steps: 10_000_000 }, {
      signal: controller.signal,
      nonInterruptible: true,
    });
    for (let turn = 0; turn < 20 && client.pendingCount === 0; turn += 1) {
      await Promise.resolve();
    }
    const dispatched = client.pendingCount === 1;
    controller.abort('function-changed');
    const cancelled = await pending;
    const recovered = await client.call('ping', { echo: 'recovered' });
    const released = await client.releaseBinary('retained');
    const decompiled = await client.call('decompile', {
      model: {
        arch: 'arm64',
        instructions: [
          { address: 0x2000, word: 0x52800540 },
          { address: 0x2004, word: 0xd65f03c0 },
        ],
      },
      opts: { name: 'ret42' },
    });
    return {
      protectedBlob: runtime.workers.get('js/platform/engine-worker.js')?.startsWith('blob:'),
      pong: pong.value,
      loaded: loaded.value?.byteLength,
      dispatched,
      abortCode: cancelled.error?.code,
      abortReason: cancelled.error?.reason,
      respawned: client.generation > before && client.respawnCount === 1,
      recovered: recovered.value,
      released: released.value?.released,
      engine: decompiled.value?.engine,
      pseudocode: decompiled.value?.pseudocode,
      pending: client.pendingCount,
    };
  } finally {
    await client.dispose();
    runtime.cleanup();
  }
}

test('the Engine Worker bundles with the protected browser build', async () => {
  const { bundle } = await protectedBuild();
  const worker = await bundle(workerEntry, { format: 'esm', graph: 'standard', stripInlineHexEngineWasm: true });
  assert.ok(worker.length > 0);
});

test('protected Engine Worker starts with embedded WASM and recovers from an in-flight abort', { timeout: 45_000 }, async () => {
  const { MODULE_WORKER_ENTRIES, boundGraphSourcePlugin } = await protectedBuild();
  assert.ok(MODULE_WORKER_ENTRIES.includes(workerEntry), 'the protected userscript asset build omits Engine Worker');
  assert.ok(existsSync(join(root, '.runtime-build/embedded-assets.js')), 'build the selected checkout with npm run userscript:build before this browser check');
  const { PROTECTED_WORKER_ASSETS } = await import(pathToFileURL(join(root, '.runtime-build/embedded-assets.js')));
  assert.ok(PROTECTED_WORKER_ASSETS.modules[workerEntry], 'the generated protected assets omit Engine Worker');
  const { plugin } = boundGraphSourcePlugin({ rootDir: root, rewriteImportMeta: true });
  const bundled = await build({
    absWorkingDir: root,
    stdin: {
      contents: `import { installProtectedWorkers } from './js/userscript/protected-workers.js';
import { createEngineClient } from './js/platform/engine-worker-client.js';
(${exerciseWorker.toString()})().then(
  result => parent.postMessage({ kind: 'hex-engine-worker-acceptance', result }, 'https://chatgpt.com'),
  error => parent.postMessage({ kind: 'hex-engine-worker-acceptance', error: String(error) }, 'https://chatgpt.com'),
);`,
      resolveDir: root,
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'safari17.4',
    plugins: [plugin],
    write: false,
  });
  const script = bundled.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const browser = await chromium.launch({
    ...(process.env.HEX_ACCEPTANCE_CHROMIUM ? { executablePath: process.env.HEX_ACCEPTANCE_CHROMIUM } : {}),
  });
  try {
    const page = await browser.newPage();
    const networkWorkerRequests = [];
    await page.route('**/*', async (route) => {
      const url = route.request().url();
      if (url === parentUrl) {
        await route.fulfill({
          contentType: 'text/html',
          headers: { 'content-security-policy': `default-src 'self'; script-src 'nonce-${nonce}' 'self' blob: 'wasm-unsafe-eval'; worker-src 'self' blob:` },
          body: '<!doctype html><title>Protected Engine Worker acceptance</title>',
        });
      } else {
        const path = new URL(url).pathname;
        if (path.endsWith(workerEntry) || path.endsWith('.wasm')) networkWorkerRequests.push(url);
        await route.abort();
      }
    });
    await page.goto(parentUrl);
    await page.evaluate(({ script, nonce }) => {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts allow-downloads');
      addEventListener('message', (event) => {
        if (event.source !== frame.contentWindow || event.data?.kind !== 'hex-engine-worker-acceptance') return;
        globalThis.__engineWorkerAcceptance = { ...event.data, origin: event.origin };
      });
      frame.srcdoc = `<script nonce="${nonce}" type="module">${script}<\/script>`;
      document.body.append(frame);
    }, { script, nonce });
    const response = await (await page.waitForFunction(() => globalThis.__engineWorkerAcceptance)).jsonValue();
    assert.equal(response.origin, 'null', 'protected iframe must have an opaque origin');
    assert.equal(response.error, undefined, response.error);
    assert.deepEqual(networkWorkerRequests, [], 'worker and WASM must come from the protected bundle');
    const { pseudocode, ...result } = response.result;
    assert.deepEqual(result, {
      protectedBlob: true,
      pong: { pong: true, echo: 'protected' },
      loaded: 3,
      dispatched: true,
      abortCode: 'aborted',
      abortReason: 'function-changed',
      respawned: true,
      recovered: { pong: true, echo: 'recovered' },
      released: true,
      engine: 'wasm',
      pending: 0,
    });
    assert.match(pseudocode, /return 42;/);
  } finally {
    await browser.close();
  }
});
