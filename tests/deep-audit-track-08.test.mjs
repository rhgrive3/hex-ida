import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { HexDbIdbBackend } from '../js/cache/hexdb/hexdb-idb.js';
import { HexDbOpfsBackend } from '../js/cache/hexdb/hexdb-opfs.js';
import { HexDbMemoryBackend } from '../js/cache/hexdb/hexdb-memory.js';
import { HexDbConverger, CONVERGER_STATE } from '../js/cache/hexdb/hexdb-converger.js';
import { KnowledgeDB } from '../js/knowledge/index.js';
import { createApi as createScriptApi } from '../js/script.js';
import { ProductWorkspace } from '../js/workspace.js';
import { PlatformPluginRegistry } from '../js/platform/plugin-api-core.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function createStrictMockOpfsRoot() {
  const closedHandles = [];
  const makeDir = () => {
    const subdirs = new Map();
    const files = new Map();
    return {
      subdirs,
      files,
      async getDirectoryHandle(name, { create = false } = {}) {
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
          throw new TypeError(`Invalid OPFS directory segment: ${name}`);
        }
        if (!subdirs.has(name)) {
          if (!create) throw new Error(`NotFoundError: ${name}`);
          subdirs.set(name, makeDir());
        }
        return subdirs.get(name);
      },
      async getFileHandle(name, { create = false } = {}) {
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
          throw new TypeError(`Invalid OPFS file segment: ${name}`);
        }
        if (!files.has(name)) {
          if (!create) throw new DOMException(name, 'NotFoundError');
          files.set(name, { data: new Uint8Array(0) });
        }
        const entry = files.get(name);
        return {
          async createSyncAccessHandle() {
            let closed = false;
            return {
              get closed() { return closed; },
              getSize() { return entry.data.byteLength; },
              read(buf, { at = 0 } = {}) {
                const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                const avail = Math.max(0, Math.min(view.byteLength, entry.data.byteLength - at));
                view.set(entry.data.subarray(at, at + avail), 0);
                return avail;
              },
              write(buf, { at = 0 } = {}) {
                const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
                const needed = at + view.byteLength;
                if (needed > entry.data.byteLength) {
                  const next = new Uint8Array(needed);
                  next.set(entry.data, 0);
                  entry.data = next;
                }
                entry.data.set(view, at);
                return view.byteLength;
              },
              truncate(size) {
                const next = new Uint8Array(size);
                next.set(entry.data.subarray(0, Math.min(size, entry.data.byteLength)), 0);
                entry.data = next;
              },
              flush() {},
              close() {
                if (!closed) {
                  closed = true;
                  closedHandles.push(name);
                }
              },
            };
          },
        };
      },
    };
  };
  const root = makeDir();
  root.closedHandles = closedHandles;
  return root;
}

function createMockIndexedDB({ failCheckpointOnce = false } = {}) {
  const stores = {
    shards: new Map(),
    wal: new Map(),
    meta: new Map(),
  };
  let closeCalls = 0;
  let checkpointQuotaFailed = false;

  const makeReq = (result) => {
    const req = { result, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => req.onsuccess?.({ target: req }));
    return req;
  };

  const factory = {
    stores,
    get closeCalls() { return closeCalls; },
    open(_name, _version) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      const db = {
        objectStoreNames: {
          contains: (n) => Object.prototype.hasOwnProperty.call(stores, n),
        },
        createObjectStore(n) {
          if (!stores[n]) stores[n] = new Map();
          return {
            indexNames: { contains: () => true },
            createIndex() {},
          };
        },
        close() { closeCalls += 1; },
        transaction(names, _mode) {
          const isCheckpointTx = _mode === 'readwrite' && Array.isArray(names) && names.includes('shards') && names.includes('wal') && names.includes('meta');
          const ops = [];
          const tx = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore(storeName) {
              const map = stores[storeName];
              return {
                indexNames: { contains: () => false },
                put(val) {
                  ops.push(() => {
                    const key = storeName === 'shards' ? val.id : val.binaryKey;
                    map.set(key, structuredClone(val));
                  });
                  return makeReq(undefined);
                },
                delete(key) {
                  ops.push(() => map.delete(key));
                  return makeReq(undefined);
                },
                get(key) { return makeReq(map.has(key) ? structuredClone(map.get(key)) : undefined); },
                getAll() { return makeReq([...map.values()].map((v) => structuredClone(v))); },
              };
            },
          };
          setTimeout(() => {
            if (failCheckpointOnce && isCheckpointTx && !checkpointQuotaFailed) {
              checkpointQuotaFailed = true;
              const err = new Error('Quota exceeded');
              err.name = 'QuotaExceededError';
              tx.error = err;
              tx.onerror?.({ target: tx });
              return;
            }
            for (const fn of ops) fn();
            tx.oncomplete?.({ target: tx });
          }, 0);
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
  return factory;
}

test('N8-1: HexDbIdbBackend._checkpointUnlocked refreshes dirtySnapshot after QuotaExceededError eviction', async () => {
  const idb = createMockIndexedDB({ failCheckpointOnce: true });
  const backend = new HexDbIdbBackend({ indexedDB: idb, binaryKey: 'bin-n8-1' });
  await backend.open();
  await backend.put('temp_shard', 'k1', ENC.encode('v1'));
  await backend.put('temp_shard', 'k2', ENC.encode('v2'));
  await backend.put('temp_shard', 'k3', ENC.encode('v3'));
  await backend.put('temp_shard', 'k4', ENC.encode('v4'));

  await backend.checkpoint();

  // At least one oldest key was evicted during quota retry and must NOT be re-written to IDB shards
  const memK1 = await backend.get('temp_shard', 'k1');
  assert.equal(memK1, null, 'k1 should be evicted from memory');
  const idbHasK1 = [...idb.stores.shards.values()].some((r) => r.key === 'k1');
  assert.equal(idbHasK1, false, 'evicted k1 must not be re-written to IDB shards on quota retry');
  await backend.close();
});

test('N8-2: HexDbOpfsBackend.open closes previous handles when switching binaryKey without close()', async () => {
  const rootDir = createStrictMockOpfsRoot();
  const backend = new HexDbOpfsBackend({ rootDir, binaryKey: 'bin_first' });
  await backend.open();
  await backend.put('s1', 'k1', ENC.encode('first-val'));
  await backend.checkpoint();
  assert.equal((await backend.stats()).checkpointGeneration, 1);

  // Re-open with a different binaryKey without calling close()
  await backend.open({ binaryKey: 'bin_second' });
  assert.ok(rootDir.closedHandles.length >= 2, 'previous OPFS sync handles must be closed on reopen');
  assert.equal(await backend.get('s1', 'k1'), null, 'bin_second must not read bin_first data');
  assert.equal((await backend.stats()).checkpointGeneration, 0, 'checkpointGeneration must reset for empty bin_second');

  await backend.put('s1', 'k1', ENC.encode('second-val'));
  await backend.checkpoint();
  await backend.close();

  // Verify bin_first remained intact
  const verifyFirst = new HexDbOpfsBackend({ rootDir, binaryKey: 'bin_first' });
  await verifyFirst.open();
  assert.equal(DEC.decode(await verifyFirst.get('s1', 'k1')), 'first-val');
  await verifyFirst.close();
});

test('N8-3: HexDbOpfsBackend handles dot segments and avoids shard/binaryKey collisions', async () => {
  const rootDir = createStrictMockOpfsRoot();

  // "." and ".." must not throw TypeError in strict OPFS and must remain distinct
  const dot1 = new HexDbOpfsBackend({ rootDir, binaryKey: '.' });
  await dot1.open();
  await dot1.put('a/b', 'k', ENC.encode('slash'));
  await dot1.put('a:b', 'k', ENC.encode('colon'));
  const long1 = `${'x'.repeat(130)}_1`;
  const long2 = `${'x'.repeat(130)}_2`;
  await dot1.put(long1, 'k', ENC.encode('long-1'));
  await dot1.put(long2, 'k', ENC.encode('long-2'));
  await dot1.checkpoint();
  await dot1.close();

  const dot2 = new HexDbOpfsBackend({ rootDir, binaryKey: '..' });
  await dot2.open();
  assert.equal(await dot2.get('a/b', 'k'), null, '".." must not collide with "."');
  await dot2.put('a/b', 'k', ENC.encode('dotdot'));
  await dot2.checkpoint();
  await dot2.close();

  const reopen = new HexDbOpfsBackend({ rootDir, binaryKey: '.' });
  await reopen.open();
  assert.equal(DEC.decode(await reopen.get('a/b', 'k')), 'slash');
  assert.equal(DEC.decode(await reopen.get('a:b', 'k')), 'colon');
  assert.equal(DEC.decode(await reopen.get(long1, 'k')), 'long-1');
  assert.equal(DEC.decode(await reopen.get(long2, 'k')), 'long-2');
  await reopen.close();
});

test('N8-4: js/worker-legacy.js updates currentEpoch synchronously on open and chains non-open requests', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/worker-legacy.js'), 'utf8');
  assert.match(src, /const task = isOpen \? openChain\.then\(run, run\) : openChain\.then\(run\);/);
  assert.match(src, /if \(isOpen\) openChain = task\.then\(\(\) => undefined, \(\) => undefined\);/);

  // Observe admission before yielding, not the spelling of the epoch assignment.
  const entry = new URL('../js/worker.js', import.meta.url);
  const replies = [];
  const worker = vm.createContext({
    URL, TextDecoder, TextEncoder, console, setTimeout, clearTimeout,
    location: { href: entry.href },
    postMessage(message) { replies.push(message); },
    importScripts(...paths) {
      for (const name of paths) {
        if (name === '../capstone.js') continue; // Raw text reads do not need the external engine.
        vm.runInContext(fs.readFileSync(new URL(name, entry), 'utf8'), worker, { filename: name });
      }
    },
  });
  worker.self = worker;
  worker.importScripts('./worker.js');
  const send = data => worker.onmessage({ data });
  const opening = send({ t: 'open', id: 1, epoch: 8, file: new Blob(['live']) });
  assert.equal(vm.runInContext('currentEpoch', worker), 8);
  const stale = send({ t: 'open', id: 2, epoch: 7, file: new Blob(['old']) });
  assert.equal(vm.runInContext('currentEpoch', worker), 8);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 2);
  assert.equal(replies[0].t, 'err');
  assert.match(replies[0].error, /Stale/);
  const read = send({ t: 'chunk', id: 3, regionId: 'raw', chunk: 0 });
  await Promise.all([opening, stale, read]);
  assert.deepEqual(replies.map(m => [m.id, m.epoch, m.t]), [[2, 7, 'err'], [1, 8, 'ok'], [3, 8, 'ok']]);
  assert.equal(DEC.decode(replies[2].result.bytes), 'live');
});

test('N8-5: js/platform/worker.js scanStrings detects cap overflow accurately (out.length <= cap / > cap)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/platform/worker.js'), 'utf8');
  assert.match(src, /while \(pos < total && out\.length <= cap\)/);
  assert.match(src, /if \(n <= 0\) \{ flush\(\); if \(out\.length > cap\) break; continue; \}/);
  assert.match(src, /const isCapped = out\.length > cap;/);
});

test('N8-6: js/script.js api.functions handles >130,000 functions without stack overflow', () => {
  const bigList = Array.from({ length: 135000 }, (_, i) => ({ name: `fn_${i}`, addr: BigInt(0x1000 + i * 4), size: 4 }));
  const app = {
    store: { get: (k) => (k === 'regions' ? [{ name: '__text', exec: true, va: 0x1000n, size: 0x100000 }] : null) },
    symbols: {
      funcs: bigList,
      functionStartsComplete: true,
      functionList: (_r, limit) => bigList.slice(0, limit),
    },
  };
  const { api } = createScriptApi(app, [], { signal: null });
  const rows = api.functions(150000);
  assert.equal(rows.length, 135000);
  assert.equal(rows.complete, true);
});

test('N8-7: HexDbConverger.runSlice respects dispose() and pause() invoked mid-task', async () => {
  let checkpoints = 0;
  const mockStore = { checkpoint: async () => { checkpoints += 1; } };

  // Case 1: dispose() called inside task -> no post-loop checkpoint, state stays DISPOSED
  const c1 = new HexDbConverger({ store: mockStore, checkpointEveryBatches: 1 });
  c1.enqueue({
    kind: 'sig_prop',
    run: async () => {
      await Promise.resolve();
      c1.dispose();
    },
  });
  await c1.runSlice({ maxItems: 4 });
  assert.equal(checkpoints, 0, 'disposed converger must not trigger checkpoint');
  assert.equal(c1.state, CONVERGER_STATE.DISPOSED, 'disposed converger must remain DISPOSED, not CONVERGED');

  // Case 2: pause() called inside task 1 -> task 2 must not execute in the same slice
  let task2Ran = false;
  const c2 = new HexDbConverger({ store: mockStore, checkpointEveryBatches: 1 });
  c2.enqueue({
    kind: 'sig_prop',
    run: async () => {
      await Promise.resolve();
      c2.pause();
    },
  });
  c2.enqueue({
    kind: 'sig_prop',
    run: async () => { task2Ran = true; },
  });
  await c2.runSlice({ maxItems: 4 });
  assert.equal(task2Ran, false, 'paused converger must stop processing remaining items in slice');
  assert.equal(c2.state, CONVERGER_STATE.PAUSED_MANUAL);
  assert.equal(checkpoints, 0, 'manually paused converger must not checkpoint');
});

test('HexDbConverger: start clears a stale manual-pause status even with an empty queue', async () => {
  const c = new HexDbConverger();
  try {
    c.pause();
    assert.equal(c.state, CONVERGER_STATE.PAUSED_MANUAL);
    c.start();
    assert.equal(c.state, CONVERGER_STATE.IDLE);
    c.stop();
    c.enqueue({ kind: 'sig-prop', run() {} });
    await c.runSlice();
    c.pause();
    c.start();
    assert.equal(c.state, CONVERGER_STATE.CONVERGED);
    assert.equal(c.completedCount, 1);
  } finally {
    c.dispose();
  }
});

test('HexDbConverger: a manual pause survives overlapping foreground and pressure signals', async () => {
  const c = new HexDbConverger();
  let second = 0;
  try {
    c.enqueue({ kind: 'sig-prop', run() {
      c.notifyForegroundStart();
      c.pauseForPressure();
      c.pause();
    } });
    c.enqueue({ kind: 'sig-prop', run() { second++; } });
    assert.equal((await c.runSlice(100, 2)).state, CONVERGER_STATE.PAUSED_FOREGROUND);
    assert.equal((await c.runSlice()).state, CONVERGER_STATE.PAUSED_FOREGROUND);
    c.notifyForegroundEnd();
    assert.equal(c.state, CONVERGER_STATE.PAUSED_PRESSURE);
    c.resumeFromPressure();
    assert.equal(c.state, CONVERGER_STATE.PAUSED_MANUAL);
    assert.equal((await c.runSlice()).processed, 0);
    assert.equal(second, 0);
    c.resume();
    assert.equal((await c.runSlice()).processed, 1);
    assert.equal(second, 1);
    assert.equal(c.state, CONVERGER_STATE.CONVERGED);
  } finally {
    c.dispose();
  }
});

test('N8-8: HexDbIdbBackend.open closes previous IDBDatabase before reopening', async () => {
  const idb = createMockIndexedDB();
  const backend = new HexDbIdbBackend({ indexedDB: idb, binaryKey: 'b1' });
  await backend.open();
  assert.equal(idb.closeCalls, 0);
  await backend.open({ binaryKey: 'b2' });
  assert.equal(idb.closeCalls, 1, 're-open must close the previous IDBDatabase handle');
  await backend.close();
  assert.equal(idb.closeCalls, 2);
});

test('N8-9: HexDbMemoryBackend.batch validates all ops before mutating (all-or-nothing)', async () => {
  const mem = new HexDbMemoryBackend();
  await mem.open();
  await assert.rejects(
    () => mem.batch([
      { op: 'put', shard: 's1', key: 'k1', value: ENC.encode('should-not-commit') },
      { op: 'bogus_op', shard: 's1', key: 'k2' },
    ]),
    TypeError,
  );
  assert.equal(await mem.get('s1', 'k1'), null, 'k1 must not be partially committed on batch validation error');
  assert.equal((await mem.stats()).walLsn, 0, 'WAL LSN must remain 0 on failed batch');
  await mem.close();
});

test('N8-10: KnowledgeStore.#dbOpen clears _dbOpenPromise on synchronous indexedDB.open throw', async () => {
  let attempts = 0;
  const mockIdb = {
    open() {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('Private browsing blocked');
        err.name = 'SecurityError';
        throw err;
      }
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      const db = {
        close() {},
        transaction() {
          const tx = {
            oncomplete: null,
            onerror: null,
            objectStore: () => ({
              clear: () => { const r = { result: undefined, onsuccess: null }; queueMicrotask(() => r.onsuccess?.()); return r; },
            }),
          };
          queueMicrotask(() => tx.oncomplete?.());
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  const ks = new KnowledgeDB({ indexedDB: mockIdb });
  await assert.rejects(() => ks.clear(), /Private browsing blocked/);
  assert.equal(ks._dbOpenPromise, null, '_dbOpenPromise must be cleared after synchronous open() throw');
  await ks.clear();
  assert.equal(attempts, 2);
});

test('N8-11: js/sandbox.js Host MAX_RPC_CONCURRENT matches Worker MAX_OUTSTANDING_RPC (16)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/sandbox.js'), 'utf8');
  const hostMatch = src.match(/const MAX_RPC_CONCURRENT = (\d+);/);
  const workerMatch = src.match(/const MAX_OUTSTANDING_RPC = (\d+);/);
  assert.ok(hostMatch && workerMatch);
  assert.equal(Number(hostMatch[1]), 16);
  assert.equal(Number(workerMatch[1]), 16);
});

test('N8-12: ProductWorkspace.diff does not abort Caller B when Caller A aborts shared diff', async () => {
  let releaseRecog;
  let capturedSignal = null;
  const recogGate = new Promise((r) => { releaseRecog = r; });
  const fakeApp = {
    ensureRecognition: async ({ signal }) => {
      capturedSignal = signal;
      await recogGate;
    },
    symbols: { funcs: [], functionStartsComplete: true },
  };
  const ws = new ProductWorkspace(fakeApp);
  ws.identity = { hash: 'curr', metadata: { architecture: 'arm64', name: 'curr' } };
  ws.baseline = {
    hash: 'base',
    architecture: 'arm64',
    info: { name: 'base' },
    functions: { complete: true, total: 0, count: 0, truncationReason: null, evidenceProfile: 'fast', items: [] },
  };

  const ctrlA = new AbortController();
  const ctrlB = new AbortController();
  const pA = ws.diff({ signal: ctrlA.signal });
  const pB = ws.diff({ signal: ctrlB.signal });

  // Abort Caller A only — shared signal must NOT abort while Caller B is still waiting
  ctrlA.abort();
  await assert.rejects(() => pA, (e) => e?.name === 'AbortError');
  assert.equal(capturedSignal.aborted, false, 'shared diff signal must remain active while Caller B is waiting');

  // Now abort Caller B too — all waiters gone -> shared signal aborts
  ctrlB.abort();
  await assert.rejects(() => pB, (e) => e?.name === 'AbortError');
  assert.equal(capturedSignal.aborted, true, 'shared diff signal must abort once all coalesced callers abort');
  releaseRecog();
});

test('N8-13: js/platform/capstone-probe-worker.js guards M._malloc(4) returning 0', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/platform/capstone-probe-worker.js'), 'utf8');
  assert.match(src, /const hp = M\._malloc\(4\);\s*\n\s*if \(!hp\) return false;/);
  assert.match(src, /finally \{ if \(hp\) M\._free\(hp\); \}/);
});

test('N8-14: js/apple/objc-metadata.js avoids spread-push on unbounded imports array', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/apple/objc-metadata.js'), 'utf8');
  assert.doesNotMatch(src, /out\.push\(\.\.\.imports\)/);
  assert.match(src, /for \(let i = 0; i < imports\.length; i\+\+\) out\.push\(imports\[i\]\);/);
});

test('N8-15: Track 8 deterministic sorting uses code-point comparison instead of localeCompare', () => {
  const files = [
    'js/platform/plugin-api-core.js',
    'js/apple/objc-runtime.js',
    'js/apple/selector-stubs.js',
    'js/knowledge/phase12-recognition.js',
    'js/linkage.js',
    'js/phase12/package-envelope.js',
    'js/semantic.js',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\.localeCompare\(/, `${rel} must not use locale-dependent localeCompare()`);
  }
  const reg = new PlatformPluginRegistry();
  const makeManifest = (id) => ({
    id,
    name: id,
    version: '1.0.0',
    apiVersion: '2.0.0',
    supportedTargets: ['arm64'],
    contributions: [{ type: 'analyzer', id: `${id}-an`, contractVersion: '1.0.0' }],
  });
  reg.registerPlugin(makeManifest('a-plugin'), { 'a-plugin-an': { analyze: () => ({}) } });
  reg.registerPlugin(makeManifest('Z-plugin'), { 'Z-plugin-an': { analyze: () => ({}) } });
  const ids = reg.listPlugins().map((p) => p.id);
  assert.deepEqual(ids, ['Z-plugin', 'a-plugin'], 'code-point order puts uppercase Z before lowercase a');
});

test('HexDbConverger: pressure preserves a quiescent state until work is queued', async () => {
  for (const previousWork of [false, true]) {
    const c = new HexDbConverger();
    try {
      let runs = 0;
      const enqueue = () => c.enqueue({ run: () => { runs++; } });
      if (previousWork) {
        enqueue();
        assert.equal((await c.runSlice()).processed, 1);
      }
      const quiescent = previousWork ? CONVERGER_STATE.CONVERGED : CONVERGER_STATE.IDLE;
      c.pauseForPressure();
      assert.equal(c.state, quiescent);
      c.pause();
      assert.equal(c.state, quiescent);
      const slice = await c.runSlice();
      assert.deepEqual([slice.processed, slice.state, slice.reason], [0, quiescent, 'pressure']);
      c.resume();
      assert.equal(c.state, quiescent);
      enqueue();
      assert.equal(c.state, CONVERGER_STATE.PAUSED_PRESSURE);
      assert.equal((await c.runSlice()).processed, 0);
      c.resumeFromPressure();
      assert.equal((await c.runSlice()).processed, 1);
      assert.equal(runs, previousWork ? 2 : 1);
    } finally {
      c.dispose();
    }
  }
});
