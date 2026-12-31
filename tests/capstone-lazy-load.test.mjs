/** REG-CAPSTONE-LAZY-SCRIPT / REG-CAPSTONE-LAZY-PROBE: Capstone loads on the
 *  first disassembly only, once, and a failed load is explicit and retryable. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { App } from '../js/app.js';
import { CodeViewer } from '../js/viewer.js';
import { inlineImports, parseImports } from '../scripts/build-userscript.mjs';

const WORKER_URL = new URL('../js/worker.js', import.meta.url);

/** The shipped classic worker with a counted, optionally failing Capstone. */
function bootWorker({ failLoads = 0, failInits = 0, globals = {} } = {}) {
  const replies = new Map();
  const seen = { loads: 0, inits: 0, options: null };
  const ctx = vm.createContext({
    URL, TextDecoder, TextEncoder, console, setTimeout, clearTimeout,
    location: { href: WORKER_URL.href },
    postMessage(message) { if (message?.t === 'ok' || message?.t === 'err') replies.set(message.id, message); },
    importScripts(...paths) {
      for (const path of paths) {
        if (path !== '../capstone.js') {
          vm.runInContext(readFileSync(new URL(path, WORKER_URL), 'utf8'), ctx, { filename: path });
          continue;
        }
        seen.loads += 1;
        if (seen.loads <= failLoads) throw new Error('NetworkError: capstone.js');
        ctx.MCapstone = async (options) => {
          seen.inits += 1;
          seen.options = options;
          if (seen.inits <= failInits) throw new Error('NetworkError: capstone.wasm');
          return { _malloc: () => 8, _free() {}, ccall: () => 0, getValue: () => 1 };
        };
      }
    },
    ...globals,
  });
  ctx.self = ctx;
  ctx.importScripts('./worker.js');
  let id = 0;
  async function request(t, data = {}) {
    id += 1;
    const mine = id;
    await ctx.onmessage({ data: { t, id: mine, epoch: 1, ...data } });
    return replies.get(mine);
  }
  return { seen, request };
}

const openFile = (worker) => worker.request('open', { file: new Blob(['plain bytes, not an executable']) });

test('the worker opens files and serves hex rows without loading Capstone', async () => {
  const worker = bootWorker({ failLoads: Infinity });
  assert.equal((await openFile(worker)).t, 'ok');
  assert.equal((await worker.request('chunk', { regionId: 'raw', chunk: 0 })).t, 'ok');
  assert.equal(worker.seen.loads, 0);
});

test('concurrent first requests share one load and one engine', async () => {
  const worker = bootWorker();
  await openFile(worker);
  const answers = await Promise.all([worker.request('probe'), worker.request('probe'), worker.request('probe')]);
  assert.deepEqual(answers.map((a) => a.t), ['ok', 'ok', 'ok']);
  await worker.request('probe');
  assert.deepEqual([worker.seen.loads, worker.seen.inits], [1, 1]);
});

test('a failed capstone.js or capstone.wasm load is reported, then retried', async () => {
  const worker = bootWorker({ failLoads: 1, failInits: 1 });
  await openFile(worker);
  for (const expectedLoads of [1, 2]) {
    const failed = await worker.request('probe');
    assert.equal(failed.t, 'err');
    assert.match(failed.error, /capstone\.js or capstone\.wasm failed to load/);
    assert.equal(worker.seen.loads, expectedLoads);
  }
  assert.equal((await worker.request('chunk', { regionId: 'raw', chunk: 0 })).t, 'ok', 'bytes stay readable');
  assert.equal((await worker.request('probe')).t, 'ok');
  assert.deepEqual([worker.seen.loads, worker.seen.inits], [2, 2], 'a loaded script is not fetched again');
});

test('the in-memory engine bytes of the protected userscript reach the factory', async () => {
  const bytes = new ArrayBuffer(8);
  const worker = bootWorker({ globals: { __HEX_CAPSTONE_WASM__: bytes } });
  await openFile(worker);
  await worker.request('probe');
  assert.equal(worker.seen.options.wasmBinary, bytes);

  const web = bootWorker();
  await openFile(web);
  await web.request('probe');
  assert.equal('wasmBinary' in web.seen.options, false, 'the web build must keep loading capstone.wasm by URL');
});

test('the userscript inliner still finds and inlines the deferred script', () => {
  const path = 'js/worker-legacy.js';
  const source = readFileSync(new URL('../js/worker-legacy.js', import.meta.url), 'utf8');
  assert.ok(parseImports(source, path).includes('capstone.js'));
  const files = new Map([[path, source]]);
  for (const dep of parseImports(source, path)) files.set(dep, dep === 'capstone.js' ? 'var MCapstone = "inlined";' : '');
  const out = inlineImports(path, files);
  assert.match(out, /function loadCapstoneFactory\(\) \{[\s\S]*?var MCapstone = "inlined";[\s\S]*?return MCapstone;/);
});

function makeApp(probe, preferredMode) {
  const state = {};
  const app = Object.create(App.prototype);
  Object.assign(app, {
    preferredMode,
    probes: 0,
    store: { get: (k) => state[k], set: (patch) => Object.assign(state, patch) },
    viewer: { setMode() {} },
    navigation: { reset() {} },
    pickDefaultRegion: () => null,
    selectRegion() {},
    updateModeUI() {},
    updateChrome() {},
    syncSymbolsStore() {},
    scheduleDeltaSave() {},
    _renderIntegrityBanner() {},
  });
  app.backend = { gen: 1, probe: () => { app.probes += 1; return probe(app.probes); } };
  app.open = () => app.applySlice(-1, { slices: [], capability: { canDisassemble: true, architecture: 'arm64' } });
  return app;
}

/** Just enough DOM for alertDialog(). */
function withDom(run) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const savedFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = () => 0;
  const texts = [];
  const node = (text) => {
    if (typeof text === 'string') texts.push(text);
    return new Proxy(function stub() {}, {
      get: (target, key) => (key in target && key !== 'name' && key !== 'length' ? target[key]
        : key === Symbol.iterator ? [][Symbol.iterator].bind([]) : key === Symbol.toPrimitive ? () => '' : node()),
      set: (target, key, value) => { if (key === 'textContent') texts.push(String(value)); target[key] = value; return true; },
      apply: () => node(),
    });
  };
  Object.defineProperty(globalThis, 'document', { value: node(), configurable: true, writable: true });
  return Promise.resolve(run(texts)).finally(() => {
    if (savedFrame) globalThis.requestAnimationFrame = savedFrame;
    else delete globalThis.requestAnimationFrame;
    if (saved) Object.defineProperty(globalThis, 'document', saved);
    else delete globalThis.document;
  });
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('hex view never starts the engine; the first switch to assembly does, once', async () => {
  const app = makeApp(async () => ({ ok: true }), 'hex');
  app.open();
  assert.equal(app.probes, 0);
  app.setMode('hex');
  assert.equal(app.probes, 0);
  app.setMode('asm');
  app.setMode('asm');
  await settle();
  assert.equal(app.probes, 1);
  assert.equal(app.store.get('displayMode'), 'asm');
});

test('assembly view still probes on open, and a failure falls back to hex until retried', () => withDom(async (texts) => {
  const app = makeApp(async (n) => { if (n === 1) throw new Error('capstone load failed'); }, 'asm');
  app.open();
  assert.equal(app.probes, 1);
  await settle();
  assert.equal(app.store.get('displayMode'), 'hex');
  assert.equal(app.store.get('canDisassemble'), false);
  assert.ok(texts.some((text) => /解析エンジンが停止しました|Analysis engine stopped/.test(text)), 'the failure must be shown');
  app.setMode('asm');
  await settle();
  assert.equal(app.probes, 2);
  assert.equal(app.store.get('displayMode'), 'asm');
  assert.equal(app.store.get('canDisassemble'), true);
}));

test('a failure for a replaced file changes nothing', async () => {
  let fail;
  const app = makeApp(() => new Promise((_, reject) => { fail = reject; }), 'asm');
  app.open();
  app.backend.gen = 2;
  fail(new Error('late'));
  await settle();
  assert.equal(app.store.get('displayMode'), 'asm');
  assert.equal(app.store.get('canDisassemble'), true);
});

test('REG-CAPSTONE-REGION-RETRY: switching regions in hex view after a failed probe must not disable assembly on retry', () => withDom(async () => {
  const app = makeApp(async (n) => { if (n === 1) throw new Error('capstone load failed'); }, 'asm');
  app.open();
  await settle();
  assert.equal(app.store.get('displayMode'), 'hex');
  app.backend.dropQueued = () => {};
  app.viewer.setRegion = (region) => { app.viewer.region = region; };
  const selected = { id: 'next', size: 64n };
  App.prototype.selectRegion.call(app, selected, { silent: true });
  let requested = false;
  app.viewer.setMode = (mode) => {
    app.viewer.mode = mode;
    requested = CodeViewer.prototype.wantAsm.call(app.viewer);
  };
  app.setMode('asm');
  await settle();
  assert.equal(app.probes, 2);
  assert.equal(requested, true, 'the viewer must receive a disassemblable region before setMode');
}));

test('REG-OPEN-PARTICIPANT: late request cancellation restores committed bytes and epoch', async () => {
  const worker = bootWorker();
  await openFile(worker);
  const staged = await worker.request('open', { file:new Blob(['abandoned']), epoch:2, transactional:true });
  assert.equal(staged.t, 'ok');
  await worker.request('cancel', { epoch:2, requestId:staged.id + 10 });
  assert.equal((await worker.request('chunk', { epoch:2, regionId:'raw', chunk:0 })).t, 'ok');
  await worker.request('cancel', { epoch:2, requestId:staged.id });
  await worker.request('cancel', { epoch:2, openOutcome:'commit' });
  const restored = await worker.request('chunk', { regionId:'raw', chunk:0 });
  assert.equal(restored.t, 'ok');
  assert.equal(new TextDecoder().decode(restored.result.bytes), 'plain bytes, not an executable');
});

test('REG-DECODE-DIAGNOSTIC: failed legacy decoder startup preserves the cause and releases its handle', async () => {
  const freed = [];
  const worker = bootWorker({ globals:{ MCapstone:async () => ({
    _malloc:() => 8, _free:p => freed.push(p), getValue:() => 1,
    ccall(name) {
      if (name === 'cs_option') throw new Error('invalid decoder option');
      if (name === 'cs_close') freed.push('close');
      return 0;
    },
  }) } });
  await openFile(worker);
  const result = await worker.request('probe');
  assert.equal(result.t, 'err');
  assert.match(result.error, /invalid decoder option/);
  assert.deepEqual(freed, ['close', 8]);
});

test('REG-LATE-OPEN-CANCEL: epoch 2 cannot restore a snapshot during epoch 3 IO', async () => {
  const worker = bootWorker();
  await worker.request('open', { file:new Blob(['committed']) });
  const staged = await worker.request('open', { epoch:2, transactional:true, file:new Blob(['staged']) });
  const started = Promise.withResolvers(), gate = Promise.withResolvers();
  const bytes = new TextEncoder().encode('third-file-bytes');
  const file = { size:bytes.length, slice:() => ({ arrayBuffer() { started.resolve(); return gate.promise; } }) };
  const third = worker.request('open', { epoch:3, transactional:true, file });
  await started.promise;
  await worker.request('cancel', { epoch:2, requestId:staged.id });
  gate.resolve(bytes.buffer);
  const reply = await third;
  assert.equal(reply.result.size, 16n);
  const chunk = await worker.request('chunk', { epoch:3, regionId:'raw', chunk:0 });
  assert.deepEqual(Array.from(chunk.result.bytes), Array.from(bytes));
  await worker.request('cancel', { epoch:3, openOutcome:'rollback', openRequestId:reply.id });
  const prior = await worker.request('chunk', { regionId:'raw', chunk:0 });
  assert.equal(new TextDecoder().decode(prior.result.bytes), 'committed');
});
