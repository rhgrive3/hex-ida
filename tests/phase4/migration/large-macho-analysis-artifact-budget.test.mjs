import assert from 'node:assert/strict';

import { ArtifactStore, MemoryArtifactBackend } from '../../../js/core/artifacts/index.js';
import { encodeArtifactPayload } from '../../../js/core/artifacts/contracts.js';
import { stableStringify } from '../../../js/core/identity/index.js';
import {
  ArtifactAnalysisOrchestrator,
  WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
  createWorkerAnalysisArtifactDescriptor,
  decodeWorkerAnalysisPayload,
  encodeWorkerAnalysisPayload,
} from '../../../js/cache/artifact-orchestration.js';
import {
  markMachOSymbolTruthIncomplete,
  mergeMachOAnalysisResults,
} from '../../../js/macho-analysis-merge.js';

const BINARY_ID = `bin_sha256_${'9a'.repeat(32)}`;
const TEXT_ENCODER = new TextEncoder();

function descriptorFor(label) {
  return createWorkerAnalysisArtifactDescriptor({
    binaryId: BINARY_ID,
    sliceIndex: 0,
    architecture: 'arm64',
    artifactKind: 'backend-analysis-result',
    producerVersion: 'producer-v1',
    loaderVersion: 'loader-v1',
    architectureSemanticVersion: 'arch-v1',
    abiSemanticVersion: 'abi-v1',
    semanticSchemaVersion: 'semantic-v1',
    config: { fixture: label },
  });
}

// 1. mergeMachOAnalysisResults and markMachOSymbolTruthIncomplete strip __transfer on main thread.
{
  const legacyAddrs = new BigUint64Array([0x100001000n, 0x100002000n]);
  const legacyKinds = new Uint8Array([1, 2]);
  const legacyFlags = new Uint8Array([0, 1]);
  const normAddrs = new BigUint64Array([0x100002000n, 0x100003000n]);
  const normKinds = new Uint8Array([2, 2]);
  const normFlags = new Uint8Array([2, 0]);
  const merged = mergeMachOAnalysisResults(
    {
      addrs: legacyAddrs,
      kinds: legacyKinds,
      flags: legacyFlags,
      names: ['_legacy_fn', '_old_name'],
      nameProvenance: [{ source: 'symtab', confidence: 0.9, confirmed: true }, null],
      __transfer: [legacyAddrs.buffer, legacyKinds.buffer, legacyFlags.buffer],
    },
    {
      addrs: normAddrs,
      kinds: normKinds,
      flags: normFlags,
      names: ['_swift_fn', '_swift_fn2'],
      nameProvenance: [
        { source: 'dyld-exports', confidence: 1, confirmed: true },
        { source: 'dyld-exports', confidence: 1, confirmed: true },
      ],
      symbolTruth: { source: 'BinaryImage', normalized: true, complete: true, reasons: [] },
      __transfer: [normAddrs.buffer, normKinds.buffer, normFlags.buffer],
    },
  );
  assert.equal(Object.hasOwn(merged, '__transfer'), false, 'merged result must not carry __transfer');
  assert.equal(merged.__transfer, undefined);
  assert.equal(merged.symbolCount, 3);
  assert.deepEqual(merged.names, ['_legacy_fn', '_swift_fn', '_swift_fn2']);

  const incomplete = markMachOSymbolTruthIncomplete(
    { addrs: legacyAddrs, __transfer: [legacyAddrs.buffer] },
    'test-reason',
  );
  assert.equal(Object.hasOwn(incomplete, '__transfer'), false, 'incomplete fallback must not carry __transfer');
}

// 2. scanForStreamedViews must not disable #8738 splicing for plain arrays with length >= 65536.
{
  const largePlainArray = new Array(70_000).fill(1);
  const view = new Uint8Array(70_000);
  for (let i = 0; i < view.length; i += 1) view[i] = i & 0xff;
  const shape = { list: largePlainArray, blob: view };
  const expected = TEXT_ENCODER.encode(stableStringify(shape));
  const actual = encodeArtifactPayload(shape);
  assert.equal(actual.length, expected.length, 'large plain array + streamed view length must match canonical JSON');
  assert.equal(Buffer.compare(actual, expected), 0, 'large plain array + streamed view bytes must match canonical JSON');

  // Also test a streamed view nested inside a >= 65536 plain array.
  const nestedArray = new Array(66_000).fill(0);
  nestedArray[65_999] = { inner: new Uint8Array(65_536).fill(42) };
  const nestedExpected = TEXT_ENCODER.encode(stableStringify(nestedArray));
  const nestedActual = encodeArtifactPayload(nestedArray);
  assert.equal(nestedActual.length, nestedExpected.length);
  assert.equal(Buffer.compare(nestedActual, nestedExpected), 0);
}

// 3. Direct codec compaction for packed-strings and interned-provenance + backward compatibility.
{
  const names = [];
  const nameProvenance = [];
  const provVariants = [
    null,
    { source: 'symtab', confidence: 0.95, confirmed: true },
    { source: 'dyld-exports', confidence: 1, confirmed: true },
    { source: 'chained-imports', confidence: 0.9, confirmed: false },
  ];
  for (let i = 0; i < 2048; i += 1) {
    if (i === 0) names.push('');
    else if (i === 1) names.push('unicode_\u{1F600}_名前');
    else if (i === 2) names.push('embedded\0nul\0name');
    else names.push(`$s14swift_frontend12TypeCheckAST${i}V18validateExpressionyyKF`);
    nameProvenance.push(provVariants[i % provVariants.length]);
  }
  const encoded = encodeWorkerAnalysisPayload({ names, nameProvenance });
  assert.equal(encoded.codec, WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION);
  const entriesByKey = new Map(encoded.root.v);
  assert.equal(entriesByKey.get('names').t, 'packed-strings', 'large string array must compact to packed-strings');
  assert.equal(entriesByKey.get('nameProvenance').t, 'interned-provenance', 'large provenance array must compact to interned-provenance');
  assert.equal(entriesByKey.get('nameProvenance').p.length, 4, 'provenanceTable must intern unique entries');
  assert.equal(entriesByKey.get('nameProvenance').w, 1, '4 unique entries must use 1-byte indices');

  const decoded = decodeWorkerAnalysisPayload(encoded);
  assert.deepEqual(decoded.names, names);
  assert.deepEqual(decoded.nameProvenance, nameProvenance);

  // Mutating one decoded provenance object must not alias another element.
  decoded.nameProvenance[1].confirmed = false;
  assert.equal(decoded.nameProvenance[5].confirmed, true);

  // Strictness checks on malformed compact nodes.
  assert.throws(() => decodeWorkerAnalysisPayload({
    codec: WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
    root: { t: 'packed-strings', i: 0, n: 2, d: [65], o: [0, 0, 0, 0, 1, 0, 0, 0] },
  }), TypeError);
  assert.throws(() => decodeWorkerAnalysisPayload({
    codec: WORKER_ANALYSIS_PAYLOAD_CODEC_VERSION,
    root: { t: 'interned-provenance', i: 0, n: 1, w: 1, p: [{ t: 'null' }], x: [5] },
  }), TypeError);
}

// 4. End-to-end 350,000-symbol ~30 MiB mangled Swift analysis payload under default 64 MiB residentBytes budget.
{
  const SYMBOL_COUNT = 350_000;
  const FUNC_COUNT = 120_000;
  const addrs = new BigUint64Array(SYMBOL_COUNT);
  const kinds = new Uint8Array(SYMBOL_COUNT);
  const flags = new Uint8Array(SYMBOL_COUNT);
  const names = new Array(SYMBOL_COUNT);
  const nameProvenance = new Array(SYMBOL_COUNT);
  const funcs = new BigUint64Array(FUNC_COUNT);
  const funcEnds = new BigUint64Array(FUNC_COUNT);
  const functionProvenance = new Array(FUNC_COUNT);

  const nameProvPool = [
    { source: 'symtab', confidence: 0.95, confirmed: true },
    { source: 'dyld-exports', confidence: 1, confirmed: true },
    { source: 'chained-imports', confidence: 0.9, confirmed: false },
    { source: 'local-symtab', confidence: 0.85, confirmed: true },
    null,
  ];
  const fnProvPool = [
    { source: 'function-starts', confidence: 1, confirmed: true },
    { source: 'symtab', confidence: 0.95, confirmed: true },
    { source: 'heuristic', confidence: 0.5, confirmed: false },
  ];

  let totalNameBytes = 0;
  for (let i = 0; i < SYMBOL_COUNT; i += 1) {
    addrs[i] = 0x100000000n + BigInt(i * 16);
    kinds[i] = i % 4;
    flags[i] = i & 0x0f;
    const mangled = `$s14swift_frontend24SILOptimizerPipelinePassC017optimizeFunction_${String(i).padStart(6, '0')}yyAA11SILFunctionCKF`;
    names[i] = mangled;
    totalNameBytes += mangled.length;
    nameProvenance[i] = nameProvPool[i % nameProvPool.length];
  }
  for (let i = 0; i < FUNC_COUNT; i += 1) {
    funcs[i] = 0x100000000n + BigInt(i * 32);
    funcEnds[i] = funcs[i] + 32n;
    functionProvenance[i] = fnProvPool[i % fnProvPool.length];
  }

  assert.ok(totalNameBytes > 28 * 1024 * 1024, `expected ~30 MiB of Swift names, got ${totalNameBytes}`);

  const store = new ArtifactStore({
    backend: new MemoryArtifactBackend({ reason: 'large-macho-swift-frontend-test' }),
  });
  const orchestrator = new ArtifactAnalysisOrchestrator({ store });
  const descriptor = descriptorFor('swift-frontend-350k');
  let producerCalls = 0;

  const cold = await orchestrator.request({
    descriptor,
    budget: { residentBytes: 64 * 1024 * 1024 },
    produce: async () => {
      producerCalls += 1;
      return {
        addrs,
        kinds,
        flags,
        names,
        nameProvenance,
        funcs,
        funcEnds,
        functionProvenance,
        symbolCount: SYMBOL_COUNT,
        funcCount: FUNC_COUNT,
        capped: false,
        funcPrototypes: { '0x100000000': { ret: 'void', params: ['int'] } },
        symbolTruth: { source: 'BinaryImage', normalized: true, complete: true, reasons: [] },
      };
    },
  });

  assert.equal(cold.status, 'published');
  assert.equal(cold.reused, false);
  assert.equal(producerCalls, 1);

  // Verify stored parent artifact is a lightweight manifest.
  const rawStored = await store.get(descriptor);
  assert.equal(rawStored.status, 'hit');
  assert.ok(rawStored.record.payloadSize < 2 * 1024 * 1024, `parent manifest should be lightweight, got ${rawStored.record.payloadSize} bytes`);

  const verifyPayload = (resultPayload, label) => {
    assert.ok(resultPayload.addrs instanceof BigUint64Array, `${label}: addrs type`);
    assert.ok(resultPayload.kinds instanceof Uint8Array, `${label}: kinds type`);
    assert.ok(resultPayload.flags instanceof Uint8Array, `${label}: flags type`);
    assert.ok(resultPayload.funcs instanceof BigUint64Array, `${label}: funcs type`);
    assert.ok(resultPayload.funcEnds instanceof BigUint64Array, `${label}: funcEnds type`);
    assert.equal(resultPayload.addrs.length, SYMBOL_COUNT);
    assert.equal(resultPayload.names.length, SYMBOL_COUNT);
    assert.equal(resultPayload.nameProvenance.length, SYMBOL_COUNT);
    assert.equal(resultPayload.funcs.length, FUNC_COUNT);
    assert.equal(resultPayload.funcEnds.length, FUNC_COUNT);
    assert.equal(resultPayload.functionProvenance.length, FUNC_COUNT);
    assert.equal(resultPayload.symbolCount, SYMBOL_COUNT);
    assert.equal(resultPayload.funcCount, FUNC_COUNT);
    assert.deepEqual(resultPayload.funcPrototypes, { '0x100000000': { ret: 'void', params: ['int'] } });
    assert.deepEqual(resultPayload.symbolTruth, { source: 'BinaryImage', normalized: true, complete: true, reasons: [] });

    // Spot-check start, middle, chunk boundaries, and end losslessly.
    for (const idx of [0, 1, 1023, 1024, 32767, 32768, 65536, 175000, 299999, SYMBOL_COUNT - 1]) {
      assert.equal(resultPayload.addrs[idx], addrs[idx], `${label}: addr[${idx}]`);
      assert.equal(resultPayload.kinds[idx], kinds[idx], `${label}: kind[${idx}]`);
      assert.equal(resultPayload.flags[idx], flags[idx], `${label}: flag[${idx}]`);
      assert.equal(resultPayload.names[idx], names[idx], `${label}: name[${idx}]`);
      assert.deepEqual(resultPayload.nameProvenance[idx], nameProvenance[idx], `${label}: nameProvenance[${idx}]`);
    }
    for (const idx of [0, 1, 50000, FUNC_COUNT - 1]) {
      assert.equal(resultPayload.funcs[idx], funcs[idx], `${label}: func[${idx}]`);
      assert.equal(resultPayload.funcEnds[idx], funcEnds[idx], `${label}: funcEnd[${idx}]`);
      assert.deepEqual(resultPayload.functionProvenance[idx], functionProvenance[idx], `${label}: functionProvenance[${idx}]`);
    }
  };

  verifyPayload(cold.payload, 'cold');

  // Warm cache reuse under default 64 MiB budget without re-running producer.
  let validatedSymbolCount = -1;
  const warm = await orchestrator.request({
    descriptor,
    budget: { residentBytes: 64 * 1024 * 1024 },
    validate: (decoded) => {
      validatedSymbolCount = decoded.symbolCount;
      return decoded.symbolCount === SYMBOL_COUNT;
    },
    produce: async () => {
      producerCalls += 1;
      throw new Error('producer must not run on warm cache reuse');
    },
  });

  assert.equal(warm.reused, true);
  assert.equal(producerCalls, 1, 'warm reuse must not re-invoke producer');
  assert.equal(validatedSymbolCount, SYMBOL_COUNT);
  verifyPayload(warm.payload, 'warm');

  await orchestrator.close();
}

console.log('large-macho-analysis-artifact-budget: PASS');
