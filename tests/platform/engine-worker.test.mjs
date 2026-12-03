import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEngineClient,
  setMainThreadWasmGuard,
  isMainThreadWasmGuardEnabled,
  MainThreadWasmForbiddenError,
} from '../../js/platform/engine-worker-client.js';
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
