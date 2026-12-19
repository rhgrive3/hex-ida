import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { TilPackManager } from '../js/analysis/types/core/til-pack-manager.js';
import { compileTil1 } from '../js/analysis/types/core/til-binary-compiler.js';
import { IndexedDbTilStorage } from '../js/analysis/types/core/til-storage.js';
import { HexDbWorkerHost } from '../js/cache/hexdb/hexdb-worker.js';

function makeValidTilBytes() {
  return compileTil1({
    packId: 'test.pack',
    types: [],
    symbols: [{ name: 'test_fn', retType: 'int', params: [] }],
  });
}

test('TilPackManager: purgeAllSlots() during async mountPack() prevents ghost mount', async () => {
  let releasePut;
  const putEntered = new Promise((res) => {
    // resolved when storage.put is called
    releasePut = res;
  });
  let finishPut;
  const putGate = new Promise((res) => { finishPut = res; });

  const slowStorage = {
    async put() {
      releasePut();
      await putGate;
      return true;
    },
    async get() { return null; },
  };
  const mountedInResolver = [];
  const fakeResolver = {
    mountPack(slot, view, meta) { mountedInResolver.push({ slot, packId: meta.packId }); },
    unmountPack() {},
    purgePacks() { mountedInResolver.length = 0; },
  };

  const mgr = new TilPackManager({ storage: slowStorage, resolver: fakeResolver });
  const tilBytes = makeValidTilBytes();

  const mountPromise = mgr.mountPack('ghost.pack', tilBytes, { cache: true });
  await putEntered;

  // Synchronous purge while mountPack is suspended in storage.put
  mgr.purgeAllSlots({ releaseTidBases: true });
  finishPut();

  const res = await mountPromise;
  assert.equal(res.cancelled, true);
  assert.equal(res.slot, null);
  assert.equal(mgr.slots.A, null);
  assert.equal(mgr.slots.B, null);
  assert.equal(mountedInResolver.length, 0);
});

test('IndexedDbTilStorage: stale get() completing after delete()/clear() does not resurrect _lastAccessCache', async () => {
  const backing = new Map();
  let triggerStaleGetSuccess = null;

  const mockIdb = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: () => true },
          transaction(_storeName, mode) {
            const tx = {};
            const store = {
              get(k) {
                const r = {};
                if (mode === 'readonly' && k === 'k1' && !triggerStaleGetSuccess) {
                  const snapshot = backing.get(k);
                  triggerStaleGetSuccess = () => {
                    r.result = snapshot;
                    r.onsuccess?.();
                  };
                } else {
                  queueMicrotask(() => {
                    r.result = backing.get(k);
                    r.onsuccess?.();
                  });
                }
                return r;
              },
              getAll() {
                const r = {};
                queueMicrotask(() => {
                  r.result = [...backing.values()];
                  r.onsuccess?.();
                });
                return r;
              },
              put(val) {
                backing.set(val.key, val);
                queueMicrotask(() => tx.oncomplete?.());
              },
              delete(k) {
                backing.delete(k);
                queueMicrotask(() => tx.oncomplete?.());
              },
              clear() {
                backing.clear();
                queueMicrotask(() => tx.oncomplete?.());
              },
            };
            tx.objectStore = () => store;
            return tx;
          },
        };
        req.onsuccess?.();
      });
      return req;
    },
  };

  const storage = new IndexedDbTilStorage({ indexedDBImpl: mockIdb, maxBytes: 1024 * 1024 });
  await storage.put('k1', new Uint8Array([1, 2, 3, 4]));
  assert.equal(storage._lastAccessCache.has('k1'), true);

  // Start a readonly get('k1') that stalls before onsuccess
  const staleGetPromise = storage.get('k1');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(typeof triggerStaleGetSuccess, 'function');

  // Complete delete('k1') while get('k1') is still in flight
  const deleted = await storage.delete('k1');
  assert.equal(deleted, true);
  assert.equal(storage._lastAccessCache.has('k1'), false);

  // Now let the stale get('k1') complete
  triggerStaleGetSuccess();
  await staleGetPromise;
  assert.equal(storage._lastAccessCache.has('k1'), false, 'stale get must not resurrect deleted key in _lastAccessCache');
});

test('HexDbWorkerHost: a step during close reports the pending count after reset', async () => {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const host = new HexDbWorkerHost({ backend: {
    async close() {
      entered();
      await gate;
    },
  } });
  const enqueued = await host.dispatch('converger.enqueue', { kind: 'sig-prop' });
  assert.equal(enqueued.progress.pending, 1, 'the queue must contain work before closing');
  const closing = host.dispatch('close');
  try {
    await started;
    const step = await host.dispatch('converger.step');
    assert.equal(step.reason, 'lifecycle');
    assert.equal(step.processed, 0);
    assert.equal(step.remaining, 0);
    assert.equal(step.remaining, (await host.dispatch('converger.status')).pending);
  } finally {
    release();
    await closing;
    await host.dispose();
  }
});

test('HexDbWorkerHost.dispose() waits for active converger slice before closing backend', async () => {
  const events = [];
  let releaseTask;
  const taskStarted = new Promise((r) => { releaseTask = r; });
  let finishTask;
  const taskGate = new Promise((r) => { finishTask = r; });

  const fakeBackend = {
    tier: 'memory',
    async stats() { return { totalBytes: 0, walBytes: 0 }; },
    async close() { events.push('backend.close'); },
  };

  const host = new HexDbWorkerHost({ backend: fakeBackend });
  host._converger._store = fakeBackend;
  host._converger.enqueue({
    kind: 'sig_prop',
    payload: {},
    run: async () => {
      events.push('slice.start');
      releaseTask();
      await taskGate;
      events.push('slice.end');
    },
  });

  const slicePromise = host.dispatch('converger.step', { budgetMs: 100, maxItems: 1 });
  await taskStarted;

  const disposePromise = host.dispose();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ['slice.start'], 'backend.close must not run before converger slice drains');

  finishTask();
  await Promise.all([slicePromise, disposePromise]);
  assert.deepEqual(events, ['slice.start', 'slice.end', 'backend.close']);
});

test('scan-worker: epoch-less wildcard cancel is pruned when epoch advances', async () => {
  const workerSrc = fs.readFileSync(new URL('../js/scan-worker.js', import.meta.url), 'utf8');
  const posted = [];
  const sandbox = {
    importScripts: () => {},
    self: {
      postMessage: (m) => posted.push(m),
    },
    HexScanCore: {
      async scanStage1Chunk({ isCancelled }) {
        return { cancelled: isCancelled(), ok: true };
      },
    },
    console,
    Number,
    Set,
    Map,
    Promise,
    String,
    Array,
    Object,
    TypeError,
    Error,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(workerSrc, sandbox, { filename: 'scan-worker.js' });

  // Cancel requestId 'shared-req' without epoch in epoch 1
  sandbox.self.onmessage({ data: { t: 'scanStage1', id: 1, epoch: 1, requestId: 'init' } });
  await new Promise((r) => setTimeout(r, 5));
  sandbox.self.onmessage({ data: { t: 'cancel', requestId: 'shared-req' } });

  // Same epoch 1 task with 'shared-req' must be cancelled
  posted.length = 0;
  sandbox.self.onmessage({ data: { t: 'scanStage1', id: 2, epoch: 1, requestId: 'shared-req' } });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(posted.at(-1)?.result?.cancelled, true);

  // Advancing to epoch 2 prunes epoch-1 wildcard cancel so reused 'shared-req' runs normally
  posted.length = 0;
  sandbox.self.onmessage({ data: { t: 'scanStage1', id: 3, epoch: 2, requestId: 'shared-req' } });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(posted.at(-1)?.result?.cancelled, false);
});

test('HexDbWorkerHost: dispose() during in-flight open() closes newly opened backend without leak', async () => {
  let resolveOpen;
  const openGate = new Promise((r) => { resolveOpen = r; });
  let markSelectStarted;
  const selectStarted = new Promise((r) => { markSelectStarted = r; });
  let closedCount = 0;
  const host = new HexDbWorkerHost({ postMessage() {} });
  host._selectAndOpenBackend = async () => {
    markSelectStarted();
    await openGate;
    const fakeBackend = {
      tier: 'memory',
      async stats() { return { totalBytes: 64, walBytes: 0 }; },
      async close() { closedCount += 1; },
    };
    host._backend = fakeBackend;
    host._converger._store = fakeBackend;
    return { tier: 'memory', opened: true };
  };

  const openPromise = host._executeMethod('open', { binaryKey: 'bin1' }, 1);
  await selectStarted;
  await host.dispose();
  resolveOpen();
  await assert.rejects(openPromise, /HEXDB_HOST_DISPOSED/);
  assert.equal(host._disposed, true);
  assert.equal(host._backend, null);
  assert.equal(host._converger._store, null);
  assert.equal(closedCount, 1);
});

test('HexDbWorkerHost: concurrent open() and close() preserve _lifecycleBusy via depth counter', async () => {
  let resolveOpen;
  const openGate = new Promise((r) => { resolveOpen = r; });
  const host = new HexDbWorkerHost({ postMessage() {} });
  host._selectAndOpenBackend = async () => {
    await openGate;
    return { tier: 'memory', opened: true };
  };

  const openPromise = host._executeMethod('open', { binaryKey: 'bin1' }, 1);
  await host._executeMethod('close', {}, 2);
  assert.equal(host._lifecycleBusy, true);
  resolveOpen();
  await openPromise;
  assert.equal(host._lifecycleBusy, false);
});

test('TilPackManager: unmountSlot(A) does not cancel slot B mount and cancelled mount skips storage.put()', async () => {
  const putCalls = [];
  let releasePutA;
  const putAGate = new Promise((r) => { releasePutA = r; });
  const storage = {
    async put(key) {
      putCalls.push(key);
      if (key === 'packA') await putAGate;
      return true;
    },
    async get() { return null; },
  };
  const mgr = new TilPackManager({ storage });
  const bytesA = compileTil1({ packId: 'packA', isCore: false, types: [], functions: [], selectors: [], enums: [], structLayouts: [] });
  const bytesB = compileTil1({ packId: 'packB', isCore: false, types: [], functions: [], selectors: [], enums: [], structLayouts: [] });

  const pA = mgr.mountPack('packA', bytesA, { preferredSlot: 'A' });
  const pB = mgr.mountPack('packB', bytesB, { preferredSlot: 'B' });
  mgr.unmountSlot('A');
  releasePutA();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(Boolean(resA.cancelled), true);
  assert.equal(Boolean(resB.cancelled), false);
  assert.equal(mgr.slots.A, null);
  assert.equal(mgr.slots.B?.packId, 'packB');

  // Cancelled queued mount before storage.put() must not write to storage
  putCalls.length = 0;
  let releasePutC;
  const putCGate = new Promise((r) => { releasePutC = r; });
  let markPutCStarted;
  const putCStarted = new Promise((r) => { markPutCStarted = r; });
  storage.put = async (key) => {
    putCalls.push(key);
    if (key === 'packC') {
      markPutCStarted();
      await putCGate;
    }
    return true;
  };
  const bytesC = compileTil1({ packId: 'packC', isCore: false, types: [], functions: [], selectors: [], enums: [], structLayouts: [] });
  const bytesD = compileTil1({ packId: 'packD', isCore: false, types: [], functions: [], selectors: [], enums: [], structLayouts: [] });
  const pC = mgr.mountPack('packC', bytesC, { preferredSlot: 'A' });
  const pD = mgr.mountPack('packD', bytesD, { preferredSlot: 'A' });
  await putCStarted;
  mgr.purgeAllSlots();
  releasePutC();
  const [resC, resD] = await Promise.all([pC, pD]);
  assert.equal(Boolean(resC.cancelled), true);
  assert.equal(Boolean(resD.cancelled), true);
  assert.deepEqual(putCalls, ['packC']);
});

test('IndexedDbTilStorage: _keyMutationEpoch does not leak unboundedly across evictions', async () => {
  const records = new Map();
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore() {
          return {
            getAll() {
              const req = { result: Array.from(records.values()), onsuccess: null, onerror: null };
              queueMicrotask(() => req.onsuccess?.());
              return req;
            },
            put(rec) {
              records.set(rec.key, rec);
              queueMicrotask(() => tx.oncomplete?.());
            },
            delete(k) {
              records.delete(k);
            },
          };
        },
      };
      return tx;
    },
  };
  const store = new IndexedDbTilStorage({ maxBytes: 100 });
  store._open = async () => fakeDb;
  for (let i = 0; i < 40; i++) {
    await store.put(`pack-${i}`, new Uint8Array(40));
  }
  assert.equal(store._keyMutationEpoch.size, 0);
  assert.equal(store._activeGetsByKey.size, 0);
});
