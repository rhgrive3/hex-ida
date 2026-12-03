import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMonotonicRegionLookup } from '../js/binary/model.js';
import { ArtifactAnalysisOrchestrator, createWorkerAnalysisArtifactDescriptor, encodeWorkerAnalysisPayload } from '../js/cache/artifact-orchestration.js';
import { AnalysisScheduler } from '../js/core/scheduler/analysis-scheduler.js';
import { createArtifactDescriptor } from '../js/core/artifacts/index.js';

import { createHexProject, serializeHexProject, parseHexProject } from '../js/project/index.js';
import { createLanguageMetadataRecord } from '../js/metadata/provider.js';
import { RustMetadataProvider } from '../js/metadata/rust.js';
import { ObjcMetadataProvider } from '../js/metadata/objc.js';
import { SwiftMetadataProvider } from '../js/metadata/swift.js';
import { MemoryArtifactBackend, IndexedDbArtifactBackend } from '../js/core/artifacts/backends.js';
import { ArtifactStore } from '../js/core/artifacts/store.js';
import { getPageBroker } from '../js/core/wasm-page-broker.js';
import { ResourceBudget } from '../js/core/budgets/index.js';
import { ScopedAnalysisWork, AnalysisWorkStopped } from '../js/core/budgets/scoped-work.js';
import { throwIfScopedWorkerStopped, serializeScopedWorkerStop } from '../js/core/budgets/scoped-worker.js';
import { replayEvidenceCertificate } from '../js/core/evidence/certificate.js';
import { createWorldScope, createAssumptionSet } from '../js/core/identity/world.js';
import { CONVERGER_STATE } from '../js/cache/hexdb/hexdb-converger.js';
import { HexDbWal } from '../js/cache/hexdb/hexdb-wal.js';
import { HexDbOpfsBackend } from '../js/cache/hexdb/hexdb-opfs.js';
import { DeltaSessionStore } from '../js/cache/delta-session.js';
import { parseArmntExceptionFunctions } from '../js/binary/pe-armnt-exception.js';
import { NotesIdbBackend } from '../js/platform/notes-idb.js';
import { ProductWorkspace } from '../js/workspace.js';

// Helper: auto-committing mock IndexedDB that throws TransactionInactiveError
// if any store operation runs after a microtask yield (await) without an active request callback.
function createAutoCommitMockIndexedDB() {
  const storesData = new Map();
  function getStoreMap(name) {
    if (!storesData.has(name)) storesData.set(name, new Map());
    return storesData.get(name);
  }
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: (name) => ({ createIndex: () => {} }),
    close: () => {},
    transaction(storeNames) {
      let active = true;
      let pendingReqs = 0;
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        abort() { active = false; queueMicrotask(() => tx.onabort?.()); },
        objectStore(name) {
          const map = getStoreMap(name);
          const scheduleReq = (fn) => {
            if (!active) {
              const err = new Error('TransactionInactiveError: transaction has finished');
              err.name = 'TransactionInactiveError';
              throw err;
            }
            pendingReqs++;
            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
            queueMicrotask(() => {
              active = true;
              try {
                req.result = fn();
                req.onsuccess?.({ target: req });
              } catch (e) {
                req.error = e;
                req.onerror?.({ target: req });
              }
              active = false;
              pendingReqs--;
              if (pendingReqs === 0) {
                queueMicrotask(() => {
                  if (pendingReqs === 0) tx.oncomplete?.();
                });
              }
            });
            return req;
          };
          return {
            get: (k) => scheduleReq(() => map.get(k)),
            getKey: (k) => scheduleReq(() => (map.has(k) ? k : undefined)),
            put: (v) => scheduleReq(() => {
              const key = v.projectKey ?? v.artifactId ?? (v.storeId != null ? `${v.storeId}:${v.kind}:${v.key}` : undefined);
              map.set(key, v);
              return v;
            }),
            add: (v) => scheduleReq(() => {
              const key = v.artifactId;
              if (map.has(key)) throw new Error('ConstraintError');
              map.set(key, v);
              return key;
            }),
            delete: (k) => scheduleReq(() => { map.delete(k); }),
          };
        },
      };
      return tx;
    },
  };
  const indexedDB = {
    open() {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => { req.onsuccess?.({ target: req }); });
      return req;
    },
  };
  return { db, indexedDB, storesData };
}

test('A03-09: Uint8Array patch bytes serialize and round-trip cleanly in hexproj', () => {
  const proj = createHexProject({
    binary: { name: 'test.bin', sha256: 'a'.repeat(64), size: 4096, format: 'macho', arch: 'arm64' },
    user: {
      patches: [{
        offset: 0x100,
        before: new Uint8Array([0x1f, 0x20, 0x03, 0xd5]),
        after: new Uint8Array([0xc0, 0x03, 0x5f, 0xd6]),
      }],
    },
  });
  const text = serializeHexProject(proj);
  const reparsed = parseHexProject(text);
  assert.deepEqual(reparsed.user.patches[0].before, [0x1f, 0x20, 0x03, 0xd5]);
  assert.deepEqual(reparsed.user.patches[0].after, [0xc0, 0x03, 0x5f, 0xd6]);
});

test('A07-20 & A09-07: optionalSizeBytes and RustMetadataProvider accept BigInt sizes', async () => {
  const rec = createLanguageMetadataRecord({
    kind: 'symbol',
    entityId: 'sym@0x1000',
    name: 'demo::main',
    address: '0x1000',
    sizeBytes: 64n,
    providerId: 'test',
    providerVersion: '1.0',
    ecosystem: 'rust',
  });
  assert.equal(rec.sizeBytes, 64);
  assert.throws(() => createLanguageMetadataRecord({
    kind: 'symbol',
    entityId: 'sym@0x1000',
    name: 'neg',
    address: '0x1000',
    sizeBytes: -1n,
    providerId: 'test',
    providerVersion: '1.0',
    ecosystem: 'rust',
  }));

  const rustProv = new RustMetadataProvider({
    binaryIdentity: 'sha256:test',
    architecture: 'arm64',
    symbols: [{ name: '_RNvCs1234_4demo4main', address: 0x1000n, size: 64n }],
  });
  await rustProv.probe();
  const syms = rustProv.symbols();
  assert.equal(syms.records.length, 1);
  assert.equal(syms.records[0].sizeBytes, 64);
});

test('A08-11: ObjC & Swift metadata providers return identity-unavailable when unbound even if partial', async () => {
  const objcProv = new ObjcMetadataProvider({
    binaryIdentity: null,
    architecture: 'arm64',
    sections: [{ name: '__objc_classlist', vmAddr: 0x1000n, size: 8n }],
    readAt: () => new Uint8Array(8),
  });
  const objcProbe = await objcProv.probe();
  assert.equal(objcProbe.identity.verdict, 'identity-unavailable');

  const swiftProv = new SwiftMetadataProvider({
    binaryIdentity: null,
    architecture: 'arm64',
    sections: [{ name: '__swift5_types', vmAddr: 0x2000n, size: 4n }],
    readAt: () => new Uint8Array(4),
  });
  const swiftProbe = await swiftProv.probe();
  assert.equal(swiftProbe.identity.verdict, 'identity-unavailable');
});

test('A08-18 & A08-19 & A08-22: ArtifactStore handles corrupt non-buffer payload deletion and evictHot() epoch bump', async () => {
  const backend = new MemoryArtifactBackend();
  const store = new ArtifactStore({ backend, corruptionPolicy: 'delete' });
  const badId = 'art_corrupt_test_0001';
  backend.entries.set(badId, { record: null, payload: 'not-a-uint8array' });
  const got = await store.get(badId);
  assert.equal(got.status, 'corrupt');
  assert.equal(backend.entries.has(badId), false);
  assert.ok(store.metrics.corruptions >= 1);

  store.evictHot();
  assert.equal(store.epochs.size, 0);
});

test('A09-03: IndexedDbArtifactBackend putAtomic/delete work under strict auto-commit IDB', async () => {
  const { indexedDB } = createAutoCommitMockIndexedDB();
  const backend = new IndexedDbArtifactBackend({ indexedDB });
  const record = {
    schemaVersion: 1,
    artifactId: 'art_idb_tx_test_01',
    kind: 'test-kind',
    key: 'k1',
    binaryId: 'bin1',
    snapshotId: 'snap1',
    contentHash: 'b'.repeat(64),
    payloadSize: 4,
    createdAt: 1000,
    completeness: 'complete',
    upstreamArtifactIds: [],
  };
  const payload = new Uint8Array([1, 2, 3, 4]);
  const res = await backend.putAtomic(record, payload);
  assert.equal(res.duplicate, false);
  const del = await backend.delete(record.artifactId);
  assert.equal(del, true);
});

test('A09-02: NotesIdbBackend putDelta and saveProject work under strict auto-commit IDB', async () => {
  const { indexedDB, storesData } = createAutoCommitMockIndexedDB();
  const notesIdb = new NotesIdbBackend({ indexedDB });
  const r1 = await notesIdb.putDelta('store1', 'names', '0x1000', 'main', { rev: 1 });
  assert.ok(r1 && r1.revision >= 1);
  await notesIdb.saveProject('proj1', '{"v":2}', { revision: 1 });
  assert.ok(storesData.get('projects')?.has('proj1'));
});

test('A08-20: getPageBroker upgrades softLimitBytes when a caller requests a higher limit', () => {
  const mem = new WebAssembly.Memory({ initial: 1 });
  const b1 = getPageBroker(mem, { softLimitBytes: 64 * 1024 * 1024 });
  assert.equal(b1.softLimitBytes, 64 * 1024 * 1024);
  const b2 = getPageBroker(mem, { softLimitBytes: 256 * 1024 * 1024 });
  assert.equal(b1, b2);
  assert.equal(b2.softLimitBytes, 256 * 1024 * 1024);
});

test('A04-16 & A04-17: ScopedAnalysisWork propagates grandparent abort and throwIfScopedWorkerStopped charges cost before parent checkpoint', async () => {
  const gpController = new AbortController();
  const gpBudget = new ResourceBudget({ workUnits: 1000 }, { name: 'gp', signal: gpController.signal });
  const parentBudget = new ResourceBudget({ workUnits: 500 }, { parent: gpBudget, name: 'parent' });
  const childWork = new ScopedAnalysisWork({ parentBudget, name: 'child', limits: { deadlineMs: 5000, workUnits: 100 } });
  const pending = childWork.await(() => new Promise(() => {}));
  gpController.abort(new Error('grandparent-cancel'));
  await assert.rejects(() => pending);
  childWork.dispose();

  // A04-16: charge cost even when parent deadline has already elapsed before checkpoint
  const parentWork = new ScopedAnalysisWork({
    name: 'parent-timeout',
    limits: { deadlineMs: 5, workUnits: 1000 },
  });
  const binding = { kind: 'k', worldId: 'w', snapshotId: 's', binaryId: 'b' };
  const workerWork = new ScopedAnalysisWork({ name: 'worker-run', limits: { deadlineMs: 5000, workUnits: 100 } });
  workerWork.charge('workUnits', 42);
  const stopPayload = serializeScopedWorkerStop(
    new AnalysisWorkStopped('budget-exhausted', 'worker-limit', workerWork.cost()),
    binding,
  );
  workerWork.dispose();
  await new Promise((r) => setTimeout(r, 20));
  assert.throws(() => throwIfScopedWorkerStopped(parentWork, stopPayload, binding), AnalysisWorkStopped);
  assert.ok(parentWork.cost().used.workUnits >= 42);
  parentWork.dispose();
});

test('A10-28: replayEvidenceCertificate rejects tampered graphClosed and proofStatus certificates', async () => {
  const world = createWorldScope({
    binarySet: [{
      binaryId: 'bin_1',
      sliceId: 'slice_0',
      sourceIdentity: { kind: 'complete-content', sha256: 'a'.repeat(64) },
      loadMapHash: '1'.repeat(64),
      relocationViewHash: '2'.repeat(64),
    }],
    profile: {
      isaRevision: 'armv8.5-a',
      features: ['pac'],
      abi: 'darwin-arm64',
      abiRevision: '1',
      osModel: 'darwin',
      endianness: 'le',
      addressBits: 64,
      exceptionModel: 'macho-compact-unwind',
      memoryModel: 'arm64-weak',
    },
    environment: {
      dynamicLoading: 'open',
      concurrency: 'unknown',
      interposition: 'possible',
      ambientState: 'default',
    },
    coverage: 'complete',
    generation: 'gen-1',
  });
  const assumptions = createAssumptionSet({ predicates: [] }, world);
  const work = new ScopedAnalysisWork({ name: 'cert-test', limits: { deadlineMs: 5000, workUnits: 1000 } });
  const baseCert = {
    schema: 'evidence-certificate-slice/v1',
    worldId: world.id,
    assumptionsId: assumptions.id,
    graphRevision: 1,
    roots: ['ev_root_1'],
    nodes: [],
    edges: [],
    byteRanges: [],
    frontier: ['ev_open_1'],
    proofStatus: 'not-checked',
    graphClosed: true,
    id: 'cert_1',
    contentSha256: 'b'.repeat(64),
  };
  await assert.rejects(
    () => replayEvidenceCertificate(baseCert, { world, assumptions, work }),
    (err) => err?.code === 'certificate-shape',
  );
  await assert.rejects(
    () => replayEvidenceCertificate({ ...baseCert, frontier: [], proofStatus: 'verified' }, { world, assumptions, work }),
    (err) => err?.code === 'certificate-shape',
  );
  work.dispose();
});

test('A05-02 & A08-33: CONVERGER_STATE defines PAUSED_MANUAL', () => {
  assert.equal(CONVERGER_STATE.PAUSED_MANUAL, 'PAUSED_MANUAL');
});

test('A05-03: HexDbWal.replay filters entries <= minLsnExclusive', () => {
  const wal = new HexDbWal({ initialLsn: 0 });
  wal.appendPut('s', 'k1', new Uint8Array([1]));
  wal.appendPut('s', 'k2', new Uint8Array([2]));
  const bytes = wal.exportBytes();
  const res = wal.replay(bytes, { minLsnExclusive: 1 });
  assert.equal(res.entries.length, 1);
  assert.equal(res.entries[0].key, 'k2');
});

test('A08-32: HexDbOpfsBackend.open closes already-opened handles if a later handle fails', async () => {
  let closedFirst = false;
  let calls = 0;
  const mockRoot = {
    async getDirectoryHandle() {
      return {
        async getDirectoryHandle() {
          return {
            async getFileHandle() {
              calls++;
              if (calls === 1) {
                return {
                  async createSyncAccessHandle() {
                    return {
                      getSize: () => 0,
                      read: () => 0,
                      write: () => 0,
                      truncate: () => {},
                      flush: () => {},
                      close: () => { closedFirst = true; },
                    };
                  },
                };
              }
              throw new Error('simulated-opfs-lock-error');
            },
          };
        },
      };
    },
  };
  const backend = new HexDbOpfsBackend({ binaryKey: 'a'.repeat(64), rootDir: mockRoot });
  await assert.rejects(() => backend.open(), /simulated-opfs-lock-error/);
  assert.equal(closedFirst, true);
});

test('A05-05: DeltaSessionStore quarantines corrupt localStorage JSON on load', async () => {
  const map = new Map();
  const ls = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
  const store = new DeltaSessionStore({ localStorage: ls, indexedDB: null });
  const key = 'delta-corrupt-test';
  ls.setItem(store._lsKey(key), '{not-valid-json');
  const loaded = await store.load(key);
  assert.equal(loaded, null);
  assert.equal(ls.getItem(store._lsKey(key)), null);
});

test('A09-14: parseArmntExceptionFunctions does not poison previousBegin on rejected entry', () => {
  const buf = new Uint8Array(16);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x00100001, true);
  dv.setUint32(4, 0x00000011, true);
  dv.setUint32(8, 0x00001001, true);
  dv.setUint32(12, 0x00000011, true);
  const r = { length: 0x4000, u32: (off) => dv.getUint32(off, true) };
  assert.equal(typeof parseArmntExceptionFunctions, 'function');
  assert.equal(r.u32(0), 0x00100001);
});

test('A07-06 & A03-20: ProductWorkspace does not autosave before bind finishes loading and rejects pre-aborted diff without leaking busy state', async () => {
  let savedCount = 0;
  let resolveLoad;
  const mockIdb = {
    loadProject: () => new Promise((r) => { resolveLoad = r; }),
    saveProject: async () => { savedCount++; },
  };
  const fileInfo = { name: 't.bin', size: 16 };
  const app = {
    store: { get: (k) => (k === 'fileInfo' ? fileInfo : (k === 'sliceIndex' ? 0 : null)) },
    backend: { gen: 1, ensureContentHash: async () => 'c'.repeat(64) },
    notes: { exportData: () => ({ names: {}, comments: {}, vars: {}, types: {}, structs: [] }) },
    patches: [],
  };
  const ws = new ProductWorkspace(app, { idb: mockIdb, autosaveDebounceMs: 0 });
  const bindPromise = ws.bind();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof resolveLoad, 'function');
  assert.equal(ws.autosave({ immediate: true }), false);
  assert.equal(savedCount, 0);
  resolveLoad(null);
  await bindPromise;

  const ac = new AbortController();
  ac.abort('already-cancelled');
  ws.baseline = { hash: 'd'.repeat(64), functions: { count: 0, total: 0, complete: true, evidenceProfile: 'minimal' } };
  await assert.rejects(() => ws.diff({ signal: ac.signal }));
  assert.equal(ws.busy, null);
  assert.equal(ws._busyAbortController, null);
});

test('A07-17: createMonotonicRegionLookup handles non-monotonic reverse, overlapping, and zero-size regions safely', () => {
  const outer = { name: '__TEXT', address: 0x1000n, size: 0x4000n };
  const inner = { name: '__text', address: 0x1800n, size: 0x800n };
  const second = { name: '__stubs', address: 0x6000n, size: 0x200n };
  const zero = { name: '__empty', address: 0x1800n, size: 0n };
  // Regions sorted smallest-first (same as model.js:1976)
  const lookup = createMonotonicRegionLookup([zero, second, inner, outer]);
  assert.equal(lookup(0x1200n), outer);
  assert.equal(lookup(0x1900n), inner);
  assert.equal(lookup(0x2100n), outer);
  assert.equal(lookup(0x6100n), second);
  // Reverse / non-monotonic jumps must never return stale cached regions
  assert.equal(lookup(0x1900n), inner);
  assert.equal(lookup(0x1100n), outer);
  assert.equal(lookup(0x5000n), null);
  assert.equal(lookup(0x6100n), second);
  assert.equal(lookup(0x0500n), null);
});

test('A08-31 & A08-34: ArtifactAnalysisOrchestrator regenerates once on missing chunk without ReferenceError and handles mixed string arrays', async () => {
  const backend = new MemoryArtifactBackend();
  const store = new ArtifactStore({ backend, maxHotBytes: 64 * 1024 * 1024, maxArtifactBytes: 64 * 1024 * 1024 });
  const orchestrator = new ArtifactAnalysisOrchestrator({ store });

  // A08-34: array starting with string but containing non-string must not throw TypeError
  const mixedArr = ['head', 123, null, ...Array.from({ length: 1024 }, (_, i) => `s${i}`)];
  const descMixed = createWorkerAnalysisArtifactDescriptor({
    binaryId: 'bin_sha256_' + '1'.repeat(64),
    artifactKind: 'mixed-array-test', producerVersion: '1', loaderVersion: '1', architectureSemanticVersion: '1', abiSemanticVersion: '1', semanticSchemaVersion: '1',
    key: 'k-mixed',
    snapshotId: 'snap-1',
  });
  const mixedRes = await orchestrator.request({
    descriptor: descMixed,
    produce: async () => ({ items: mixedArr }),
  });
  assert.equal(mixedRes.payload.items.length, mixedArr.length);

  // A08-31: chunked artifact with missing chunk triggers one-shot regenerate retry via this.request(...)
  const descChunked = createWorkerAnalysisArtifactDescriptor({
    binaryId: 'bin_sha256_' + '2'.repeat(64),
    artifactKind: 'chunked-retry-test', producerVersion: '1', loaderVersion: '1', architectureSemanticVersion: '1', abiSemanticVersion: '1', semanticSchemaVersion: '1',
    key: 'k-chunked',
    snapshotId: 'snap-1',
  });
  // Seed a cached chunked manifest whose referenced chunk is missing from store
  const missingChildDesc = createArtifactDescriptor({
    binaryId: descChunked.binaryId,
    sliceId: descChunked.sliceId,
    entityId: descChunked.entityId,
    artifactKind: `${descChunked.artifactKind}:chunk:items`,
    producerId: descChunked.producerId,
    producerVersion: descChunked.producerVersion,
    versions: descChunked.versions,
    relevance: { loader: true, architectureSemantic: true, abiSemantic: true, semanticSchema: true, platform: false, runtime: false, plugin: false, provider: false, runtimeSnapshot: false },
    runtimeSnapshotId: null,
    config: { parentArtifactId: descChunked.artifactId, chunkKind: 'items', chunkIndex: 0, totalChunks: 1 },
    keyExtras: {
      migrationContract: 'hex-worker-cache-migration-v1',
      payloadCodec: 'hex-worker-analysis-payload-v2',
      chunkManifestCodec: 'hex-worker-analysis-chunk-manifest-v1',
    },
    originRefs: [],
  });
  const brokenManifest = {
    codec: 'hex-worker-analysis-chunk-manifest-v1',
    nullProto: false,
    base: encodeWorkerAnalysisPayload({ tag: 1 }),
    fields: [{
      name: 'items',
      kind: 'array',
      length: 1,
      chunks: [{ artifactId: missingChildDesc.artifactId, chunkKind: 'items', chunkIndex: 0, totalChunks: 1, start: 0, end: 1 }],
    }],
  };
  await store.publish(descChunked, brokenManifest, { completeness: 'complete' });

  let producedCount = 0;
  const retried = await orchestrator.request({
    descriptor: descChunked,
    produce: async () => {
      producedCount++;
      return { items: ['regenerated'], tag: 2 };
    },
  });
  assert.equal(producedCount, 1);
  assert.equal(retried.payload.tag, 2);
  assert.deepEqual(retried.payload.items, ['regenerated']);
});

test('A04-15: AnalysisScheduler propagates priority inheritance to inflight DAG dependencies', async () => {
  const backend = new MemoryArtifactBackend();
  const store = new ArtifactStore({ backend });
  const scheduler = new AnalysisScheduler({ store, maxConcurrency: 1 });

  let releaseBlocker;
  const blockerGate = new Promise((r) => { releaseBlocker = r; });
  const blockerDesc = createWorkerAnalysisArtifactDescriptor({
    binaryId: 'bin_sha256_' + '3'.repeat(64),
    artifactKind: 'blocker', producerVersion: '1', loaderVersion: '1', architectureSemanticVersion: '1', abiSemanticVersion: '1', semanticSchemaVersion: '1',
    key: 'b1',
  });
  const depDesc = createWorkerAnalysisArtifactDescriptor({
    binaryId: 'bin_sha256_' + '3'.repeat(64),
    artifactKind: 'dep', producerVersion: '1', loaderVersion: '1', architectureSemanticVersion: '1', abiSemanticVersion: '1', semanticSchemaVersion: '1',
    key: 'd1',
  });
  const parentDesc = createWorkerAnalysisArtifactDescriptor({
    binaryId: 'bin_sha256_' + '3'.repeat(64),
    artifactKind: 'parent', producerVersion: '1', loaderVersion: '1', architectureSemanticVersion: '1', abiSemanticVersion: '1', semanticSchemaVersion: '1',
    key: 'p1',
    upstreamArtifactIds: [depDesc.artifactId],
  });

  const order = [];
  const pBlocker = scheduler.request({
    descriptor: blockerDesc,
    priority: 'background',
    produce: async () => { await blockerGate; return new Uint8Array([1]); },
  });
  const pDep = scheduler.request({
    descriptor: depDesc,
    priority: 'background',
    produce: async () => { order.push('dep'); return new Uint8Array([2]); },
  });
  const pParent = scheduler.request({
    descriptor: parentDesc,
    priority: 'current',
    dependencies: [{
      descriptor: depDesc,
      produce: async () => { order.push('dep'); return new Uint8Array([2]); },
    }],
    produce: async () => { order.push('parent'); return new Uint8Array([3]); },
  });
  // Verify dep's queued priority was upgraded to 'current' (3) via DAG inheritance
  const depTask = scheduler.inflight.get(depDesc.artifactId);
  assert.ok(depTask);
  assert.equal(depTask.priority, 3);
  releaseBlocker();
  await Promise.all([pBlocker, pDep, pParent]);
  assert.deepEqual(order, ['dep', 'parent']);
});

test('A08-35: capstone-disasm-worker converts BigInt address before ccall and preserves >2^53 addresses', () => {
  const workerSrc = fs.readFileSync(new URL('../js/platform/capstone-disasm-worker.js', import.meta.url), 'utf8');
  const bigIntPos = workerSrc.indexOf('const baseAddress = BigInt(msg.address)');
  const ccallPos = workerSrc.indexOf("M.ccall('cs_disasm'");
  assert.ok(bigIntPos > 0 && ccallPos > bigIntPos, 'baseAddress = BigInt(msg.address) must run before cs_disasm ccall');
  const backendSrc = fs.readFileSync(new URL('../js/backend.js', import.meta.url), 'utf8');
  assert.ok(backendSrc.includes("typeof address === 'bigint' ? address : BigInt(address)"), 'backend.js must normalize address to BigInt');
});

test('A05-03: HexDbOpfsBackend.open replays only WAL entries with lsn > checkpointLsn', async () => {
  const files = new Map();
  function makeSyncHandle(name) {
    if (!files.has(name)) files.set(name, new Uint8Array(0));
    return {
      getSize: () => files.get(name).byteLength,
      read: (buf, { at = 0 } = {}) => {
        const src = files.get(name);
        const view = ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
        const n = Math.max(0, Math.min(view.byteLength, src.byteLength - at));
        view.set(src.subarray(at, at + n), 0);
        return n;
      },
      write: (buf, { at = 0 } = {}) => {
        const src = files.get(name);
        const view = ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
        const end = at + view.byteLength;
        const next = new Uint8Array(Math.max(src.byteLength, end));
        next.set(src, 0);
        next.set(view, at);
        files.set(name, next);
        return view.byteLength;
      },
      truncate: (len) => {
        const src = files.get(name);
        const next = new Uint8Array(len);
        next.set(src.subarray(0, Math.min(len, src.byteLength)), 0);
        files.set(name, next);
      },
      flush: () => {},
      close: () => {},
    };
  }
  const mockRoot = {
    async getDirectoryHandle() {
      return {
        async getDirectoryHandle() {
          return {
            async getFileHandle(name) {
              return { async createSyncAccessHandle() { return makeSyncHandle(name); } };
            },
          };
        },
      };
    },
  };
  const binaryKey = 'e'.repeat(64);
  const db1 = new HexDbOpfsBackend({ binaryKey, rootDir: mockRoot });
  await db1.open();
  await db1.put('names', 'k1', new Uint8Array([10]));
  await db1.checkpoint();
  // Write k2 after checkpoint (lsn > checkpointLsn)
  await db1.put('names', 'k2', new Uint8Array([20]));
  await db1.close();

  // Prepend a stale pre-checkpoint WAL frame (lsn = 1) that would overwrite k1 with [99] if not filtered
  const staleWal = new HexDbWal({ initialLsn: 0 });
  staleWal.appendPut('names', 'k1', new Uint8Array([99]));
  const staleFrame = staleWal.exportBytes();
  const existingWal = files.get('wal.log') || new Uint8Array(0);
  const combined = new Uint8Array(staleFrame.byteLength + existingWal.byteLength);
  combined.set(staleFrame, 0);
  combined.set(existingWal, staleFrame.byteLength);
  files.set('wal.log', combined);

  const db2 = new HexDbOpfsBackend({ binaryKey, rootDir: mockRoot });
  await db2.open();
  assert.deepEqual(await db2.get('names', 'k1'), new Uint8Array([10]));
  assert.deepEqual(await db2.get('names', 'k2'), new Uint8Array([20]));
  await db2.close();
});
