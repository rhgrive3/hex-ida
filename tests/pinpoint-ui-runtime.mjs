import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mock } from 'node:test';
import { __guardedAnalyzeForTests, pinpointWorkerStartup } from '../js/pinpoint.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPinpointWorkerClient, makePinpointAnalyzer, makePinpointAccessScanner } from '../js/ui/pinpoint-runtime.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const panels = fs.readFileSync(path.resolve(HERE, '../js/panels-base.js'), 'utf8');

// Production wiring must use the cancellable adapters, not recreate the legacy
// async wrappers that stripped AbortSignal/cancel ownership.
assert.match(panels, /makePinpointAnalyzer\(app, region, signal, undefined, \{ autoVerify \}\)/);
assert.match(panels, /buildWasmAnalysisInputs\(app, \{\s*autoWasm: true,[^}]*signal: runController\.signal/);
assert.match(panels, /makePinpointAccessScanner\(app, region, runController\.signal, true\)/);
assert.match(panels, /makePinpointAccessScanner\(app, region, signal\)/);
assert.match(panels, /makeAnalyzer\(app, region, runController\.signal, true\)/);
assert.match(panels, /signal: controller\.signal/);

const region = { id: 'text', vmAddr: 0x1000n, size: 0x4000n };
const app = {
  // The legacy fallback requires a proven 4-byte ARM64 stream (#5818); this
  // test exercises signal plumbing through analyzeFunctionCached, so the
  // fixture declares an ARM64 capability.
  store: { get: (key) => (key === 'canDisassemble' ? true : key === 'architecture' ? 'arm64' : { architecture: 'arm64', fixedInstructionSize: 4 }) },
  symbols: { gen: 1 },
  backend: {},
};

// The pinpoint timeout signal must reach the real function analyzer. Previously
// panels-base's (addr,end) adapter silently dropped the third options argument.
{
  const parent = new AbortController();
  const local = new AbortController();
  let seenSignal = null;
  let release;
  const analyze = (_backend, _region, _start, _end, _symbols, _progress, options) => {
    seenSignal = options.signal;
    return new Promise((resolve) => { release = () => resolve({ model: { ok: true } }); });
  };
  const wrapped = makePinpointAnalyzer(app, region, parent.signal, analyze);
  const pending = wrapped(0x1000n, 0x1100n, { signal: local.signal });
  await Promise.resolve();
  assert.ok(seenSignal, 'combined signal must reach analyzeFunctionCached');
  parent.abort('sheet-closed');
  assert.equal(seenSignal.aborted, true);
  assert.equal(seenSignal.reason, 'sheet-closed');
  release();
  const model = await pending;
  assert.equal(model.ok, true);
}

// Closing the sheet before a function analysis starts must reject without
// starting backend analysis at all.
{
  const parent = new AbortController();
  parent.abort('sheet-closed');
  let calls = 0;
  const wrapped = makePinpointAnalyzer(app, region, parent.signal, async () => {
    calls++;
    return { model: {} };
  });
  await assert.rejects(() => wrapped(0x1000n, 0x1100n), (error) =>
    error?.name === 'AbortError' && error?.code === 'ABORT_ERR');
  assert.equal(calls, 0);
}

// fieldAccessMany exposes a custom cancel method. An async adapter used to
// assimilate that promise and strip the method, leaving the worker alive after
// the 45s pinpoint timeout. The adapter must return the exact cancellable request.
{
  const parent = new AbortController();
  let cancelled = 0;
  let requested = null;
  let resolveRequest;
  const request = new Promise((resolve) => { resolveRequest = resolve; });
  request.cancel = () => { cancelled++; resolveRequest(new Map()); };
  request.requestId = 77;
  app.backend.fieldAccessMany = (regionId, offsets) => {
    requested = { regionId, offsets };
    return request;
  };
  const scan = makePinpointAccessScanner(app, region, parent.signal);
  const returned = scan([{ offset: 0x20n, size: 4 }]);
  assert.equal(returned, request, 'cancellable promise identity must be preserved');
  assert.equal(returned.requestId, 77);
  assert.deepEqual(requested, { regionId: 'text', offsets: [{ offset: 0x20n, size: 4 }] });
  parent.abort('sheet-closed');
  await returned;
  assert.equal(cancelled, 1, 'sheet close must cancel the owned worker request');
}

// The pinpoint-local timeout signal must cancel the worker even without a sheet
// parent signal. This pins the exact path used by batchedScanAccess().
{
  const local = new AbortController();
  let cancelled = 0;
  let resolveRequest;
  const request = new Promise((resolve) => { resolveRequest = resolve; });
  request.cancel = () => { cancelled++; resolveRequest(new Map()); };
  app.backend.fieldAccessMany = () => request;
  const scan = makePinpointAccessScanner(app, region);
  const returned = scan([{ offset: 0x30n, size: 8 }], { signal: local.signal });
  local.abort('pinpoint-access-timeout');
  await returned;
  assert.equal(cancelled, 1, 'pinpoint timeout must reach fieldAccessMany.cancel');
}

// Sheet close and the local pinpoint timeout can race on iOS. Both signals own
// the same request, but physical worker cancellation must remain idempotent.
{
  const parent = new AbortController();
  const local = new AbortController();
  let cancelled = 0;
  let resolveRequest;
  const request = new Promise((resolve) => { resolveRequest = resolve; });
  request.cancel = () => { cancelled++; resolveRequest(new Map()); };
  app.backend.fieldAccessMany = () => request;
  const scan = makePinpointAccessScanner(app, region, parent.signal);
  const returned = scan([{ offset: 0x40n, size: 4 }], { signal: local.signal });
  parent.abort('sheet-closed');
  local.abort('pinpoint-access-timeout');
  await returned;
  assert.equal(cancelled, 1, 'racing cancellation sources must cancel the worker once');
}

// REG-PINPOINT-COLD-START (#10138): the first method must not time out
// before the worker has even loaded. Exercise the production overview adapter.
assert.match(panels, /pinpointWorkerStartup\.set\(analyze, analyze\.prepareWorker\)/);
{
  const workers = [];
  class ColdWorker {
    constructor() { this.sent = []; this.killed = 0; workers.push(this); }
    postMessage(data) {
      this.sent.push(data);
      this.onmessage({ data: { id:data.id, ok:true, result:{ model:{ ok:true } } } });
    }
    ready() { this.onmessage({ data: { type:'pinpoint-ready' } }); }
    terminate() { this.killed++; }
  }
  const workerApp = { ...app, backend: { fetchChunk() { throw new Error('rows already present'); } } };
  const make = (signal, analyze) => makePinpointAnalyzer(workerApp, region, signal, analyze,
    { WorkerCtor:ColdWorker, idleTimeoutMs:0 });
  const adapter = make(null);
  let ready = false;
  const startupSignal = new AbortController().signal;
  const pending = adapter.prepareWorker(0x1000n, 0x1100n, { signal:startupSignal }).then(() => { ready = true; });
  await Promise.resolve();
  assert.equal(ready, false);
  assert.equal(workers.length, 1);
  workers[0].ready();
  await pending;
  assert.equal(getEventListeners(startupSignal, 'abort').length, 0, 'remove the startup abort handler on ready');
  assert.equal(workers[0].sent.length, 0);
  assert.equal((await adapter(0x1000n, 0x1100n, { rows:[] })).ok, true);
  assert.equal(workers[0].sent.length, 1);
  adapter.dispose();
  assert.equal(workers[0].killed, 1);

  const parent = new AbortController();
  const cancelled = make(parent.signal);
  const wait = cancelled.prepareWorker();
  parent.abort('sheet-closed');
  await assert.rejects(wait, (error) => error?.name === 'AbortError' && error.reason === 'sheet-closed');
  workers[1].ready();
  assert.equal(workers[1].killed, 1);
  cancelled.dispose();

  const fallback = make(null, async () => ({ model: { source: 'local' } }));
  const unavailable = fallback.prepareWorker();
  workers[2].onerror({ message:'CSP denied worker startup' });
  await unavailable;
  assert.equal((await fallback(0x1000n, 0x1100n)).source, 'local');
  assert.equal(workers.length, 3);
  fallback.dispose();

  const other = makePinpointAnalyzer({ ...workerApp, store:new Map([['canDisassemble', true], ['architecture', 'x86_64']]) },
    region, null, undefined, { WorkerCtor:ColdWorker });
  await other.prepareWorker?.();
  assert.equal(workers.length, 3);
  other.dispose();

  const lazy = make(null);
  pinpointWorkerStartup.set(lazy, lazy.prepareWorker);
  const guarded = __guardedAnalyzeForTests(lazy, { perFunctionBudgetMs:1500 });
  assert.equal(workers.length, 3, 'no worker until an analysis is requested');
  mock.timers.enable({ apis:['setTimeout'] });
  try {
    const first = guarded(0x1000n, 0x1100n, { rows:[] });
    mock.timers.tick(1600);
    assert.equal(workers[3].sent.length, 0);
    workers[3].ready();
    assert.equal((await first).ok, true);
    lazy.dispose();

    const hung = make(null, async () => ({ model: { source:'local' } }));
    const startup = hung.prepareWorker();
    mock.timers.tick(29999);
    assert.equal(workers[4].killed, 0);
    mock.timers.tick(1);
    await startup;
    assert.equal(workers[4].killed, 1);
    assert.equal((await hung(0x1000n, 0x1100n)).source, 'local');
    assert.equal(workers.length, 5);
    hung.dispose();
  } finally {
    mock.timers.reset();
  }
}


// REG-WORKER-DETACH: disposal and idle expiry remove all three listener types.
{
  const workers = [];
  class Port extends EventTarget {
    stops = 0;
    constructor() { super(); workers.push(this); }
    terminate() { this.stops++; }
    postMessage() {}
    ready() { this.dispatchEvent(new MessageEvent('message', { data:{ type:'pinpoint-ready' } })); }
  }
  mock.timers.enable({ apis:['setTimeout'] });
  try {
    const client = createPinpointWorkerClient({ WorkerCtor:Port, idleTimeoutMs:10 });
    const startup = client.prepare();
    workers[0].ready();
    await startup;
    mock.timers.tick(11);
    const first = client.run({ rows:[] });
    const second = client.run({ rows:[] });
    workers[1].ready();
    client.dispose();
    client.dispose();
    await assert.rejects(first, { name:'AbortError' });
    await assert.rejects(second, { name:'AbortError' });
    mock.timers.tick(60000);
    for (const worker of workers) {
      assert.equal(worker.stops, 1);
      for (const type of ['message','error','messageerror']) assert.equal(getEventListeners(worker, type).length, 0);
    }
  } finally { mock.timers.reset(); }
}
console.log('pinpoint-ui-runtime: PASS');
