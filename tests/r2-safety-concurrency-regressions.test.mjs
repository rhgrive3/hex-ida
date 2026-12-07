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
  const workerSrc = fs.readFileSync(path.resolve('js/scan-worker.js'), 'utf8');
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
