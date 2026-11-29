import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import { runInSandbox, buildFrameSrcdoc } from '../js/sandbox.js';
import { Backend } from '../js/backend.js';
import { HexDbIdbBackend, IDB_STORE_SHARDS, IDB_STORE_WAL, IDB_STORE_META } from '../js/cache/hexdb/hexdb-idb.js';
import { HexDbWorkerHost } from '../js/cache/hexdb/hexdb-worker.js';
import { ScopedAnalysisWork } from '../js/core/budgets/scoped-work.js';
import { RemoteCanonicalHttpTransport } from '../js/collaboration/remote-transport.js';
import { createProjectOperation } from '../js/collaboration/index.js';
import { NotesIdbBackend } from '../js/platform/notes-idb.js';
import { PluginHost } from '../js/plugins.js';
import { AnalysisCache } from '../js/cache/analysis-cache.js';

function createMockHexDbIdb({ failNextWalPut = false, failNextCheckpointTx = false, failWalPutCount = 0 } = {}) {
  const stores = {
    [IDB_STORE_SHARDS]: new Map(),
    [IDB_STORE_WAL]: new Map(),
    [IDB_STORE_META]: new Map(),
  };
  let remainingWalQuotaFails = failWalPutCount;
  let shouldFailWalPut = failNextWalPut;
  let shouldFailCheckpoint = failNextCheckpointTx;

  const makeReq = (fn) => {
    const req = { onsuccess: null, onerror: null, result: undefined, error: null };
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  };

  const db = {
    objectStoreNames: { contains: (name) => Object.hasOwn(stores, name) },
    onversionchange: null,
    close() {},
    transaction(names) {
      const nameList = Array.isArray(names) ? names : [names];
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        _ops: [],
        _aborted: false,
        objectStore(storeName) {
          const map = stores[storeName];
          return {
            indexNames: { contains: () => false },
            get: (key) => makeReq(() => map.get(key)),
            getAll: () => makeReq(() => [...map.values()]),
            put: (value) => {
              tx._ops.push({ storeName, type: 'put', value });
              return makeReq(() => value);
            },
            delete: (key) => {
              tx._ops.push({ storeName, type: 'delete', key });
              return makeReq(() => undefined);
            },
          };
        },
      };

      const isCheckpoint = nameList.includes(IDB_STORE_SHARDS)
        && nameList.includes(IDB_STORE_WAL)
        && nameList.includes(IDB_STORE_META);
      const isWalOnly = nameList.length === 1 && nameList[0] === IDB_STORE_WAL;

      queueMicrotask(() => {
        queueMicrotask(() => {
          if (isWalOnly && (shouldFailWalPut || remainingWalQuotaFails > 0)) {
            if (remainingWalQuotaFails > 0) remainingWalQuotaFails -= 1;
            shouldFailWalPut = false;
            const err = new Error('QuotaExceededError');
            err.name = 'QuotaExceededError';
            tx.error = err;
            tx.onerror?.();
            return;
          }
          if (isCheckpoint && shouldFailCheckpoint) {
            shouldFailCheckpoint = false;
            const err = new Error('Checkpoint TX failed');
            tx.error = err;
            tx.onerror?.();
            return;
          }
          for (const op of tx._ops) {
            const map = stores[op.storeName];
            if (op.type === 'put') {
              const key = op.storeName === IDB_STORE_SHARDS ? op.value.id : op.value.binaryKey;
              map.set(key, structuredClone(op.value));
            } else if (op.type === 'delete') {
              map.delete(op.key);
            }
          }
          tx.oncomplete?.();
        });
      });
      return tx;
    },
  };

  const factory = {
    open() {
      const req = { result: db, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    factory,
    stores,
    setFailNextWalPut(v) { shouldFailWalPut = v; },
    setFailWalPutCount(n) { remainingWalQuotaFails = n; },
    setFailNextCheckpoint(v) { shouldFailCheckpoint = v; },
  };
}

test('T8-1: runInSandbox resolves with { error } and cleans up when document.body is unavailable', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const addedListeners = new Map();
  const removedListeners = new Map();

  globalThis.window = {
    addEventListener(type, fn) {
      addedListeners.set(type, (addedListeners.get(type) || 0) + 1);
    },
    removeEventListener(type, fn) {
      removedListeners.set(type, (removedListeners.get(type) || 0) + 1);
    },
  };
  globalThis.document = {
    body: null,
    createElement() {
      return {
        hidden: false,
        referrerPolicy: '',
        srcdoc: '',
        setAttribute() {},
        remove() {},
      };
    },
  };

  try {
    const controller = new AbortController();
    const res = await runInSandbox({
      source: 'return 1;',
      mode: 'script',
      api: Object.create(null),
      out: () => {},
      timeout: 5000,
      signal: controller.signal,
    });
    assert.equal(typeof res.error, 'string');
    assert.match(res.error, /document\.body/);
    assert.equal(addedListeners.get('message'), removedListeners.get('message'));
    assert.equal(addedListeners.get('pagehide'), removedListeners.get('pagehide'));
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test('T8-M2: sandbox iframe revokes Blob URL in finally even when new Worker throws', () => {
  const srcdoc = buildFrameSrcdoc();
  assert.match(srcdoc, /try\s*\{\s*worker\s*=\s*new Worker\(url\);\s*\}\s*finally\s*\{\s*URL\.revokeObjectURL\(url\);\s*\}/);
});

test('T8-H1: Backend.call forwards options and _dispatch does not clobber lastRequestId or onProgress', async () => {
  const backend = new Backend();
  const posted = [];
  const fakeWorker = {
    postMessage(msg) { posted.push(msg); },
    terminate() {},
  };
  backend.legacyWorker = fakeWorker;
  backend.formatId = 'macho';

  const searchReq = backend.call('search', { kind: 'text', query: 'foo' }, undefined, () => {});
  const searchId = searchReq.requestId;
  assert.equal(backend.lastRequestId, searchId);

  backend._dispatch({
    regionId: 'r0',
    chunk: 0,
    wantAsm: true,
    key: backend.key('r0', 0),
    gen: backend.gen,
    dispatchedWantAsm: null,
  });

  // Chunk dispatch must not overwrite lastRequestId
  assert.equal(backend.lastRequestId, searchId);
  const chunkPost = posted.find((m) => m.t === 'chunk');
  assert.ok(chunkPost);
  const chunkPending = backend.pending.get(chunkPost.id);
  assert.equal(chunkPending.onProgress, null);

  // Argumentless cancel() must cancel the search request, not the chunk request
  let searchRejected = null;
  searchReq.catch((err) => { searchRejected = err; });
  assert.equal(backend.cancel(), true);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(searchRejected?.name, 'AbortError');
  assert.equal(backend.pending.has(chunkPost.id), true);

  backend.dispose();
});

test('T8-H2: HexDbIdbBackend does not roll back committed WAL on checkpoint failure and does not resurrect evicted keys', async () => {
  // Part A: checkpoint failure after WAL commit must keep committed WAL & memory state
  const mockA = createMockHexDbIdb();
  const dbA = new HexDbIdbBackend({ indexedDB: mockA.factory, binaryKey: 'binA', walMaxBytes: 1 });
  await dbA.open();
  mockA.setFailNextCheckpoint(true);
  await assert.rejects(() => dbA.put('s1', 'k1', new Uint8Array([1, 2, 3])), /Checkpoint TX failed/);
  const afterFail = await dbA.get('s1', 'k1');
  assert.deepEqual(afterFail, new Uint8Array([1, 2, 3]));
  assert.equal(dbA._wal.lastLsn, 1);
  await dbA.close();

  // Part B: quota eviction followed by failed WAL retry must not resurrect IDB-deleted keys in memory
  const mockB = createMockHexDbIdb();
  const dbB = new HexDbIdbBackend({ indexedDB: mockB.factory, binaryKey: 'binB', walMaxBytes: 1024 * 1024 });
  await dbB.open();
  await dbB.put('s1', 'old1', new Uint8Array([10]));
  await dbB.put('s1', 'old2', new Uint8Array([20]));
  await dbB.checkpoint();

  // Fail both initial WAL write and post-eviction retry
  mockB.setFailWalPutCount(2);
  await assert.rejects(() => dbB.put('s1', 'new1', new Uint8Array([30])), /QuotaExceededError/);
  // old1 was physically deleted from IDB during eviction and must NOT be resurrected in memory
  assert.equal(await dbB.get('s1', 'old1'), null);
  assert.equal(mockB.stores[IDB_STORE_SHARDS].has(dbB._recordKey('s1', 'old1')), false);
  // new1 failed WAL commit so it must not exist
  assert.equal(await dbB.get('s1', 'new1'), null);
  await dbB.close();
});

test('T8-H3: ScopedAnalysisWork.await does not emit unhandledRejection when operation rejects after abort', async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  const controller = new AbortController();
  const work = new ScopedAnalysisWork({ signal: controller.signal, limits: { deadlineMs: 5000 } });
  try {
    let rejectOp;
    const p = work.await(() => new Promise((_, reject) => { rejectOp = reject; }));
    await Promise.resolve();
    controller.abort(new Error('caller-abort'));
    await assert.rejects(() => p);
    // Late rejection from losing operation
    rejectOp(new Error('late-op-failure'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0);
  } finally {
    work.dispose();
    process.off('unhandledRejection', onUnhandled);
  }
});

test('T8-H4: RemoteCanonicalHttpTransport does not emit unhandledRejection when fetch rejects after timeout', async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  const keyPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

  let rejectFetch;
  const transport = new RemoteCanonicalHttpTransport({
    endpoint: 'https://example.invalid/collab',
    serverVerificationKey: keyPair.publicKey,
    sessionEncryptionKey: aesKey,
    serverKeyId: 'k1',
    authorizationTimeoutMs: 20,
    fetchImpl: () => new Promise((_, reject) => { rejectFetch = reject; }),
  });

  try {
    await assert.rejects(() => transport.authorizeEnvelope({
      projectIdentity: 'proj-1',
      sessionIdentity: 'sess-1',
      actorIdentity: 'actor-1',
      deviceIdentity: 'dev-1',
      messageId: 'msg-1',
      sequence: 1,
      operations: [createProjectOperation({
        projectIdentity: 'proj-1',
        targetEntityId: 'fn:0x1000',
        factKind: 'name',
        action: 'set',
        payload: 'main',
        authorIdentity: 'actor-1',
        deviceIdentity: 'dev-1',
        provenance: { source: 'remote', transport: 'remote', actorIdentity: 'actor-1' },
      })],
      egress: { userAuthorized: true, rawBinaryBytes: false, derivedDataOnly: true },
    }), /remote-transport-authorization-timeout/);

    // Late rejection from fetchImpl after timeout won the race
    rejectFetch?.(new Error('late-network-abort'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0);
  } finally {
    transport.dispose();
    process.off('unhandledRejection', onUnhandled);
  }
});

test('T8-M1: HexDbWorkerHost clears _converger._store on close, dispose, and failed re-open', async () => {
  const host = new HexDbWorkerHost();
  await host.dispatch('open', { preferredTier: 'memory', binaryKey: 'k1' });
  assert.ok(host.converger._store != null);

  await host.dispatch('close');
  assert.equal(host.converger._store, null);

  await host.dispatch('open', { preferredTier: 'memory', binaryKey: 'k2' });
  assert.ok(host.converger._store != null);

  await assert.rejects(
    () => host.dispatch('open', {
      preferredTier: 'idb',
      strictTier: true,
      binaryKey: 'k3',
      indexedDB: { open() { throw new Error('forced-idb-open-fail'); } },
    }),
    /forced-idb-open-fail/,
  );
  assert.equal(host.converger._store, null);

  await host.dispatch('open', { preferredTier: 'memory', binaryKey: 'k4' });
  assert.ok(host.converger._store != null);
  await host.dispose();
  assert.equal(host.converger._store, null);
});

test('T8-M3: capstone-disasm-worker rejects M._malloc returning 0 without writing to memory address 0', async () => {
  const source = fs.readFileSync(new URL('../js/platform/capstone-disasm-worker.js', import.meta.url), 'utf8');
  const posted = [];
  let wroteToMem = false;
  let mallocCount = 0;

  const sandbox = {
    importScripts() {},
    MCapstone: async () => ({
      ARCH_ARM64: 1,
      MODE_ARM: 0,
      MODE_LITTLE_ENDIAN: 0,
      OPT_SKIPDATA: 1,
      OPT_ON: 1,
      _malloc(size) {
        mallocCount += 1;
        // Succeed for handle (hp=4) and out (out=4), fail (return 0) for decode buffer
        return mallocCount <= 2 ? 100 + mallocCount * 8 : 0;
      },
      _free() {},
      ccall() { return 0; },
      getValue() { return 1; },
      writeArrayToMemory() { wroteToMem = true; },
      UTF8ToString() { return ''; },
    }),
    self: {
      location: { href: 'https://example.invalid/js/platform/capstone-disasm-worker.js' },
      postMessage(msg) { posted.push(msg); },
      onmessage: null,
    },
    URL,
    Uint8Array,
    BigInt,
    Map,
    Set,
    Promise,
    Error,
    Object,
    Math,
    String,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);

  // Scratch path (<= 64 KiB)
  sandbox.self.onmessage({
    data: { id: 1, architecture: 'arm64', address: 0x1000n, bytes: new Uint8Array([0, 0, 0, 0]), priority: 'current' },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wroteToMem, false);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].ok, false);
  assert.match(posted[0].error, /allocation failed/i);

  // Non-scratch path (> 64 KiB)
  sandbox.self.onmessage({
    data: { id: 2, architecture: 'arm64', address: 0x1000n, bytes: new Uint8Array(70 * 1024), priority: 'current' },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(wroteToMem, false);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].ok, false);
  assert.match(posted[1].error, /allocation failed/i);
});

test('T8-M4: NotesIdbBackend rejects onblocked and closes DB if close() raced open()', async () => {
  // Part A: onblocked rejects instead of hanging
  const blockedFactory = {
    open() {
      const req = { onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => req.onblocked?.());
      return req;
    },
  };
  const backendA = new NotesIdbBackend({ indexedDB: blockedFactory });
  await assert.rejects(() => backendA.open(), /blocked/i);

  // Part B: close() called while open() is pending must close the late DB handle and not retain it
  let triggerSuccess;
  let dbClosed = false;
  const lateDb = {
    onversionchange: null,
    onclose: null,
    close() { dbClosed = true; },
  };
  const slowFactory = {
    open() {
      const req = { result: lateDb, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      triggerSuccess = () => req.onsuccess?.();
      return req;
    },
  };
  const backendB = new NotesIdbBackend({ indexedDB: slowFactory });
  const openPromise = backendB.open();
  const closePromise = backendB.close();
  triggerSuccess();
  await assert.rejects(() => openPromise, /closed during open/i);
  await closePromise;
  assert.equal(dbClosed, true);
  assert.equal(backendB._db, null);
});

test('T8-M5: PluginHost remove() and clear() suppress stale async load() resurrection', async () => {
  const prevLS = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  try {
    // Prepare a v1 legacy entry (which forces async install() during load())
    store.set('hex.plugins', JSON.stringify([
      { installationId: 'inst-1', source: 'hex.plugin({ name: "P1", run() {} });', origin: 'test' },
    ]));

    // Case 1: clear() during async load()
    let releaseInstall1;
    const origInstall = PluginHost.prototype.install;
    PluginHost.prototype.install = async function mockedInstall(source, origin, opts = {}) {
      if (opts.fromLoad) {
        await new Promise((r) => { releaseInstall1 = r; });
        if (opts.loadGeneration != null && this._clearGeneration !== opts.loadGeneration) {
          return { ok: true, added: [], installationId: opts.installationId, superseded: true };
        }
      }
      return origInstall.call(this, source, origin, opts);
    };

    try {
      const host1 = new PluginHost({});
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(host1.clear().ok, true);
      releaseInstall1();
      await host1.ready;
      assert.equal(host1.plugins.length, 0);
      assert.equal(host1.installations.size, 0);
    } finally {
      PluginHost.prototype.install = origInstall;
    }

    // Case 2: remove(id) during async load() suppresses that specific plugin ID
    const host2 = new PluginHost({});
    await host2.ready;
    // Simulate a second load pass with a v3 fast-path record after remove('inst-2:0')
    store.set('hex.plugins', JSON.stringify([
      {
        v: 3,
        installationId: 'inst-2',
        source: 'hex.plugin({ name: "P2", run() {} });',
        origin: 'test',
        definitions: [{ index: 0, name: 'P2', description: '' }],
        enabledIndexes: [0],
      },
    ]));
    // Trigger remove before load finishes
    assert.equal(host2.remove('inst-2:0').ok, true);
    assert.equal(host2._removedIds.has('inst-2:0'), true);
    // Directly invoke load() with a valid bound v3 manifest to verify _removedIds suppresses restoration
    const { stableDigest } = await import('../js/core/identity/index.js');
    const src = 'hex.plugin({ name: "P2", run() {} });';
    const defs = [{ index: 0, name: 'P2', description: '' }];
    store.set('hex.plugins', JSON.stringify([
      {
        v: 3,
        installationId: 'inst-2',
        source: src,
        origin: 'test',
        definitions: defs,
        enabledIndexes: [0],
        sourceDigest: stableDigest(src),
        definitionsDigest: stableDigest(defs),
      },
    ]));
    await host2.load();
    assert.equal(host2.plugins.some((p) => p.id === 'inst-2:0'), false);
    assert.equal(host2.installations.has('inst-2'), false);
  } finally {
    globalThis.localStorage = prevLS;
  }
});

test('T8-L1: scan-worker caps cancelledRequests at 4096 and preserves future-epoch cancellations', async () => {
  const source = fs.readFileSync(new URL('../js/scan-worker.js', import.meta.url), 'utf8');
  const posted = [];
  const sandbox = {
    importScripts() {},
    HexScanCore: {
      async scanStage1Chunk() { return { ok: true }; },
    },
    self: {
      postMessage(msg) { posted.push(msg); },
      onmessage: null,
    },
    Set,
    Array,
    Object,
    Number,
    Error,
    String,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source + '\n;globalThis.__debugCancelledRequests = cancelledRequests;', sandbox);

  // Cap at 4096
  for (let i = 0; i < 4500; i++) {
    sandbox.self.onmessage({ data: { t: 'cancel', epoch: 0, requestId: `r-${i}` } });
  }
  assert.equal(sandbox.__debugCancelledRequests.size, 4096);

  // Future epoch cancellation arrives before task for epoch 1
  sandbox.self.onmessage({ data: { t: 'cancel', epoch: 1, requestId: 'early-req' } });
  sandbox.self.onmessage({ data: { t: 'scanStage1', id: 10, epoch: 1, requestId: 'early-req' } });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(posted.length, 1);
  assert.equal(posted[0].ok, true);
  assert.equal(posted[0].result?.cancelled, true);
  // Old epoch 0 entries were pruned when advancing to epoch 1
  assert.equal(sandbox.__debugCancelledRequests.has('0:r-4499'), false);
  assert.equal(sandbox.__debugCancelledRequests.has('1:early-req'), true);
});

test('T8-L2: HexDbIdbBackend uses injective v2 record keys and cleans up legacy record IDs on checkpoint/del/evict', async () => {
  const mock = createMockHexDbIdb();
  // Seed legacy-format record into IDB before open()
  mock.stores[IDB_STORE_SHARDS].set('bin1::legacyShard::legacyKey', {
    id: 'bin1::legacyShard::legacyKey',
    binaryKey: 'bin1',
    shard: 'legacyShard',
    key: 'legacyKey',
    value: new Uint8Array([1, 2]),
  });
  mock.stores[IDB_STORE_SHARDS].set('bin1::delShard::delKey', {
    id: 'bin1::delShard::delKey',
    binaryKey: 'bin1',
    shard: 'delShard',
    key: 'delKey',
    value: new Uint8Array([3, 4]),
  });

  const db = new HexDbIdbBackend({ indexedDB: mock.factory, binaryKey: 'bin1' });
  await db.open();

  // Injective v2 keys: ("a::b", "c") vs ("a", "b::c") must not collide
  await db.put('a::b', 'c', new Uint8Array([11]));
  await db.put('a', 'b::c', new Uint8Array([22]));
  await db.checkpoint();
  assert.notEqual(db._recordKey('a::b', 'c'), db._recordKey('a', 'b::c'));
  assert.deepEqual(await db.get('a::b', 'c'), new Uint8Array([11]));
  assert.deepEqual(await db.get('a', 'b::c'), new Uint8Array([22]));

  // Updating legacy record + checkpoint removes legacy ID and stores v2 ID
  await db.put('legacyShard', 'legacyKey', new Uint8Array([9, 9]));
  await db.del('delShard', 'delKey');
  await db.checkpoint();

  assert.equal(mock.stores[IDB_STORE_SHARDS].has('bin1::legacyShard::legacyKey'), false);
  assert.equal(mock.stores[IDB_STORE_SHARDS].has(db._recordKey('legacyShard', 'legacyKey')), true);
  assert.equal(mock.stores[IDB_STORE_SHARDS].has('bin1::delShard::delKey'), false);
  assert.equal(db._legacyRecordIds.size, 0);

  await db.close();
});

test('T8-L3: AnalysisCache enforces MAX_MEMORY_CACHE_ENTRIES on IDB fallback and updates LRU order on get()', async () => {
  // Part A: IDB fallback enforces 512 cap
  const prefilled = new Map();
  for (let i = 0; i < 512; i++) {
    prefilled.set(`1:unknown:{}:h${i}`, {
      key: `1:unknown:{}:h${i}`,
      schemaVersion: 1,
      analysisIdentity: 'unknown:{}',
      binaryHash: `h${i}`,
      canonicalArtifactId: null,
      updatedAt: Date.now(),
      data: { imports: [i] },
    });
  }
  const failingIdb = {
    open() { throw new Error('idb-broken'); },
  };
  const cacheA = new AnalysisCache({ indexedDB: failingIdb });
  // Trigger fallback via put
  await cacheA.put('h0', { imports: [0] });
  // Fill beyond 512
  for (let i = 1; i <= 520; i++) {
    await cacheA.put(`h${i}`, { imports: [i] });
  }
  assert.equal(cacheA.memory.size, 512);

  // Part B: get() refreshes LRU recency so hot key survives eviction
  const cacheB = new AnalysisCache({ indexedDB: null });
  await cacheB.put('hot', { imports: ['hot'] });
  for (let i = 0; i < 511; i++) {
    await cacheB.put(`cold-${i}`, { imports: [i] });
  }
  // Touch 'hot' so it becomes MRU
  const hotHit = await cacheB.get('hot');
  assert.deepEqual(hotHit, { imports: ['hot'] });
  // Inserting one more entry must evict 'cold-0', NOT 'hot'
  await cacheB.put('extra', { imports: ['extra'] });
  assert.equal(cacheB.memory.size, 512);
  assert.deepEqual(await cacheB.get('hot'), { imports: ['hot'] });
  assert.equal(await cacheB.get('cold-0'), null);
});
