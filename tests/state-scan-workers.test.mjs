import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as bridge from '../js/core/scan-worker-bridge.js';
import { runEngineBlock } from '../js/core/worker-scans-wasm.js';
import { retireEngine } from '../js/core/wasm-scratch.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { ScanWorkerPool } from '../js/scan-pool.js';
import { Backend } from '../js/backend.js';
import { collectCountdowns, collectStateKeys } from '../js/analysis/state-key-wasm.js';
import { collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { Program, STATE, helper, op } from './helpers/state-key-program.mjs';

/* REG-STATE-SCAN-WORKERS: the first question about YWP (79 MB of code) kept the
 * main thread busy for about six seconds in the scans of saved keys and field
 * labels. They now run in the scan workers. The answer must not depend on
 * where a block ran, in which order the workers finished, or whether one failed. */

const DIR = new URL('../js/', import.meta.url);
/** The shipped classic scan worker, with a delay that lets later blocks finish first. */
function scanWorker(engine, late) {
  const worker = { onmessage:null, onerror:null, onmessageerror:null, dead:false, terminate() { this.dead = true; },
    postMessage(message, transfer = []) {
      const data = structuredClone(message, { transfer });
      setTimeout(() => { if (!this.dead) box.onmessage({ data }); }, late());
    } };
  const box = vm.createContext({ console, setTimeout, clearTimeout, performance, TextDecoder, TextEncoder, structuredClone, URL,
    Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, BigUint64Array, BigInt64Array, DataView, ArrayBuffer,
    __HEX_SCAN_BRIDGE__:engine, location:{ href:new URL('scan-worker.js', DIR).href },
    postMessage(data, transfer = []) { const copy = structuredClone(data, { transfer }); queueMicrotask(() => { if (!worker.dead) worker.onmessage?.({ data:copy }); }); },
    importScripts(...names) { for (const name of names) vm.runInContext(fs.readFileSync(new URL(name, DIR), 'utf8'), box, { filename:name }); } });
  box.self = box;
  box.importScripts('./scan-worker.js');
  return worker;
}
function workers({ engine = bridge, count = 3, fail = () => false } = {}) {
  let n = 0;
  const seen = [], pool = new ScanWorkerPool({ maxWorkers:count, idleTimeoutMs:0,
    workerFactory:() => scanWorker(engine, () => (n++ * 7) % 11) });
  return { seen, pool, blocks:count + 1, run(task) {
    seen.push(task.op + ':' + task.name);
    if (fail(seen.length)) return Promise.reject(Object.assign(new Error('worker lost'), { code:'WORKER_FAILED' }));
    return pool.runTask({ t:'engineBlock', payload:{ task }, transfer:[task.block], epoch:0, priority:1 });
  } };
}

const string = (p, d, text) => { const at = p.text(text); return [op.adrp(d, at), op.add(d, d, Number(at & 4095n))]; };
const gain = (off, base = 0) => [op.ldrw(8, base, off), op.addw(8, 8, 1), op.strw(8, base, off)];
// More than 8 MiB of code in several blocks. The writers near the start fill one
// result table, so their block ends early and the blocks behind it have to wait.
function large() {
  const p = new Program();
  helper(p);
  const offsets = Array.from({ length:30 }, (_, i) => 0x100 + 4 * i);
  for (let i = 0; i < 1200; ++i) p.fn(`w${i}`, offsets.map(o => op.strw(1, 0, o)), op.ret);
  p.fn('huge', new Array(16385).fill(op.nop));
  for (let i = 0; i < 160; ++i) {
    p.fn(`pad${i}`, new Array(15000).fill(op.nop), op.ret);
    if (i % 20 === 3) {
      p.saver(`save${i}`, [['gold' + i, 0x20 + i * 4], ['level' + i, 0x24 + i * 4], ['exp' + i, 0x28 + i * 4]]);
      p.bump(`earn${i}`, 0x20 + i * 4);
      p.fn(`show${i}`, op.subSp(0x40), op.mov(19, 0), string(p, 0, 'Gold'), op.ldrw(1, 19, 0x30 + i * 4), op.bl('helper'), op.addSp(0x40), op.ret);
      p.fn(`gain${i}`, gain(0x30 + i * 4), op.ret);
      p.fn(`timer${i}`, op.adrp(8, STATE), op.ldrs(1, 8, 0x800 + i * 4), op.fsub(1, 1, 0), op.strs(1, 8, 0x800 + i * 4), op.fcmp0(1), op.ret);
    }
  }
  return p.build();
}
const input = large();
const plain = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? '0x' + v.toString(16) : v instanceof Set ? [...v]
  : v instanceof Map ? [...v] : ArrayBuffer.isView(v) ? Array.from(v, String) : v);
async function everything(extra) {
  const labels = await collectFieldLabels({ ...input, ...extra });
  const rows = await labels.rank(['money']);
  return { keys:await collectStateKeys({ ...input, ...extra }), timers:await collectCountdowns({ ...input, ...extra }),
    writes:labels.writes.bytes(), forms:labels.forms.bytes(), edges:labels.edges.bytes(), counts:labels.counts, callers:labels.callers,
    shapes:labels.shapes, coverage:labels.coverage(), rows, leads:await labels.leads(['money'], null, undefined, rows) };
}
const local = await everything({ automatic:true });

test('REG-STATE-SCAN-WORKERS: workers that finish in any order give the same evidence', async () => {
  assert.ok(local.keys.items.length >= 8 && local.timers.rows.length >= 8 && local.rows.length >= 8, 'the program has evidence of every kind');
  assert.equal(local.keys.complete, false, 'the oversized function is reported');
  const remote = workers();
  const before = getWasmCallCount('member_scan');
  assert.equal(plain(await everything({ automatic:true, remote })), plain(local));
  for (const kind of ['0:hex_state_key_scan', '2:hex_state_key_scan', '3:hex_state_key_scan', '0:hex_member_scan', '2:hex_member_scan']) {
    assert.ok(remote.seen.filter(k => k === kind).length >= 5, kind);
  }
  assert.ok(getWasmCallCount('member_scan') > before);
  remote.pool.dispose();
});

test('REG-STATE-SCAN-WORKERS: a lost worker returns its blocks to this thread', async () => {
  const remote = workers({ fail:n => n > 2 });
  assert.equal(plain(await collectStateKeys({ ...input, automatic:true, remote })), plain(local.keys));
  assert.ok(remote.seen.length <= 2 + remote.blocks, 'and nothing more is sent');
  // A worker without the engine answers with an error, not with a result.
  const bare = workers({ engine:{ ...bridge, wasmEngineBlock:undefined } });
  assert.equal(plain(await collectCountdowns({ ...input, automatic:true, remote:bare })), plain(local.timers));
  remote.pool.dispose(); bare.pool.dispose();
});

test('REG-STATE-SCAN-WORKERS: cancelling frees the workers at once, also from the block that is awaited', async () => {
  const controller = new AbortController(), sent = [], cancelled = new Set();
  // Workers that never answer: only a cancellation settles a block.
  const remote = { blocks:3, run(task) {
    let fail;
    const job = Object.assign(new Promise((_, reject) => { fail = reject; }), { cancel() { cancelled.add(task); fail(new Error('cancelled')); } });
    if (sent.push(task) === 3) setTimeout(() => controller.abort(), 0);
    return job;
  } };
  await assert.rejects(collectStateKeys({ ...input, automatic:true, remote, signal:controller.signal }), { name:'AbortError' });
  assert.equal(sent.length, 3);
  assert.equal(cancelled.size, 3);
  // The same through the pool: the worker is idle again and nothing waits.
  const real = workers({ count:1 }), again = new AbortController(), run = real.run.bind(real);
  real.run = task => { const job = run(task); if (real.seen.length === 2) setTimeout(() => again.abort(), 0); return job; };
  await assert.rejects(collectStateKeys({ ...input, automatic:true, remote:real, signal:again.signal }), { name:'AbortError' });
  assert.equal(real.pool.queuedCount, 0);
  real.pool.dispose();
});

test('REG-STATE-SCAN-WORKERS: small programs and explicit JavaScript mode use no worker', async () => {
  const remote = { blocks:3, run() { throw new Error('no worker expected'); } };
  const p = new Program();
  helper(p);
  p.saver('save', [['gold', 0x20], ['level', 0x24], ['exp', 0x28]]).bump('earn', 0x20);
  assert.ok((await collectStateKeys({ ...p.build(), automatic:true, remote })).items.length);
  const before = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  try { assert.equal(await collectStateKeys({ ...input, remote }), null); }
  finally { if (before === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = before; }
});

test('REG-STATE-SCAN-WORKERS: a worker runs only the two block exports, and only whole blocks', () => {
  const task = { name:'hex_state_key_scan', op:0, functions:1, outAt:64, bytes:128, record:16, capacity:1, block:new ArrayBuffer(64) };
  for (const bad of [{ ...task, name:'hex_engine_scratch_reset' }, { ...task, name:'constructor' }, { ...task, block:new ArrayBuffer(56) },
    { ...task, bytes:32 }, { ...task, bytes:2 ** 32 }, task]) {
    assert.throws(() => bridge.wasmEngineBlock(bad), { code:'AUTO_WASM_REQUIRED' });
  }
});

test('REG-STATE-SCAN-WORKERS: the backend offers its scan workers, and none when it has none', async () => {
  const none = new Backend({ scanWorkerFactory:() => scanWorker(bridge, () => 0) });
  assert.equal(none.engineBlockLimit(), 0, 'no file is open');
  assert.equal(none.runEngineBlock({}), null);
  const backend = new Backend({ scanWorkerFactory:() => scanWorker(bridge, () => 0) });
  backend.file = new Blob([new Uint8Array(8)]);
  assert.ok(backend.engineBlockLimit() >= 2);
  const remote = { blocks:backend.engineBlockLimit(), run:task => backend.runEngineBlock(task) };
  assert.equal(plain(await collectCountdowns({ ...input, automatic:true, remote })), plain(local.timers));
  backend.dispose();
  assert.equal(backend.engineBlockLimit(), 0);
});

test('REG-STATE-SCAN-WORKERS: retirement during setup never re-enters the worker engine', () => {
  const owner = getHexEngineExports(), mode = globalThis.HEX_ENGINE;
  for (const name of ['hex_state_key_scan', 'hex_member_scan']) {
    const calls = [], ex = {
      memory:{ buffer:new ArrayBuffer(256) },
      hex_engine_scratch_reset() { calls.push('reset'); },
      hex_engine_scratch_alloc() { calls.push('alloc'); retireEngine(ex); return 64; },
      [name]() { calls.push('scan'); return 0; },
    };
    const task = { name, op:0, functions:1, outAt:64, bytes:128, record:16, capacity:1, block:new ArrayBuffer(64) };
    assert.throws(() => runEngineBlock(ex, task), /scratch_reset_failed/);
    assert.throws(() => runEngineBlock(ex, task), { code:'AUTO_WASM_REQUIRED' });
    assert.deepEqual(calls, ['reset', 'alloc']);
    assert.equal(getHexEngineExports(), owner);
    assert.equal(globalThis.HEX_ENGINE, mode);
  }
});

test('REG-STATE-SCAN-WORKERS: file changes, disposal and abort stop queued and awaited blocks without local replay', async () => {
  for (const reason of ['stale', 'dispose', 'abort']) {
    const ports = [], controller = new AbortController();
    const backend = new Backend({ scanWorkerFactory:() => {
      const port = scanWorker(bridge, () => 25);
      ports.push(port);
      return port;
    } });
    backend.file = new Blob([new Uint8Array(8)]);
    const remote = { blocks:backend.engineBlockLimit(), run:task => backend.runEngineBlock(task) };
    const before = getWasmCallCount('state_key_scan');
    const pending = collectStateKeys({ ...input, automatic:true, remote, signal:controller.signal });
    const pool = backend._scanPool;
    assert.ok(ports.length > 0 && pool.queuedCount > 0);
    if (reason === 'stale') backend.advanceEpoch();
    if (reason === 'abort') controller.abort();
    backend.dispose();
    await assert.rejects(pending, reason === 'dispose' ? { code:'BACKEND_DISPOSED' }
      : { name:reason === 'stale' ? 'StaleRequestError' : 'AbortError' });
    assert.equal(getWasmCallCount('state_key_scan'), before);
    assert.equal(pool.queuedCount, 0);
    assert.ok(ports.every(port => port.dead && !port.onmessage && !port.onerror && !port.onmessageerror));
    assert.equal(backend.runEngineBlock({}), null);
    assert.equal(backend._scanPool, null);
  }
});
