import assert from 'node:assert/strict';
import test from 'node:test';
import { ArtifactStore, MemoryArtifactBackend, createArtifactDescriptor } from '../../../js/core/artifacts/index.js';
import { ResourceBudget, BudgetExceededError } from '../../../js/core/budgets/index.js';
import {
  ArtifactAnalysisOrchestrator,
  WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
  WORKER_CACHE_MIGRATION_VERSION,
  createWorkerAnalysisArtifactDescriptor,
  encodeWorkerAnalysisPayload,
} from '../../../js/cache/artifact-orchestration.js';

const CHUNK_CODEC = 'hex-worker-analysis-chunk-manifest-v1';
const ARTIFACT_OPTIONS = {
  binaryId:`bin_sha256_${'ca'.repeat(32)}`, sliceIndex:0, architecture:'arm64',
  producerVersion:'fixture-worker', loaderVersion:'fixture-loader',
  architectureSemanticVersion:'fixture-arch', abiSemanticVersion:'fixture-abi',
  semanticSchemaVersion:'fixture-schema',
};

async function fixture({ defaultBudget, names } = {}) {
  const store = new ArtifactStore({ backend:new MemoryArtifactBackend({ reason:'chunk-hydration-resident-budget-fixture' }) });
  const runtime = new ArtifactAnalysisOrchestrator({ store, schedulerOptions:{ defaultBudget } });
  const descriptor = createWorkerAnalysisArtifactDescriptor(ARTIFACT_OPTIONS);
  const data = {
    addrs:new Uint32Array([0x1000, 0x1004, 0x1008, 0x100c, 0x1010, 0x1014, 0x1018, 0x101c]),
    names:names ?? ['start', 'step', 'done', 'exit'],
    version:'test',
  };
  // Use persisted manifests emitted by the real codec, but keep the fixture
  // to two tiny chunks per field instead of depending on the production
  // size threshold for chunking. A small caller budget is the fault input.
  const fields = [];
  for (const [name, kind, ctor] of [['addrs','typed-array','Uint32Array'], ['names','array',null]]) {
    const value = data[name], chunks = [];
    for (let chunkIndex = 0; chunkIndex < 2; chunkIndex++) {
      const { binaryId, sliceId, entityId, artifactKind, producerId, producerVersion, versions } = descriptor;
      const child = createArtifactDescriptor({
        binaryId, sliceId, entityId, artifactKind:`${artifactKind}:chunk:${name}`, producerId, producerVersion, versions,
        relevance:{ loader:true, architectureSemantic:true, abiSemantic:true, semanticSchema:true,
          platform:false, runtime:false, plugin:false, provider:false, runtimeSnapshot:false },
        config:{ parentArtifactId:descriptor.artifactId, chunkKind:name, chunkIndex, totalChunks:2 },
        keyExtras:{ migrationContract:WORKER_CACHE_MIGRATION_VERSION, payloadCodec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
          chunkManifestCodec:CHUNK_CODEC },
        originRefs:descriptor.originRefs,
      });
      const start = chunkIndex * (value.length / 2), end = start + value.length / 2;
      await store.publish(child, encodeWorkerAnalysisPayload({ chunk:value.slice(start, end) }));
      chunks.push({ chunkKind:name, chunkIndex, totalChunks:2, start, end, artifactId:child.artifactId });
    }
    fields.push({ name, kind, ...(ctor ? { ctor } : {}), length:value.length, chunks });
  }
  const manifest = { codec:CHUNK_CODEC, payloadCodec:WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION, nullProto:false,
    base:encodeWorkerAnalysisPayload({ version:data.version }), fields };
  await store.publish(descriptor, manifest);
  return { store, runtime, descriptor, data };
}

for (const useValidation of [false, true]) {
  test(`cached chunks respect the resident budget ${useValidation ? 'before validation' : 'without a validator'}`, async () => {
    const { store, runtime, descriptor, data } = await fixture();
    let produced = 0, validated = 0;
    const request = { descriptor, produce:() => { produced++; throw new Error('must not regenerate a valid cache hit'); },
      ...(useValidation ? { validate:() => { validated++; return true; } } : {}) };
    try {
      // Each field alone fits the remaining allowance; the joined result does
      // not. A rejected reader must not read children or consume resident bytes
      // for a target which it never allocated.
      const owner = new ResourceBudget({ residentBytes:55 });
      const scoped = owner.scope('hydration');
      owner.consume('residentBytes', 7);
      const reads = store.stats().requests;
      await assert.rejects(runtime.request({ ...request, budget:scoped }),
        error => error instanceof BudgetExceededError && error.resource === 'residentBytes' && error.scope === 'root');
      assert.equal(owner.snapshot().used.residentBytes, 7);
      assert.equal(store.stats().requests - reads, 1, 'only the parent is read before the budget decision');
      assert.equal(runtime.stats().budgetExhaustions, 1);
      assert.equal(produced, 0);
      assert.equal(validated, 0);
      assert.equal((await store.get(descriptor)).status, 'hit');
      const warm = await runtime.request({ ...request, budget:{ residentBytes:64 * 1024 } });
      assert.equal(warm.reused, true);
      assert.deepEqual(warm.payload, data);
      assert.ok(warm.budget.used.residentBytes >= data.addrs.byteLength + data.names.length * 8);
      assert.equal(produced, 0);
      assert.equal(validated, Number(useValidation));
    } finally { await runtime.close(); }
  });
}

test('scheduler defaults bound the content of compact string chunks, independently of a coalesced reader', async () => {
  const names = Array.from({ length:2048 }, (_, index) => `fixture-symbol-${index}-${'x'.repeat(48)}`);
  const { store, runtime, descriptor, data } = await fixture({ defaultBudget:{ residentBytes:48 * 1024 }, names });
  let validated = 0;
  const request = { descriptor, produce:() => assert.fail('must not regenerate cached analysis'), validate() { validated++; return true; } };
  try {
    const low = runtime.request(request);
    const high = runtime.request({ ...request, budget:{ residentBytes:1024 * 1024 } });
    await assert.rejects(low, error => error instanceof BudgetExceededError && error.limit === 48 * 1024);
    const hydrated = await high;
    assert.deepEqual(hydrated.payload, data);
    assert.ok(hydrated.budget.used.residentBytes > 48 * 1024);
    assert.equal(runtime.stats().scheduler.coalescedRequests, 1);
    assert.equal(validated, 1);
    assert.equal((await store.get(descriptor)).status, 'hit');
  } finally { await runtime.close(); }
});

test('a budget cancellation during a child read remains the caller error, not a bad cache verdict', async () => {
  const { store, runtime, descriptor } = await fixture();
  const controller = new AbortController();
  const reason = new Error('fixture budget owner cancelled');
  const budget = new ResourceBudget({ residentBytes:64 * 1024 }, { signal:controller.signal });
  const originalGet = store.get.bind(store);
  let childReads = 0;
  store.get = async (candidate, options) => {
    const hit = await originalGet(candidate, options);
    if (candidate.artifactId !== descriptor.artifactId && ++childReads === 4) controller.abort(reason);
    return hit;
  };
  let validationCalls = 0;
  try {
    await assert.rejects(runtime.request({ descriptor, budget,
      produce:() => assert.fail('must not regenerate cached analysis'), validate() { validationCalls++; return true; } }),
    error => error === reason);
    assert.equal(validationCalls, 0);
    assert.equal((await store.get(descriptor)).status, 'hit');
  } finally { await runtime.close(); }
});

function coldFixture() {
  const store = new ArtifactStore({ backend:new MemoryArtifactBackend({ reason:'chunk-hydration-cold-phase-fixture' }) });
  const runtime = new ArtifactAnalysisOrchestrator({ store });
  const descriptor = createWorkerAnalysisArtifactDescriptor(ARTIFACT_OPTIONS);
  // Null provenance materializes naturally into compact chunks in production:
  // 82,001 * 128 exceeds the 10 MiB analysis plan threshold while each canonical
  // encoded chunk remains small enough to publish on the legacy cold budget.
  const data = { names:['entry'], nameProvenance:new Array(82_001).fill(null) };
  return { store, runtime, descriptor, data };
}

for (const firstIsLow of [true, false]) {
  test(`the shared cold publisher keeps its prior budget semantics (${firstIsLow ? 'low' : 'high'} first)`, async () => {
    const { store, runtime, descriptor, data } = coldFixture();
    const low = new ResourceBudget({ residentBytes:48 });
    const high = new ResourceBudget({ residentBytes:8 * 1024 * 1024 });
    const [first, second] = firstIsLow ? [low, high] : [high, low];
    let produced = 0, validated = 0;
    const request = { descriptor,
      produce:({ budget }) => { produced++; budget.consume('residentBytes', 7); return data; },
      validate:payload => { validated++; return payload.nameProvenance.length === data.nameProvenance.length; },
    };
    try {
      const cold = await Promise.all([runtime.request({ ...request, budget:first }), runtime.request({ ...request, budget:second })]);
      for (const result of cold) {
        assert.equal(result.reused, false);
        assert.equal(result.budget.used.residentBytes, 7, 'only the shared producer was budgeted for publication');
        assert.deepEqual(result.payload, data);
      }
      assert.equal(produced, 1);
      assert.equal(validated, 2);
      assert.equal(first.snapshot().used.residentBytes, 7);
      assert.equal(second.snapshot().used.residentBytes ?? 0, 0);
      assert.equal(runtime.stats().scheduler.coalescedRequests, 1);
      assert.equal((await store.get(descriptor)).payload.codec, CHUNK_CODEC);
    } finally { await runtime.close(); }
  });
}

test('cold and warm receipts match the actual budget owners without charging cold hydration', async () => {
  const { store, runtime, descriptor, data } = coldFixture();
  const coldOwner = new ResourceBudget({ residentBytes:48 });
  const warmOwner = new ResourceBudget({ residentBytes:8 * 1024 * 1024 });
  try {
    const cold = await runtime.request({ descriptor, budget:coldOwner, produce:({ budget }) => {
      budget.consume('residentBytes', 7);
      return data;
    } });
    assert.equal(cold.reused, false);
    assert.equal(cold.budget.used.residentBytes, 7);
    assert.deepEqual(cold.budget, coldOwner.snapshot());
    assert.equal((await store.get(descriptor)).payload.codec, CHUNK_CODEC);

    const warm = await runtime.request({ descriptor, budget:warmOwner, produce:() => assert.fail('reuse did not need production') });
    assert.equal(warm.reused, true);
    assert.deepEqual(warm.payload, cold.payload);
    assert.deepEqual(warm.budget, warmOwner.snapshot());
    assert.ok(warm.budget.used.residentBytes >= data.nameProvenance.length * 8);
  } finally { await runtime.close(); }
});

for (const throwDuringRead of [false, true]) {
  test(`owner cancellation prevents cache invalidation on a transient child miss (${throwDuringRead ? 'thrown' : 'returned'})`, async () => {
    const { store, runtime, descriptor } = await fixture();
    const controller = new AbortController();
    const cancellation = new Error('fixture cancelled while a child request was pending');
    const budget = new ResourceBudget({ residentBytes:64 * 1024 }, { signal:controller.signal });
    const originalGet = store.get.bind(store);
    const originalDelete = store.delete.bind(store);
    let armed = true, deletes = 0;
    store.get = async (candidate, options) => {
      if (armed && candidate.artifactId !== descriptor.artifactId) {
        armed = false;
        controller.abort(cancellation);
        if (throwDuringRead) throw new TypeError('analysis-artifact-chunk-missing');
        return { status:'miss', reason:'fixture transient child miss' };
      }
      return originalGet(candidate, options);
    };
    store.delete = async (artifactId) => { deletes++; return originalDelete(artifactId); };
    try {
      await assert.rejects(runtime.request({ descriptor, budget, produce:() => assert.fail('cancelled cache read must not regenerate') }),
        error => error === cancellation);
      assert.equal(deletes, 0);
      assert.equal((await store.get(descriptor)).status, 'hit');
    } finally { await runtime.close(); }
  });
}

test('a warm owner cancelled inside an asynchronous validator cannot return a successful cache receipt', async () => {
  const { store, runtime, descriptor } = await fixture();
  const controller = new AbortController();
  const cancellation = new Error('fixture cancelled during warm validation');
  const budget = new ResourceBudget({ residentBytes:64 * 1024 }, { signal:controller.signal });
  try {
    await assert.rejects(runtime.request({ descriptor, budget,
      produce:() => assert.fail('cancelled validation must not regenerate'), validate:async () => {
        await Promise.resolve();
        controller.abort(cancellation);
        return true;
      },
    }), error => error === cancellation);
    assert.equal((await store.get(descriptor)).status, 'hit');
  } finally { await runtime.close(); }
});

for (const source of ['budget owner', 'public signal']) {
  test(`${source} cancellation after the last successful read prevents returning a warm result`, async () => {
    const { store, runtime, descriptor } = await fixture();
    const controller = new AbortController();
    const cancellation = new Error('fixture cancelled after the final child reservation');
    const budget = new ResourceBudget({ residentBytes:64 * 1024 },
      { signal:source === 'budget owner' ? controller.signal : null });
    const originalGet = store.get.bind(store);
    let childReads = 0;
    store.get = async (candidate, options) => {
      const hit = await originalGet(candidate, options);
      if (candidate.artifactId !== descriptor.artifactId && ++childReads === 4) {
        // The first microtask precedes hydration resuming from get(); the
        // second runs after hydration finishes, before its consumer resumes.
        queueMicrotask(() => queueMicrotask(() => controller.abort(cancellation)));
      }
      return hit;
    };
    try {
      await assert.rejects(runtime.request({ descriptor, budget,
        signal:source === 'public signal' ? controller.signal : null,
        produce:() => assert.fail('cancelled hydration must not regenerate'),
      }), error => error === cancellation);
      assert.equal(childReads, 4);
      assert.equal((await store.get(descriptor)).status, 'hit');
    } finally { await runtime.close(); }
  });
}
