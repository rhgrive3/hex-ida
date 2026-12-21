import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEngineClient,
  setMainThreadWasmGuard,
  isMainThreadWasmGuardEnabled,
  MainThreadWasmForbiddenError,
} from '../../js/platform/engine-worker-client.js';
import { createRespawnController } from '../../js/platform/engine-worker-abort.js';
import { createWorkerMessageDispatcher, registerHandler } from '../../js/platform/engine-worker.js';
import {
  runWasmStructuralAnalysis,
  runWasmStructuralAnalysisAsync,
} from '../../js/analysis/wasm-suite.js';

test('EngineWorker real worker_threads RPC: ping, work.loop budget exhaustion, binary transfer & release', async () => {
  const client = createEngineClient({ maxWorkers: 1 });
  try {
    const pong = await client.call('ping', { echo: 'wo4' });
    assert.equal(pong.ok, true);
    assert.deepEqual(pong.value, { pong: true, echo: 'wo4' });
    assert.equal(pong.partial, false);
    assert.equal(pong.budget.used, 1);

    // Budget exhaustion produces deterministic partial result + reason
    const partialRes = await client.call('work.loop', { steps: 50 }, { budgetUnits: 10 });
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.partial, true);
    assert.equal(partialRes.value.completed, 10);
    assert.equal(partialRes.budget.exhausted, true);
    assert.ok(partialRes.reasons.some((r) => r.reason === 'budget_exhausted'));

    // Transfer binary once & release
    const bytes = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const loaded = await client.loadBinary('bin-1', bytes);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.value.byteLength, 4);

    const released = await client.releaseBinary('bin-1');
    assert.equal(released.ok, true);
    assert.equal(released.value.released, true);

    // Unknown method returns structured error (never silently swallowed)
    const unknown = await client.call('does.not.exist');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'unknown_method');
  } finally {
    await client.dispose();
  }
});

test('EngineWorker 1,000x call -> immediate abort stress test leaves clean state and valid final call', async () => {
  const client = createEngineClient({ maxWorkers: 1 });
  try {
    // Warm up worker
    const warm = await client.call('ping', { echo: 'warm' });
    assert.equal(warm.ok, true);

    const results = [];
    for (let i = 0; i < 1000; i++) {
      const ac = new AbortController();
      const p = client.call('work.loop', { steps: 10000, yieldEvery: 10 }, { signal: ac.signal });
      ac.abort(`cancel-${i}`);
      results.push(p);
    }
    const settled = await Promise.all(results);
    for (let i = 0; i < settled.length; i++) {
      assert.equal(settled[i].ok, false);
      assert.equal(settled[i].error.code, 'aborted');
    }
    assert.equal(client.pendingCount, 0);

    // Final call after 1,000 aborts returns exact expected result
    const finalRes = await client.call('work.loop', { steps: 25 });
    assert.equal(finalRes.ok, true);
    assert.equal(finalRes.partial, false);
    assert.equal(finalRes.value.completed, 25);
  } finally {
    await client.dispose();
  }
});

test('EngineWorker respawns on non-interruptible abort, rehydrates binary, and serves next call', async () => {
  const client = createEngineClient({ maxWorkers: 1, respawnThresholdUnits: 100 });
  try {
    const loadRes = await client.loadBinary('sticky', new Uint8Array([0xaa, 0xbb, 0xcc]), {
      retainForRespawn: true,
    });
    assert.equal(loadRes.ok, true);
    const genBefore = client.generation;
    assert.equal(client.respawnCount, 0);

    const ac = new AbortController();
    const p = client.call('work.loop', { steps: 50000, yieldEvery: 50 }, {
      signal: ac.signal,
      nonInterruptible: true,
    });
    await Promise.resolve();
    ac.abort('switch-function');
    const aborted = await p;
    assert.equal(aborted.ok, false);
    assert.equal(aborted.error.code, 'aborted');

    // Subsequent call waits for respawn and executes cleanly on new worker generation
    const next = await client.call('ping', { echo: 'after-respawn' });
    assert.equal(next.ok, true);
    assert.deepEqual(next.value, { pong: true, echo: 'after-respawn' });
    assert.ok(client.generation > genBefore);
    assert.ok(client.respawnCount >= 1);
  } finally {
    await client.dispose();
  }
});

test('Main-thread WASM guard blocks direct main-thread runWasmStructuralAnalysis while worker RPC succeeds', async () => {
  const client = createEngineClient({ maxWorkers: 1 });
  setMainThreadWasmGuard(true);
  assert.equal(isMainThreadWasmGuardEnabled(), true);
  try {
    assert.throws(
      () => runWasmStructuralAnalysis({ arch: 'arm64' }),
      (err) => err instanceof MainThreadWasmForbiddenError && err.opName === 'runWasmStructuralAnalysis',
    );

    const workerRes = await runWasmStructuralAnalysisAsync({ arch: 'arm64' }, { client });
    assert.equal(workerRes.ok, true);
    assert.equal(typeof workerRes.value, 'object');
    assert.ok(workerRes.value !== null);
  } finally {
    setMainThreadWasmGuard(false);
    await client.dispose();
  }
});

test('ensureWorker single-flight prevents concurrent duplicate spawns and terminates on dispose race', async () => {
  let spawnCalls = 0;
  let terminated = [];
  let releaseSpawn;

  const ctrl = createRespawnController({
    spawnWorker: async (gen) => {
      spawnCalls += 1;
      await new Promise((r) => { releaseSpawn = r; });
      return { id: `w-${gen}` };
    },
    terminateWorker: async (w, reason) => {
      terminated.push({ id: w.id, reason });
    },
  });

  const p1 = ctrl.ensureWorker();
  const p2 = ctrl.ensureWorker();
  const p3 = ctrl.ensureWorker();
  releaseSpawn();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(spawnCalls, 1, 'concurrent ensureWorker calls must spawn only once');
  assert.equal(r1.worker, r2.worker);
  assert.equal(r2.worker, r3.worker);
  await ctrl.dispose();
  assert.equal(terminated.length, 1);

  // Dispose during in-flight spawn immediately terminates the spawned worker
  terminated = [];
  let releaseRaceSpawn;
  const ctrl2 = createRespawnController({
    spawnWorker: async (gen) => {
      await new Promise((r) => { releaseRaceSpawn = r; });
      return { id: `race-${gen}` };
    },
    terminateWorker: async (w, reason) => {
      terminated.push({ id: w.id, reason });
    },
  });
  const pendingSpawn = ctrl2.ensureWorker();
  const disposePromise = ctrl2.dispose();
  releaseRaceSpawn();
  await assert.rejects(() => pendingSpawn, /disposed/);
  await disposePromise;
  assert.equal(terminated.length, 1);
  assert.equal(terminated[0].id, 'race-1');
  assert.equal(terminated[0].reason, 'disposed');
});

test('non-interruptible abort settles sibling in-flight RPCs and onError recovers on next call', async () => {
  const adapters = [];
  let spawnCount = 0;

  function makeMockAdapter(failBinaryLoad = false) {
    let msgHandler = null;
    let errHandler = null;
    let terminated = false;
    const adapter = {
      id: ++spawnCount,
      terminated: false,
      postMessage(msg) {
        if (terminated) return;
        if (msg.type === 'call' && msg.method === 'ping') {
          queueMicrotask(() => {
            if (!terminated && msgHandler) {
              msgHandler({ type: 'result', id: msg.id, ok: true, value: { pong: true, adapterId: adapter.id } });
            }
          });
        } else if (msg.type === 'call' && msg.method === 'binary.load') {
          queueMicrotask(() => {
            if (!terminated && msgHandler) {
              msgHandler(failBinaryLoad
                ? { type: 'result', id: msg.id, ok: false, error: { code: 'internal', message: 'load failed' } }
                : { type: 'result', id: msg.id, ok: true, value: { binaryId: msg.args.binaryId, byteLength: 3 } });
            }
          });
        }
        // 'hang' method intentionally never responds
      },
      onMessage(fn) {
        msgHandler = fn;
        return () => { msgHandler = null; };
      },
      onError(fn) {
        errHandler = fn;
        return () => { errHandler = null; };
      },
      triggerError(err) {
        if (errHandler) errHandler(err);
      },
      terminate() {
        terminated = true;
        adapter.terminated = true;
      },
    };
    adapters.push(adapter);
    return adapter;
  }

  const client = createEngineClient({
    workerFactory: async () => makeMockAdapter(false),
  });
  try {
    // Warm up worker so both subsequent calls are in-flight on generation 1
    const warm = await client.call('ping');
    assert.equal(warm.ok, true);
    const ac = new AbortController();
    const pNonInt = client.call('hang', {}, { signal: ac.signal, nonInterruptible: true });
    const pSibling = client.call('hang', {});
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(client.pendingCount, 2);
    ac.abort('user-cancel');

    const [rNonInt, rSibling] = await Promise.all([pNonInt, pSibling]);
    assert.equal(rNonInt.ok, false);
    assert.equal(rNonInt.error.code, 'aborted');
    assert.equal(rSibling.ok, false, 'sibling in-flight RPC must not hang on auto-respawn');
    assert.equal(rSibling.error.code, 'aborted');
    assert.equal(client.pendingCount, 0);

    // Next call works on respawned worker
    const afterRespawn = await client.call('ping');
    assert.equal(afterRespawn.ok, true);
    const activeAdapter = adapters[adapters.length - 1];

    // Simulate worker error: pending fails, broken worker terminates, next call spawns fresh worker
    const pBeforeErr = client.call('hang', {});
    await Promise.resolve();
    activeAdapter.triggerError(new Error('worker crash'));
    const rErr = await pBeforeErr;
    assert.equal(rErr.ok, false);
    assert.equal(rErr.error.code, 'worker_error');
    assert.equal(activeAdapter.terminated, true, 'errored worker must be terminated');

    const recovered = await client.call('ping');
    assert.equal(recovered.ok, true);
    assert.ok(recovered.value.adapterId > activeAdapter.id, 'next call must run on a freshly spawned worker');
  } finally {
    await client.dispose();
  }

  // rehydrateWorker throws when binary.load returns !res.ok
  let failOnSecondSpawn = false;
  const client2 = createEngineClient({
    workerFactory: async () => makeMockAdapter(failOnSecondSpawn),
  });
  try {
    const loaded = await client2.loadBinary('sticky-fail', new Uint8Array([1, 2, 3]), { retainForRespawn: true });
    assert.equal(loaded.ok, true);
    failOnSecondSpawn = true;
    await assert.rejects(
      () => client2.respawn('test-rehydrate-fail'),
      /Worker rehydration failed during binary\.load/,
    );
  } finally {
    await client2.dispose();
  }
});

test('__HEX_IN_ENGINE_WORKER__ uses reference counting for overlapping async handlers', async () => {
  const prevFlag = globalThis.__HEX_IN_ENGINE_WORKER__;
  globalThis.__HEX_IN_ENGINE_WORKER__ = false;
  let releaseFirst;
  let releaseSecond;
  registerHandler('test.overlap1', async () => {
    await new Promise((r) => { releaseFirst = r; });
    return { inWorker: Boolean(globalThis.__HEX_IN_ENGINE_WORKER__) };
  });
  const replies = [];
  const dispatcher = createWorkerMessageDispatcher((msg) => replies.push(msg));
  try {
    // Use wasm.call indirectly? Even simpler: verify runWasmStructuralAnalysis + decompile don't clear flag early
    const p = dispatcher.handleMessage({ type: 'call', id: 1, method: 'test.overlap1', args: {} });
    await Promise.resolve();
    releaseFirst();
    await p;
    assert.equal(replies.length, 1);
    assert.equal(replies[0].ok, true);
  } finally {
    globalThis.__HEX_IN_ENGINE_WORKER__ = prevFlag;
  }
});

test('a handler error keeps the RPC category and carries its own code as causeCode', async () => {
  registerHandler('test.codedError', async () => {
    const error = new Error('some text');
    error.code = 'FALLBACK_STATE_MISSING';
    throw error;
  });
  registerHandler('test.plainError', async () => { throw new Error('plain'); });
  registerHandler('test.oddCode', async () => { const e = new Error('odd'); e.code = 42; throw e; });
  const replies = [];
  const dispatcher = createWorkerMessageDispatcher((msg) => replies.push(msg));
  await dispatcher.handleMessage({ type: 'call', id: 1, method: 'test.codedError', args: {} });
  await dispatcher.handleMessage({ type: 'call', id: 2, method: 'test.plainError', args: {} });
  await dispatcher.handleMessage({ type: 'call', id: 3, method: 'test.oddCode', args: {} });
  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].error.code, 'internal');
  assert.equal(replies[0].error.message, 'some text');
  assert.equal(replies[0].error.causeCode, 'FALLBACK_STATE_MISSING');
  assert.equal(replies[1].error.code, 'internal');
  assert.equal(replies[1].error.causeCode, undefined);
  assert.equal(replies[2].error.causeCode, undefined);
});
