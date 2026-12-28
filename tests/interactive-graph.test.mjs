import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { installDemandDrivenAnalysis } from '../js/analysis/demand-driven-runtime.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { interactiveQuery, waitForInteractive } from '../js/analysis/interactive-priority.js';
import { decompile as emit } from '../js/decompile.js';
import { ScanWorkerPool } from '../js/scan-pool.js';
import '../js/words.js';
import '../js/worker-budget.js';
import '../js/address-provenance.js';
import '../js/scan-core.js';

const target = 0x1000n;
const region = { id:'text', vmAddr:target, size:469n * 4n, fileOffset:0n, exec:true, section:'__text' };
function fixture() {
  const app = {
    analysisEpoch:0, projectRevision:0,
    backend:{ gen:0, binaryId:'interactive', guessFunctions:async () => ({ starts:[], complete:true }) },
    store:new Map([['architecture','arm64'], ['regions',[region]], ['currentRegion',region]]),
    programRegions:() => [region], codeRegion:() => region, executableRegionFor:() => region,
    symbols:{ gen:0, funcs:[target], functionCount:1, functionAt:() => ({ start:target, end:target + 16n }) },
  };
  installDemandDrivenAnalysis(app);
  return app;
}

test('REG-INTERACTIVE-GRAPH: decompile, xrefs and Calls finish before a paused whole graph publishes', async t => {
  const app = fixture();
  installSharedAppArtifacts(app);
  const { analysisQueries:api } = app;
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const words = new Uint32Array(469).fill(0xd503201f);
  // 33 diamonds, one call and one address reference to the entry.
  words.set([0x97ffffff, 0x10ffffc0], 1);
  for (let i = 4; i < 466; i += 14) words.set([0xb4000040, 0x91000421], i);
  words[468] = 0xd65f03c0;
  const model = { architecture:'arm64', instructions:Array.from(words, (word, row) =>
    ({ word, row, address:target + BigInt(row * 4) })) };
  const bytes = new Uint8Array(words.buffer);
  const scan = () => globalThis.HexScanCore.scanProgramChunk({
    region:{ ...region, size:BigInt(bytes.length) }, bridge, autoWasm:true,
    chunkStart:0, chunkEnd:bytes.length, readBlock:(pos, len) => bytes.subarray(pos, pos + len),
  });
  const started = Promise.withResolvers(), background = Promise.withResolvers(), code = Promise.withResolvers();
  const priorities = [], requests = [], progress = [];
  app.backend.setIndexPriority = paused => priorities.push(paused);
  app.symbols.functionStartsComplete = true;
  app.ensureFunctions = async () => app.symbols;
  app.getDecompile = () => code.promise;
  app.backend.scanProgram = async (_id, report, limits) => {
    requests.push(limits.analysisPriority);
    if (limits.analysisPriority === 'background') {
      assert.equal(limits.autoWasm, true);
      report({ done:1, all:2 });
      started.resolve();
      await background.promise;
      report({ done:2, all:2 });
    }
    return scan();
  };
  const full = app.ensureProgram({ priority:'background', autoWasm:true, onProgress:p => progress.push(p.done) });
  await started.promise;
  const snapshot = await api.snapshot();
  const start = performance.now();
  const decompile = api.decompile(snapshot, target, { globalDataDisplay:true });
  await tick();
  assert.deepEqual(priorities, [true]);
  const [refs, calls, local] = await Promise.all([
    api.xrefs(snapshot, target), api.callers(snapshot, target), app.localCallGraph(target),
  ]);
  assert.deepEqual(refs.value.map(row => row.site), [target + 4n, target + 8n]);
  assert.equal(calls.value.length, 1);
  assert.deepEqual(requests, ['background', 'interactive']);
  assert.deepEqual(priorities, [true]);
  background.resolve();
  await tick();
  assert.ok(!app.program);
  const native = emit(model, { addr:target, name:'foreground', autoWasm:true, globalDataDisplay:true });
  assert.equal(native.engine, 'wasm');
  code.resolve(native);
  assert.equal((await decompile).value.pseudocode, native.pseudocode);
  t.diagnostic('469 instructions, xrefs and Calls while indexing (ms) ' + Math.round(performance.now() - start));
  assert.deepEqual(priorities, [true, false]);
  const program = await full;
  assert.equal(app.program, program);
  assert.notEqual(program, local.program);
  assert.deepEqual(program.callersOf(target), local.program.callersOf(target));
  assert.deepEqual(program.refSitesTo(target, 1n), local.program.refSitesTo(target, 1n));
  assert.deepEqual(progress, [0.5, 1]);
});

test('REG-INTERACTIVE-GRAPH: abort, exception and stale-epoch completion release only their own hold', async () => {
  const app = fixture(), old = Promise.withResolvers(), next = Promise.withResolvers();
  const changes = [];
  app.backend.setIndexPriority = paused => changes.push(paused);
  const first = interactiveQuery(app, {}, () => old.promise);
  app.backend.gen++;
  const controller = new AbortController();
  const second = interactiveQuery(app, { signal:controller.signal }, () => next.promise);
  old.resolve();
  await first;
  assert.deepEqual(changes, [true, true]);
  const waiting = waitForInteractive(app);
  controller.abort();
  await assert.rejects(second, { name:'AbortError' });
  await waiting;
  next.resolve();
  await assert.rejects(interactiveQuery(app, {}, () => { throw new Error('cancelled'); }), /cancelled/);
  assert.deepEqual(changes, [true, true, false, true, false]);
});

test('REG-INTERACTIVE-GRAPH: a saturated pool drains one active job and prioritizes a local scan', async t => {
  const sent = [];
  const worker = { postMessage:msg => sent.push(msg), terminate() {} };
  const pool = new ScanWorkerPool({ maxWorkers:1, workerFactory:() => worker });
  t.after(() => pool.dispose());
  const run = (requestId, background) => pool.runTask({
    t:'scanStage1', requestId, epoch:1, priority:background ? -1 : 1, payload:{ background },
  });
  const finish = msg => worker.onmessage({ data:{ ...msg, t:'res', ok:true, result:msg.requestId } });
  const first = run(1, true), second = run(2, true);
  pool.setIndexPriority(true);
  assert.equal(sent.at(-1).paused, true);
  const local = run(3, false);
  assert.equal(sent.at(-1).paused, false);
  finish(sent[0]);
  assert.equal(sent.at(-1).requestId, 3);
  finish(sent.at(-1));
  assert.equal(await local, 3);
  assert.equal(pool.queuedCount, 1);
  pool.setIndexPriority(false);
  finish(sent.at(-1));
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
});

test('REG-INTERACTIVE-GRAPH: paused WASM pages retain cross-page references, calls, loops and cancellation', async t => {
  const bridge = await import('../js/core/hex-engine-bridge.js');
  const core = globalThis.HexScanCore;
  t.after(() => core.setIndexPaused(false));
  const page = 256 * 1024;
  const words = new Uint32Array(page * 3 / 4).fill(0xd503201f);
  words.set([0x90000000, 0x91004001, 0x94000002, 0x17fffffd], page / 4 - 1);
  const bytes = new Uint8Array(words.buffer);
  const ctx = { region:{ ...region, size:BigInt(bytes.length) }, bridge, autoWasm:true,
    chunkStart:0, chunkEnd:bytes.length, functionStarts:[target], readBlock:(pos, len) => bytes.subarray(pos, pos + len) };
  for (const scan of [core.scanStage1Chunk, core.scanProgramChunk]) {
    const expected = await scan(ctx);
    const progress = [], paused = Promise.withResolvers();
    let reads = 0;
    const result = scan({ ...ctx, background:true,
      readBlock(pos, len) {
        assert.ok(len <= page);
        ++reads;
        if (reads === 1) { core.setIndexPaused(true); paused.resolve(); }
        return ctx.readBlock(pos, len);
      },
      onProgress:done => progress.push(done),
    });
    await paused.promise;
    await tick();
    assert.equal(reads, 1);
    core.setIndexPaused(false);
    assert.deepEqual(await result, expected);
    assert.ok(progress.length >= 3);
    assert.equal(progress.at(-1), bytes.length);
    assert.deepEqual(progress, [...progress].sort((a,b) => a - b));
    if (scan === core.scanStage1Chunk) {
      Object.assign(ctx, { loopKillAddrs:expected.loopKillAddrs, loopKillMasks:expected.loopKillMasks });
    } else {
      assert.ok(expected.callCount > 0 && expected.refCount > 0);
    }
    let cancelled = false;
    core.setIndexPaused(true);
    const pending = scan({ ...ctx, background:true, isCancelled:() => cancelled, readBlock:() => assert.fail('read while paused') });
    await tick();
    cancelled = true;
    core.wakeIndex();
    assert.equal((await pending).cancelled, true);
    core.setIndexPaused(false);
  }
});

test('REG-DISCOVERY-OWNER: late discovery cannot republish a detached SymbolIndex in the same epoch', async () => {
  const app = fixture(), pending = Promise.withResolvers(), published = [];
  const old = app.symbols;
  app.viewer = { setSymbols:index => published.push(index) };
  old.addFunctions = () => assert.fail('mutated detached index');
  app.backend.guessFunctions = () => pending.promise;
  const late = app.ensureFunctions(region, { autoWasm:true });
  await tick();
  app.symbols = { ...old, funcs:[target, target + 4n], functionCount:2 };
  app.backend.guessFunctions = async () => ({ starts:[], complete:true });
  await app.ensureFunctions(region, { autoWasm:true });
  pending.resolve({ starts:[target + 8n], complete:true });
  await assert.rejects(late, { stale:true });
  assert.deepEqual(published, [app.symbols]);
  assert.equal(app.symbols.functionCount, 2);
  assert.equal(app.symbols.functionStartsComplete, true);
});

for (const persistent of [false, true]) {
  test(`REG-POOL-SPAWN: ${persistent ? 'persistent' : 'transient'} spawn failure drains the paused survivor`, async t => {
    const sent = [];
    let attempts = 0;
    const pool = new ScanWorkerPool({ maxWorkers:2, workerFactory() {
      if (++attempts === 2 || (persistent && attempts > 2)) throw new Error('worker quota');
      return { postMessage(msg) { sent.push({ msg, worker:this }); }, terminate() {} };
    } });
    t.after(() => pool.dispose());
    const run = (requestId, background) => pool.runTask({
      t:'scanStage1', requestId, epoch:1, priority:background ? -1 : 1, payload:{ background },
    });
    const finish = ({ msg, worker }) => worker.onmessage({ data:{ ...msg, t:'res', ok:true, result:msg.requestId } });
    const index = run(1, true);
    pool.setIndexPriority(true);
    const first = run(2, false);
    assert.deepEqual(sent.slice(1).map(({ msg }) => msg.paused), [true, false]);
    const second = run(3, false);
    assert.equal(attempts, 3);
    if (!persistent) {
      assert.equal(sent.at(-1).msg.requestId, 2);
      finish(sent.at(-1));
    }
    finish(sent[0]);
    if (persistent) {
      assert.equal(sent.at(-1).msg.requestId, 2);
      finish(sent.at(-1));
    }
    assert.equal(sent.at(-1).msg.requestId, 3);
    finish(sent.at(-1));
    assert.deepEqual(await Promise.all([index, first, second]), [1, 2, 3]);
    pool.setIndexPriority(false);
    assert.equal(pool.queuedCount, 0);
  });
}

test('REG-POOL-DOM: worker creation errors with read-only codes reject queued work without a survivor', async t => {
  const cause = new DOMException('Worker creation failed', 'UnknownError');
  const pool = new ScanWorkerPool({ maxWorkers:2, workerFactory() { throw cause; } });
  t.after(() => pool.dispose());
  pool.setIndexPriority(true);
  await assert.rejects(pool.runTask({ t:'scanStage1', epoch:1, requestId:1 }), {
    name:cause.name, message:cause.message, code:'WORKER_FAILED', cause,
  });
  assert.equal(pool.queuedCount, 0);
  assert.equal(cause.code, 0);
});

test('REG-POOL-DOM: worker creation DOMException drains a paused survivor for the foreground request', async t => {
  const sent = [];
  const worker = { postMessage:msg => sent.push(msg), terminate() {} };
  let created = false;
  const pool = new ScanWorkerPool({ maxWorkers:2, workerFactory() {
    if (created) throw new DOMException('Worker creation failed', 'UnknownError');
    created = true;
    return worker;
  } });
  t.after(() => pool.dispose());
  const finish = msg => worker.onmessage({ data:{ ...msg, t:'res', ok:true, result:msg.requestId } });
  const background = pool.runTask({ t:'scanStage1', epoch:1, requestId:1, payload:{ background:true } });
  pool.setIndexPriority(true);
  const local = pool.runTask({ t:'scanStage1', epoch:1, requestId:2 });
  assert.deepEqual(sent.slice(1).map(msg => msg.paused), [true, false]);
  finish(sent[0]);
  assert.equal(sent.at(-1).requestId, 2);
  finish(sent.at(-1));
  assert.deepEqual(await Promise.all([background, local]), [1, 2]);
  assert.equal(pool.queuedCount, 0);
});

test('REG-POOL-DOM: dispatch normalizes a read-only exception and retires the failed worker', async t => {
  const cause = new DOMException('Message failed', 'UnknownError');
  const pool = new ScanWorkerPool({ workerFactory:() => ({
    postMessage() { throw cause; }, terminate() {},
  }) });
  t.after(() => pool.dispose());
  await assert.rejects(pool.runTask({ t:'scanStage1', epoch:1, requestId:1 }), {
    name:cause.name, message:cause.message, code:'WORKER_FAILED', cause,
  });
  assert.equal(pool.activeWorkerCount, 0);
  assert.equal(pool.queuedCount, 0);
});

for (const stage of ['factory', 'dispatch']) {
  test(`REG-POOL-THROWN: ${stage} settles jobs even for unprintable failures`, async t => {
    const throwing = Object.freeze({
      get message() { throw new Error('message inaccessible'); },
      get name() { throw new Error('name inaccessible'); },
    });
    for (const cause of [Object.freeze(Object.create(null)), Object.freeze({ message:Symbol('failure') }), throwing]) {
      const pool = new ScanWorkerPool({ workerFactory() {
        if (stage === 'factory') throw cause;
        return { postMessage() { throw cause; }, terminate() {} };
      } });
      t.after(() => pool.dispose());
      const request = pool.runTask({ t:'scanStage1', epoch:1, requestId:1 });
      await assert.rejects(request, error => {
        assert.equal(error.cause, cause);
        assert.equal(error.code, 'WORKER_FAILED');
        assert.equal(error.workerName, 'scan');
        assert.ok(typeof error.message === 'string' && error.message.length);
        return true;
      });
      assert.equal(pool.queuedCount, 0);
      assert.equal(pool.activeWorkerCount, 0);
    }
  });
}

test('REG-POOL-MIXED: queued foreground work drains one parked slot beside a busy foreground worker', async t => {
  const sent = [];
  const pool = new ScanWorkerPool({ maxWorkers:3, workerFactory:() => ({
    postMessage(msg) { sent.push({ msg, worker:this }); }, terminate() {},
  }) });
  t.after(() => pool.dispose());
  const run = (requestId, background) => pool.runTask({
    t:'scanStage1', requestId, epoch:1, priority:background ? -1 : 1, payload:{ background },
  });
  const finish = ({ msg, worker }) => worker.onmessage({ data:{ ...msg, t:'res', ok:true, result:msg.requestId } });
  const jobs = [run(1, true), run(2, true), run(3, false)];
  pool.setIndexPriority(true);
  jobs.push(run(4, false), run(5, false), run(6, true));
  const settled = Promise.allSettled(jobs);
  t.after(() => settled);
  assert.deepEqual(sent.slice(3).map(({ msg }) => msg.paused), [true, true, false]);
  const draining = sent.at(-1).worker;
  finish(sent.slice(0, 2).find(item => item.worker === draining));
  // Dispatch #4 immediately. Only now can the remaining foreground
  // backlog release the second parked slot for #5.
  const fourth = sent.at(-2);
  assert.equal(fourth.msg.requestId, 4);
  assert.equal(sent.at(-1).msg.paused, false);
  finish(sent.slice(0, 2).find(item => item.worker !== draining));
  assert.equal(sent.at(-1).msg.requestId, 5);
  finish(sent.at(-1));
  finish(fourth);
  finish(sent[2]);
  assert.equal(pool.queuedCount, 1);
  pool.setIndexPriority(false);
  assert.equal(sent.at(-1).msg.requestId, 6);
  finish(sent.at(-1));
  assert.deepEqual(await Promise.all(jobs), [1, 2, 3, 4, 5, 6]);
});

test('REG-INDEX-ROLLBACK: a failed open releases the paused scan pool', async t => {
  const { Backend } = await import('../js/backend.js');
  const backend = new Backend();
  t.after(() => backend.dispose());
  const pool = new ScanWorkerPool({ maxWorkers:1 });
  backend._scanPool = pool;
  const fail = Promise.withResolvers();
  backend._callTo = async (_worker, action) => {
    assert.equal(action, 'open');
    return fail.promise;
  };
  const opening = backend.open({ name:'failed.bin', size:10 });
  backend.setIndexPriority(true);
  assert.equal(pool.indexPaused, true);
  fail.reject(Object.assign(new Error('cancelled open'), { name:'AbortError' }));
  await assert.rejects(opening, /cancelled open/);
  assert.equal(backend._indexPaused, false);
  assert.equal(pool.indexPaused, false);
});

test('REG-DISCOVERY-PRIORITY: only background producers mark legacy discovery and coverage as pausable', async t => {
  const { Backend } = await import('../js/backend.js');
  for (const priority of ['background', 'user-visible']) {
    const backend = new Backend();
    t.after(() => backend.dispose());
    const calls = [];
    backend._callTo = async (worker, action, payload) => {
      calls.push([worker, action, payload.analysisPriority]);
      return action === 'guessFunctions' ? { starts:[], complete:true } : { spans:payload.gaps.map(gap => ({ ...gap, class:'padding' })) };
    };
    const app = fixture();
    app.backend = backend;
    app.symbols.funcs = [];
    app.symbols.functionCount = 0;
    await app.ensureFunctions(region, { priority, autoWasm:true });
    assert.deepEqual(calls.map(([worker, action]) => [worker, action]), [
      ['legacy', 'guessFunctions'], ['legacy', 'classifyExecutableCoverage'],
    ]);
    for (const [, , mode] of calls) assert.equal(mode === 'background', priority === 'background');
  }
});
