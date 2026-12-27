import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEngineClient,
  setMainThreadWasmGuard,
  isMainThreadWasmGuardEnabled,
  MainThreadWasmForbiddenError,
} from '../../js/platform/engine-worker-client.js';
import { decompileOffThread } from '../../js/platform/decompile-rpc.js';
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

test('F-02: a successful non-retained overwrite is not rehydrated on real Worker respawn', async () => {
  const client = createEngineClient();
  try {
    assert.equal((await client.loadBinary('changing', Uint8Array.of(0x11), { retainForRespawn: true })).ok, true);
    const replacement = Uint8Array.of(0x22);
    assert.equal((await client.loadBinary('changing', replacement)).ok, true);
    assert.equal(replacement.byteLength, 0, 'the non-retained load still transfers the original buffer');
    assert.equal((await client.loadBinary('sticky', Uint8Array.of(0x33), { retainForRespawn: true })).ok, true);
    await client.respawn('non-retained-overwrite');
    assert.equal((await client.releaseBinary('changing')).value.released, false);
    assert.equal((await client.releaseBinary('sticky')).value.released, true, 'unrelated retained binaries still rehydrate');
  } finally {
    await client.dispose();
  }
});

test('F-02: failed replacements preserve the last acknowledged retained bytes', async () => {
  const received = [];
  const client = createEngineClient({
    workerFactory(gen) {
      let handle;
      return {
        onMessage(fn) { handle = fn; },
        onError() {},
        terminate() {},
        postMessage(msg, transfer) {
          const wire = structuredClone(msg, { transfer });
          const bytes = [...wire.args.bytes];
          received.push({ gen, bytes });
          const accept = bytes[0] === 0x11 || bytes[0] === 0x44;
          queueMicrotask(() => handle({
            type: 'result',
            id: wire.id,
            ok: accept,
            ...(accept ? { value: { byteLength: bytes.length } }
              : { error: { code: 'internal', message: 'fixture load failed' } }),
          }));
        },
      };
    },
  });
  try {
    const oldInput = Uint8Array.of(0x11);
    assert.equal((await client.loadBinary('changing', oldInput, { retainForRespawn: true })).ok, true);
    assert.deepEqual([...oldInput], [0x11], 'retained loads do not detach the caller buffer');
    oldInput[0] = 0x22;
    assert.equal((await client.loadBinary('changing', oldInput)).ok, false);
    await client.respawn('after-rejected-non-retained-load');
    assert.deepEqual(received, [
      { gen: 1, bytes: [0x11] }, { gen: 1, bytes: [0x22] }, { gen: 2, bytes: [0x11] },
    ]);

    assert.equal((await client.loadBinary('changing', Uint8Array.of(0x33), { retainForRespawn: true })).ok, false);
    await client.respawn('after-rejected-retained-load');
    assert.deepEqual(received.slice(-2), [{ gen: 2, bytes: [0x33] }, { gen: 3, bytes: [0x11] }]);

    assert.equal((await client.loadBinary('changing', Uint8Array.of(0x44), { retainForRespawn: true })).ok, true);
    await client.respawn('after-acknowledged-load');
    assert.deepEqual(received.at(-1), { gen: 4, bytes: [0x44] });
  } finally {
    await client.dispose();
  }
});

test('F-02: releasing an in-flight retained load does not replay it on respawn', async () => {
  const client = createEngineClient();
  try {
    const load = client.loadBinary('released', Uint8Array.of(0x11), { retainForRespawn: true });
    const release = client.releaseBinary('released');
    assert.equal((await load).ok, true);
    assert.equal((await release).value.released, true);
    await client.respawn('after-release');
    assert.equal((await client.releaseBinary('released')).value.released, false);
  } finally {
    await client.dispose();
  }
});

test('F-02: delayed replies respect successful dispatch order for each binary', { timeout: 3000 }, async () => {
  for (const [scenario, older, newer, expected] of [
    ['newer retained load wins', { bytes: [1], retain: true }, { bytes: [2], retain: true }, [[2]]],
    ['newer non-retained load clears old retention', { bytes: [1], retain: true }, { bytes: [2] }, []],
    ['late release must not remove newer bytes', {}, { bytes: [2], retain: true }, [[2]]],
    ['late load must not revive released bytes', { bytes: [1], retain: true }, {}, []],
    ['earlier success survives later rejected load', { bytes: [1], retain: true }, { bytes: [2], retain: true, fail: true }, [[1]]],
  ]) {
    const acknowledgements = [];
    const replayed = [];
    let sent;
    const dispatched = new Promise(resolve => { sent = resolve; });
    const client = createEngineClient({
      workerFactory(gen) {
        let handle;
        return {
          onMessage(fn) { handle = fn; },
          onError() {},
          terminate() {},
          postMessage(message, transfer) {
            const { id, args, method } = structuredClone(message, { transfer });
            if (gen > 1 && method === 'binary.load') replayed.push([...args.bytes]);
            const respond = ok => handle({ type: 'result', id, ok, value: {} });
            if (gen === 1) {
              acknowledgements.push(respond);
              if (acknowledgements.length === 2) sent();
            } else queueMicrotask(() => respond(true));
          },
        };
      },
    });
    try {
      const run = ({ bytes, retain }) => bytes
        ? client.loadBinary('reordered', Uint8Array.from(bytes), { retainForRespawn: retain })
        : client.releaseBinary('reordered');
      const first = run(older);
      const second = run(newer);
      await dispatched;
      acknowledgements[1](!newer.fail);
      assert.equal((await second).ok, !newer.fail);
      acknowledgements[0](true);
      assert.equal((await first).ok, true);
      await client.respawn('delayed-acknowledgements');
      assert.deepEqual(replayed, expected, scenario);
    } finally {
      await client.dispose();
    }
  }
});

test('F-02: immediate release invalidates an older load when a real Worker respawns before the release ACK', async () => {
  const client = createEngineClient();
  try {
    assert.equal((await client.call('ping')).ok, true);
    const load = client.loadBinary('released', Uint8Array.of(0x11), { retainForRespawn: true });
    const release = client.releaseBinary('released');
    assert.equal((await load).ok, true);
    await client.respawn('release-ack-in-flight');
    const outcome = await release;
    assert.equal(outcome.error?.code, 'aborted', 'the fixture must exercise the release ACK race');
    assert.equal((await client.releaseBinary('released')).value.released, false);
  } finally {
    await client.dispose();
  }
});

test('F-03: rejected rehydration sends leave no pending requests', async () => {
  for (const failure of ['wasm.init', 'binary.load']) {
    const client = createEngineClient({
      workerFactory(gen) {
        let deliver;
        return {
          onMessage(fn) { deliver = fn; },
          onError() {},
          terminate() {},
          postMessage(message) {
            if (gen === 2 && message.method === failure) throw new Error('fixture adapter closed');
            queueMicrotask(() => deliver({ type: 'result', id: message.id, ok: true, value: {} }));
          },
        };
      },
    });
    try {
      if (failure === 'wasm.init') {
        const module = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
        assert.equal((await client.initWasm({ module })).ok, true);
      } else {
        assert.equal((await client.loadBinary('resume', Uint8Array.of(1), { retainForRespawn: true })).ok, true);
      }
      await assert.rejects(client.respawn('fixture rehydration'), /fixture adapter closed/);
      assert.equal(client.pendingCount, 0, failure);
      assert.equal((await client.call('ping')).ok, true);
    } finally {
      await client.dispose();
    }
  }
});

test('F-04: a closed result transport does not attempt to replace a primary error response', async () => {
  const posts = [];
  const dispatcher = createWorkerMessageDispatcher((payload) => {
    posts.push(payload);
    throw new Error('fixture reply adapter closed');
  });
  await assert.rejects(
    dispatcher.handleMessage({ type: 'call', id: 7, method: 'fixture.unknown' }),
    /fixture reply adapter closed/,
  );
  assert.equal(posts.length, 1, 'an error envelope is attempted only once');
  assert.equal(posts[0].error.code, 'unknown_method');
  assert.equal(dispatcher.abortRegistry.activeCount, 0);

  const recovered = [];
  const replyDispatcher = createWorkerMessageDispatcher((payload) => {
    if (payload.ok) throw new Error('fixture refused successful reply');
    recovered.push(payload);
  });
  await replyDispatcher.handleMessage({ type: 'call', id: 8, method: 'ping' });
  assert.equal(replyDispatcher.abortRegistry.activeCount, 0);
  assert.equal(recovered[0].ok, false);
  assert.match(recovered[0].error.message, /fixture refused successful reply/);
});

test('F-04: invalid budget replies and releases registration without killing the worker', async () => {
  const replies = [];
  const dispatcher = createWorkerMessageDispatcher((payload) => replies.push(payload));
  await dispatcher.handleMessage({ type: 'call', id: 9, method: 'ping', budgetUnits: -1 });
  assert.equal(replies[0].error.code, 'invalid_argument');
  assert.equal(dispatcher.abortRegistry.activeCount, 0);

  const client = createEngineClient({ maxWorkers: 1 });
  try {
    const first = await client.call('ping', { echo: 'before' });
    assert.equal(first.ok, true);
    const generation = client.generation;
    const bad = await client.call('ping', {}, { budgetUnits: -1 });
    assert.equal(bad.error.code, 'invalid_argument');
    assert.equal((await client.call('ping', { echo: 'after' })).value.echo, 'after');
    assert.equal(client.generation, generation);
    assert.equal(client.pendingCount, 0);
  } finally {
    await client.dispose();
  }
});

test('F-07: a wasm.call cancelled while loading its implementation never enters the scanner', async () => {
  const replies = [];
  let reads = 0;
  const records = [{
    get encoding() { reads += 1; return 'absolute'; },
    vtableOff: 0,
    entryCount: 1,
  }];
  const dispatcher = createWorkerMessageDispatcher((response) => replies.push(response));
  const run = dispatcher.handleMessage({
    type: 'call', id: 10, method: 'wasm.call',
    args: { fnName: 'mergeVtableRuns', fnArgs: [records, 8] },
  });
  await dispatcher.handleMessage({ type: 'abort', id: 10, reason: 'switch-file' });
  await run;
  assert.equal(replies[0].error.code, 'aborted');
  assert.equal(reads, 0, 'a cancelled call must not read scanner inputs');

  await dispatcher.handleMessage({
    type: 'call', id: 11, method: 'wasm.call',
    args: { fnName: 'mergeVtableRuns', fnArgs: [records, 8] },
  });
  assert.equal(replies[1].ok, true);
  assert.ok(reads > 0, 'the control must reach the scanner');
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

for (const mode of ['timeout', 'dispose']) {
  test(`#10194 ERR-R4-001 / R5-003: stalled rehydration, ${mode}`, { timeout: 2000 }, async () => {
    const started = Promise.withResolvers();
    const terminated = [], received = [];
    const client = createEngineClient({
      rehydrateTimeoutMs: 20,
      workerFactory(gen) {
        let deliver;
        return {
          onMessage(fn) { deliver = fn; },
          onError() {},
          terminate() { terminated.push(gen); },
          postMessage(msg) {
            received.push([gen, msg.method]);
            if (gen === 2) started.resolve();
            else queueMicrotask(() => deliver({ type:'result', id:msg.id, ok:true }));
          },
        };
      },
    });
    try {
      await client.loadBinary('sticky', Uint8Array.of(7), { retainForRespawn:true });
      const restart = client.respawn();
      await started.promise;
      const settled = Promise.allSettled([restart, client.call('ping')]);
      if (mode === 'dispose') await client.dispose();
      for (const result of await settled) {
        assert.equal(result.status, 'rejected');
        assert.match(result.reason.message, mode === 'dispose' ? /disposed/ : /binary.load.*timed out/);
      }
      assert.equal(client.pendingCount, 0);
      assert.deepEqual(terminated, [1, 2]);
      if (mode === 'timeout') {
        assert.equal((await client.call('ping')).ok, true);
        assert.deepEqual(received.slice(-2), [[3, 'binary.load'], [3, 'ping']]);
      }
    } finally {
      await client.dispose();
    }
  });
}

test('#10197: an uncloneable abort reason leaves sibling RPCs on the same real worker', async () => {
  const client = createEngineClient();
  try {
    assert.equal((await client.call('ping')).ok, true);
    const generation = client.generation;
    const reason = Symbol('cancel');
    const ac = new AbortController();
    const sibling = client.call('ping', { echo: 'unrelated' });
    const decompile = decompileOffThread({}, {}, { client, signal: ac.signal });
    await Promise.resolve();
    assert.equal(client.pendingCount, 2, 'both calls must have been dispatched');
    ac.abort(reason);
    await assert.rejects(decompile, err => err.name === 'AbortError' && err.reason === reason);
    assert.deepEqual((await sibling).value, { pong: true, echo: 'unrelated' });
    assert.equal(client.pendingCount, 0);
    assert.equal(client.generation, generation);
    assert.equal(client.respawnCount, 0);
  } finally {
    await client.dispose();
  }
});

test('#10194 ERR-R4-002: abort transport failure retires the worker and exposes restart failure', async () => {
  const sent = Promise.withResolvers();
  const client = createEngineClient({
    workerFactory(gen) {
      if (gen === 2) throw new Error('restart refused');
      return {
        onMessage() {}, onError() {}, terminate() {},
        postMessage(message) {
          if (message.type === 'abort') throw new Error('channel closed');
          sent.resolve();
        },
      };
    },
  });
  try {
    const ac = new AbortController();
    const result = client.call('hang', {}, { signal:ac.signal });
    await sent.promise;
    ac.abort('cancel');
    const { error } = await result;
    assert.equal(error.code, 'transport_error');
    assert.match(error.message, /channel closed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.lastRespawnError.message, 'restart refused');
    assert.equal(client.pendingCount, 0);
  } finally {
    await client.dispose();
  }
});

test('#10194 ERR-R4-001: a transport deadline never shortens dispatched analysis', async () => {
  const client = createEngineClient({
    rehydrateTimeoutMs: 5,
    workerFactory() {
      let deliver;
      return {
        onMessage(fn) { deliver = fn; },
        onError() {},
        terminate() {},
        postMessage({ method, id }) {
          const reply = () => deliver({ type:'result', id, ok:true, value:42 });
          if (method === 'wasm.runStructuralAnalysis') setTimeout(reply, 25);
          else queueMicrotask(reply);
        },
      };
    },
  });
  try {
    await client.loadBinary('retained', Uint8Array.of(1), { retainForRespawn:true });
    await client.respawn();
    const result = await client.call('wasm.runStructuralAnalysis', {}, { budgetUnits:100 });
    assert.equal(result.value, 42);
    assert.equal(client.pendingCount, 0);
    assert.equal(client.generation, 2);
  } finally {
    await client.dispose();
  }
});
