import test from 'node:test';
import assert from 'node:assert/strict';

import { analyzeCallGraphMetrics } from '../js/analysis/wasm-callgraph-metrics.js';
import { parseLocalTypesHeader } from '../js/analysis/types/core/c11-header-parser.js';
import { compileTil1, validateTil1Buffer, parseTil1Buffer } from '../js/analysis/types/core/til-binary-compiler.js';
import { compileSdkBatch } from '../js/analysis/types/core/sdk-batch-compiler.js';
import { promoteStructMemberSafe, TYPE_CONFIDENCE } from '../js/analysis/types/core/safe-type-promote.js';
import { IndexedDbTilStorage } from '../js/analysis/types/core/til-storage.js';
import { StackSlotOverrideRegistry } from '../js/analysis/recovery/stack-slot-override.js';
import { validateCustomAbiSpec, ABI_LOC_KIND, ABI_LOC_FLAGS } from '../js/analysis/recovery/custom-abi-spec.js';
import { requestJevFunctionAlternative } from '../js/analysis/query/jev-advisory.js';
import { selectJevRecoveryPlan } from '../js/analysis/query/jev-recovery.js';
import { pinpointFunction } from '../js/pinpoint.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';
import { FieldIndex } from '../js/fields.js';
import { foldShapes } from '../js/shapes.js';
import { mountHexSigPackToWasm } from '../js/analysis/signature/hexsig-hub-loader.js';
import { encodeHsig1Pack, encodeMatchResult32 } from '../js/analysis/signature/hex-sig-pack.js';
import { matchFunctionsCrossVersion } from '../js/analysis/signature/delta-porting.js';
import { scanCryptoConstants } from '../js/analysis/crypto-entropy.js';
import { parseDebugInfo } from '../js/analysis/debug/dwarf.js';
import { autoAnalyze } from '../js/auto.js';
import { TIL_PRIM, HEX_KIND, makeHexTypeId } from '../js/analysis/types/core/til-lite-data.js';

function fnv1a32(bytes, start = 0, end = bytes.length) {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// N4-1: wasm-callgraph-metrics extBase must not alias unified WASM type_arena
// ---------------------------------------------------------------------------
test('N4-1: analyzeCallGraphMetrics places extBase strictly above type_arena slots without corrupting mounted packs', () => {
  const memory = new WebAssembly.Memory({ initial: 4 }); // 256 KiB
  const slot0Ptr = 65536;
  const slot0Cap = 65536;
  const sentinel = new Uint8Array([0x54, 0x49, 0x4c, 0x31, 0xde, 0xad, 0xbe, 0xef]);
  new Uint8Array(memory.buffer, slot0Ptr, sentinel.length).set(sentinel);

  let observedPtrs = [];
  const mockExports = {
    memory,
    hex_engine_scratch_reset() {},
    // Force dynamic memory.grow fallback path
    hex_engine_scratch_alloc() { return 0; },
    hex_callgraph_scratch_bytes(n, e) { return n * 48 + e * 8 + 1024; },
    hex_type_arena_slot_cap(slotId) { return slotId === 0 ? slot0Cap : 0; },
    hex_type_arena_slot_ptr(slotId) { return slotId === 0 ? slot0Ptr : 0; },
    hex_analyze_callgraph(n, srcPtr, dstPtr, e, scratchPtr, scratchBytes, outSccPtr, outRolePtr, outScorePtr) {
      observedPtrs.push({ srcPtr, dstPtr, scratchPtr, outSccPtr, outRolePtr, outScorePtr });
      const scc = new Uint32Array(memory.buffer, outSccPtr, n);
      const role = new Uint8Array(memory.buffer, outRolePtr, n);
      const score = new Uint32Array(memory.buffer, outScorePtr, n);
      for (let i = 0; i < n; i++) {
        scc[i] = i;
        role[i] = 0;
        score[i] = 1;
      }
      return n;
    },
  };

  const N = 45000;
  const src = new Uint32Array(N);
  const dst = new Uint32Array(N);
  for (let i = 0; i < N; i++) { src[i] = i; dst[i] = (i + 1) % N; }
  const res1 = analyzeCallGraphMetrics(N, src, dst, { wasmExports: mockExports });
  const res2 = analyzeCallGraphMetrics(N, src, dst, { wasmExports: mockExports });

  assert.equal(res1.engine, 'wasm');
  assert.equal(res2.engine, 'wasm');
  assert.equal(observedPtrs.length, 2);
  for (const p of observedPtrs) {
    assert.ok(p.srcPtr >= slot0Ptr + slot0Cap, `srcPtr ${p.srcPtr} must be >= arena ceiling ${slot0Ptr + slot0Cap}`);
    assert.ok(p.scratchPtr >= slot0Ptr + slot0Cap);
  }
  assert.deepEqual(
    Array.from(new Uint8Array(memory.buffer, slot0Ptr, sentinel.length)),
    Array.from(sentinel),
    'mounted type_arena slot 0 bytes must remain untouched'
  );
});

// ---------------------------------------------------------------------------
// N4-2: c11-header-parser computeCompositeLayout visiting.delete(key)
// ---------------------------------------------------------------------------
test('N4-2: parseLocalTypesHeader lays out repeated struct fields and >64 flat struct fields accurately', () => {
  const header = `
    struct Point { int x; int y; };
    struct Rect { struct Point a; struct Point b; };
  `;
  const parsed = parseLocalTypesHeader(header);
  const rect = parsed.structs.get('Rect');
  assert.ok(rect);
  assert.equal(rect.size, 16);
  assert.equal(rect.members.length, 2);
  assert.equal(rect.members[0].offset, 0);
  assert.equal(rect.members[0].size, 8);
  assert.equal(rect.members[1].offset, 8);
  assert.equal(rect.members[1].size, 8);

  // >64 distinct flat struct fields must not trigger false maxDepth overflow
  const decls = [];
  const fields = [];
  for (let i = 0; i < 70; i++) {
    decls.push(`struct S${i} { int v; };`);
    fields.push(`struct S${i} f${i};`);
  }
  const bigHeader = `${decls.join('\n')}\nstruct BigFlat { ${fields.join(' ')} };`;
  const bigParsed = parseLocalTypesHeader(bigHeader);
  const big = bigParsed.structs.get('BigFlat');
  assert.ok(big);
  assert.equal(big.size, 70 * 4);
  assert.equal(big.members[69].offset, 69 * 4);
  assert.equal(big.members[69].size, 4);
});

// ---------------------------------------------------------------------------
// N4-3: til-binary-compiler validateTil1Buffer full ExtChunk validation
// ---------------------------------------------------------------------------
test('N4-3: validateTil1Buffer accepts valid ExtChunk and rejects corrupted ExtChunk bounds/counts', () => {
  const structTid = 0x1000;
  const enumTid = 0x1001;
  const validBytes = compileTil1({
    packId: 'ext-valid',
    isCore: false,
    localTidRelative: true,
    types: [
      { tid: structTid, name: 'MyStruct', kind: HEX_KIND.STRUCT, bits: 64, qualifiers: 0, pointeeTid: 0 },
      { tid: enumTid, name: 'MyEnum', kind: HEX_KIND.SCALAR, bits: 32, qualifiers: 0, pointeeTid: TIL_PRIM.I32 },
    ],
    functions: [],
    selectors: [],
    enums: [{ tid: enumTid, name: 'MyEnum', items: [{ name: 'E_ONE', value: 1 }] }],
    structLayouts: [{
      tid: structTid,
      name: 'MyStruct',
      totalSize: 8,
      members: [{ offset: 0, name: 'x', hexType: makeHexTypeId({ baseTilId: TIL_PRIM.I32 }), size: 4, bfLsb: 0, bfWidth: 0 }],
    }],
  });

  const okRes = validateTil1Buffer(validBytes);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.header.hasExtChunk, true);
  const parsed = parseTil1Buffer(validBytes);
  assert.equal(parsed.enums.length, 1);
  assert.equal(parsed.structLayouts.length, 1);

  const recomputeTil1Checksum = (buf) => {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    dv.setUint32(0x20, 0, true);
    let h = 0x811c9dc5;
    for (let i = 0; i < buf.length; i += 1) {
      h ^= buf[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    dv.setUint32(0x20, h >>> 0, true);
  };

  // Corrupt enumCount to 0x00ffffff and recompute valid TIL1 FNV-32 checksum at 0x20
  const badEnumCount = validBytes.slice();
  const dv1 = new DataView(badEnumCount.buffer, badEnumCount.byteOffset, badEnumCount.byteLength);
  dv1.setUint32(okRes.header.extChunkOff, 0x00ffffff, true);
  recomputeTil1Checksum(badEnumCount);
  const res1 = validateTil1Buffer(badEnumCount);
  assert.equal(res1.ok, false);
  assert.match(String(res1.error || ''), /ExtChunk/i, `expected ExtChunk error, got: ${res1.error}`);

  // Corrupt layout member nameOff to out-of-bounds offset and recompute valid TIL1 checksum at 0x20
  const badNameOff = validBytes.slice();
  const dv2 = new DataView(badNameOff.buffer, badNameOff.byteOffset, badNameOff.byteLength);
  const layoutDefsOff = okRes.header.extChunkOff + 8 + 1 * 8;
  const relMembersOff = dv2.getUint32(layoutDefsOff + 8, true);
  const membersOff = okRes.header.extChunkOff + relMembersOff;
  dv2.setUint32(membersOff + 8, 0x00ffffff, true);
  recomputeTil1Checksum(badNameOff);
  const res2 = validateTil1Buffer(badNameOff);
  assert.equal(res2.ok, false);
  assert.match(String(res2.error || ''), /ExtChunk/i, `expected ExtChunk error, got: ${res2.error}`);
});

// ---------------------------------------------------------------------------
// N4-4: sdk-batch-compiler mergeUnit remaps type.pointeeTid
// ---------------------------------------------------------------------------
test('N4-4: compileSdkBatch remaps type.pointeeTid when merging multiple IR units', async () => {
  const cHeader = 'struct Foo { int a; };';
  const gdtJson = JSON.stringify({
    name: 'unit2',
    structs: [{ name: 'Bar', size: 8, members: [{ name: 'v', offset: 0, type: 'int64_t', size: 8 }] }],
    typedefs: [{ name: 'MyBar', target: 'Bar' }],
  });

  const compiled = await compileSdkBatch(
    [
      { path: 'a.h', content: cHeader },
      { path: 'b.json', content: gdtJson },
    ],
    { packId: 'multi-unit', compress: false }
  );
  assert.equal(compiled.packs.length, 1);
  const parsed = parseTil1Buffer(compiled.packs[0].tilBytes);
  const foo = parsed.types.find((t) => t.name === 'Foo');
  const bar = parsed.types.find((t) => t.name === 'Bar');
  const myBar = parsed.types.find((t) => t.name === 'MyBar');
  assert.ok(foo && bar && myBar);
  assert.notEqual(foo.tid, bar.tid);
  assert.equal(myBar.pointeeTid, bar.tid, 'MyBar.pointeeTid must point to Bar, not Foo');
});

// ---------------------------------------------------------------------------
// PR9993-DUPINC: repeated includes preserve packs, SCC order, and diagnostics.
// ---------------------------------------------------------------------------
test('PR9993-DUPINC: compileSdkBatch deduplicates repeated #include edges without changing packs, cycles, or unsafe-include diagnostics', async () => {
  const opts = { packId: 'dupinc', compress: false };
  const star = (leaves, dups) => {
    const files = [{ path: 't.h', content: 'struct Target { int x; };\n' }];
    files.push({ path: 'common.h', content: '#include "t.h"\n'.repeat(dups) });
    for (let i = 0; i < leaves; i++) {
      files.push({ path: `leaf${i}.h`, content: `#include "common.h"\nstruct Leaf${i} { int v; };\n` });
    }
    return files;
  };

  // Semantic preservation: duplicate includes must not change pack bytes.
  const dupSmall = await compileSdkBatch(star(3, 50), opts);
  const onceSmall = await compileSdkBatch(star(3, 1), opts);
  assert.equal(dupSmall.packs[0].sha256, onceSmall.packs[0].sha256);
  assert.ok(Buffer.from(dupSmall.packs[0].tilBytes).equals(Buffer.from(onceSmall.packs[0].tilBytes)));
  assert.deepEqual(dupSmall.cyclesDetected, []);

  // SCC order preservation: duplicated cycle edges keep the same SCC order.
  const cycDup = await compileSdkBatch([
    { path: 'a.h', content: '#include "b.h"\n#include "b.h"\n#include "b.h"\nstruct A { int x; };\n' },
    { path: 'b.h', content: '#include "a.h"\n#include "a.h"\nstruct B { int y; };\n' },
  ], opts);
  const cycOnce = await compileSdkBatch([
    { path: 'a.h', content: '#include "b.h"\nstruct A { int x; };\n' },
    { path: 'b.h', content: '#include "a.h"\nstruct B { int y; };\n' },
  ], opts);
  assert.deepEqual(cycDup.cyclesDetected, [['b.h', 'a.h']]);
  assert.deepEqual(cycDup.cyclesDetected, cycOnce.cyclesDetected);
  assert.equal(cycDup.packs[0].sha256, cycOnce.packs[0].sha256);

  // Alias spellings resolving to one canonical path collapse to one edge.
  const aliasDup = await compileSdkBatch([
    { path: 'sub/target.h', content: 'struct T { int x; };\n' },
    { path: 'common.h', content: '#include "target.h"\n#include "sub/target.h"\n#include "other/target.h"\n#include "target.h"\nstruct C { int y; };\n' },
  ], opts);
  const aliasOnce = await compileSdkBatch([
    { path: 'sub/target.h', content: 'struct T { int x; };\n' },
    { path: 'common.h', content: '#include "sub/target.h"\nstruct C { int y; };\n' },
  ], opts);
  assert.equal(aliasDup.packs[0].sha256, aliasOnce.packs[0].sha256);

  // PR9993-LAZYBASE (PR #9993 review PRRT_kwDOTzQT387B5rms): the fallback
  // basename split must run only on an exact-path miss. Failing input on
  // unmodified HEAD: common.h with 50x `#include "sub/target.h"` (exact)
  // split 'sub/target.h' 102 times (2 one-time registration + 2/include);
  // expected <=57 (2 registration + 1 validation/include + 5 benign slack
  // for incidental splits; still far below the 102 baseline), pack bytes
  // unchanged. Counting splits is deterministic, unlike timing the small
  // allocation. Basename control: 50x `#include "target.h"` (no exact
  // target.h file) must still resolve via fallback to sub/target.h.
  const slashSplitsOn = async (files, watched) => {
    const originalSplit = String.prototype.split;
    let count = 0;
    String.prototype.split = function (...args) {
      if (args[0] === '/' && String(this) === watched) count += 1;
      return originalSplit.apply(this, args);
    };
    try {
      return { result: await compileSdkBatch(files, opts), count };
    } finally {
      String.prototype.split = originalSplit;
    }
  };
  const repeated = 50;
  const exactControl = (repeats) => [
    { path: 'sub/target.h', content: 'struct T { int x; };\n' },
    { path: 'common.h', content: `#include "sub/target.h"\n`.repeat(repeats) + 'struct C { int y; };\n' },
  ];
  const exactDup = await slashSplitsOn(exactControl(repeated), 'sub/target.h');
  const exactOnce = await compileSdkBatch(exactControl(1), opts);
  assert.equal(exactDup.result.packs[0].sha256, exactOnce.packs[0].sha256);
  assert.ok(
    exactDup.count <= 2 + repeated + 5,
    `exact includes split fallback basename: ${exactDup.count} splits on 'sub/target.h' for ${repeated} repeats, expected <= ${2 + repeated + 5}`
  );

  const basenameControl = (repeats) => [
    { path: 'sub/target.h', content: 'struct T { int x; };\n' },
    { path: 'common.h', content: `#include "target.h"\n`.repeat(repeats) + 'struct C { int y; };\n' },
  ];
  const basenameDup = await compileSdkBatch(basenameControl(repeated), opts);
  assert.equal(basenameDup.packs[0].sha256, exactOnce.packs[0].sha256);
  // Fallback edge is real even apart from pack bytes: it closes a cycle.
  const basenameCycle = await compileSdkBatch([
    { path: 'sub/target.h', content: '#include "common.h"\nstruct T { int x; };\n' },
    { path: 'common.h', content: '#include "target.h"\n#include "target.h"\nstruct C { int y; };\n' },
  ], opts);
  assert.deepEqual(basenameCycle.cyclesDetected, [['sub/target.h', 'common.h']]);

  // Both-files-present collision: top-level target.h is registered first
  // (so basename 'target.h' -> target.h), yet exact 'sub/target.h' must
  // win. Basename-wins would close target.h <-> common.h as a cycle; the
  // inverse include proves that cycle is detectable in this same setup.
  const collisionFiles = (includePath) => [
    { path: 'target.h', content: '#include "common.h"\nstruct Top { int t; };\n' },
    { path: 'sub/target.h', content: 'struct Nested { int n; };\n' },
    { path: 'common.h', content: `#include "${includePath}"\nstruct C { int y; };\n` },
  ];
  const collision = await compileSdkBatch(collisionFiles('sub/target.h'), opts);
  assert.deepEqual(collision.cyclesDetected, []);
  const collisionInverse = await compileSdkBatch(collisionFiles('target.h'), opts);
  assert.deepEqual(collisionInverse.cyclesDetected, [['target.h', 'common.h']]);

  // Diagnostic preservation: an unsafe duplicate still throws after a safe include.
  await assert.rejects(
    () => compileSdkBatch([
      { path: 'target.h', content: 'struct T { int x; };\n' },
      { path: 'common.h', content: '#include "target.h"\n#include "../target.h"\n' },
    ], opts),
    /Unsafe #include '..\/target\.h' in 'common\.h': Path traversal/
  );

  // Scale regression: 2,000 leaves x 120,000 duplicate includes. Unmodified
  // HEAD needs >7s here (raw edge re-scans); deduped edges cost ~1.1s of
  // parsing on the baseline host, so a 3s bound separates the two by >2x.
  const started = process.cpuUsage();
  const scaled = await compileSdkBatch(star(2000, 120000), { packId: 'dupinc-scale', compress: false });
  const { user, system } = process.cpuUsage(started);
  const cpuMs = (user + system) / 1000;
  assert.equal(scaled.packs.length, 1);
  assert.equal(scaled.packs[0].typeCount, 2001);
  assert.deepEqual(scaled.cyclesDetected, []);
  assert.ok(
    cpuMs < 3000,
    `duplicate-include scale graph used ${cpuMs.toFixed(0)}ms CPU, expected < 3000ms`
  );
});

// ---------------------------------------------------------------------------
// N4-5: Promise.race loser rejections do not trigger UnhandledPromiseRejection
// ---------------------------------------------------------------------------
test('N4-5: pinpointFunction and selectJevRecoveryPlan suppress losing Promise.race rejections on timeout', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    // 1. selectJevRecoveryPlan: client.call rejects AFTER timeout fires
    const planner = {
      plan: () => ({ functions: [] }),
      choices: () => [
        { className: 'Player', address: 0x1000n, method: 'getHp', proof: 'p1', declaredSizeBytes: 32n },
        { className: 'Player', address: 0x2000n, method: 'setHp', proof: 'p2', declaredSizeBytes: 32n },
      ],
    };
    const client = {
      call({ signal }) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            setTimeout(() => reject(new Error('late-jev-reject')), 15);
          }, { once: true });
        });
      },
    };
    const rec = await selectJevRecoveryPlan('hp', planner, {
      enabled: true,
      client,
      isCurrent: () => true,
      timeoutMs: 10,
    });
    assert.equal(rec.source, 'hex');

    // 2. pinpointFunction: analyze rejects AFTER perFunctionBudgetMs timeout fires
    const goal = { id: 'hp', expects: {} };
    const candidate = { addr: 0x1000n, name: 'hp_fn', score: 30, reasons: [] };
    const analyze = (_addr, _end, opts) => new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener('abort', () => {
        setTimeout(() => reject(new Error('late-analyze-reject')), 15);
      }, { once: true });
    });
    await pinpointFunction(goal, [candidate], {
      analyze,
      perFunctionBudgetMs: 10,
    });

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.map(String).join(', ')}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---------------------------------------------------------------------------
// N4-6: InvestigationService #globalAccessScanner honors options.signal
// ---------------------------------------------------------------------------
test('N4-6: InvestigationService globalAccessScanner stops scanning remaining regions when signal aborts', async () => {
  const scannedRegions = [];
  const outerAc = new AbortController();
  const regions = [
    { id: 'r0', exec: true, vmAddr: 0x1000n, size: 0x1000n },
    { id: 'r1', exec: true, vmAddr: 0x2000n, size: 0x1000n },
  ];
  const app = {
    epoch: 1,
    binaryId: 'bin-test',
    analysisQueries: {
      snapshot: async () => ({ snapshotId: 'snap-test', binaryId: 'bin-test' }),
      binaryInfo: async () => ({ value: { binaryId: 'bin-test', arch: 'arm64' } }),
    },
    regions,
    region: regions[0],
    programRegions: () => regions,
    ensureShapes: async () => app.shapes,
    ensureMetadata: async () => ({ fields: app.fields }),
    symbols: { symbolCount: 0, functionCount: 0, nameAt: () => null },
    fields: new FieldIndex(null),
    program: {
      functionRange: () => null,
      functionStartOf: () => null,
      calleesOf: () => [],
      callersOf: () => [],
      functionsReferencing: () => [],
      callCountOf: () => 0,
      statsOf: () => ({ total: 0 }),
    },
    strings: [],
    shapes: foldShapes({
      count: 1,
      disp: Int32Array.from([0x24]),
      size: Uint8Array.from([4]),
      flags: Uint8Array.from([1 | 4 | 8]),
      amtKind: Uint8Array.from([2]),
      amtDisp: Int32Array.from([0]),
      addr: BigUint64Array.from([0x1000n]),
      span: Uint32Array.from([0x100]),
    }),
    backend: {
      fieldAccessMany(regionId) {
        scannedRegions.push(regionId);
        let cancelFn = null;
        const p = new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve(new Map()), 500);
          cancelFn = () => {
            clearTimeout(t);
            reject(new Error('cancelled-by-signal'));
          };
        });
        p.cancel = () => cancelFn?.();
        return p;
      },
      strings: () => Promise.resolve([]),
      scanProgram: () => Promise.resolve({ refs: [], calls: [], stats: [] }),
      shapes: () => Promise.resolve({ count: 1, disp: Int32Array.from([0x24]), size: Uint8Array.from([4]), flags: Uint8Array.from([1 | 4 | 8]), amtKind: Uint8Array.from([2]), amtDisp: Int32Array.from([0]), addr: BigUint64Array.from([0x1000n]), span: Uint32Array.from([0x100]) }),
    },
  };
  const svc = new InvestigationService(app);
  const timer = setTimeout(() => outerAc.abort('cancel-scan'), 25);
  try {
    await svc.investigate({ id: 'hp', title: 'HP', strong: [/hp/i], weak: [], expects: {} }, { signal: outerAc.signal });
  } catch {
    // expected abort
  } finally {
    clearTimeout(timer);
  }
  assert.deepEqual(scannedRegions, ['r0'], 'second exec region must not be scanned after abort');
});

// ---------------------------------------------------------------------------
// N4-7: safe-type-promote confidence monotonicity on replace_overlapping & split_container
// ---------------------------------------------------------------------------
test('N4-7: promoteStructMemberSafe blocks lower-confidence replace_overlapping and split_container while keeping USER_PINNED overwrite', () => {
  const notesStructs = {
    Actor: {
      name: 'Actor',
      members: [
        { name: 'hp_block', type: 'uint64_t', offset: 0, size: 8, confidence: TYPE_CONFIDENCE.TIL_MATCH },
      ],
    },
    Pinned: {
      name: 'Pinned',
      members: [
        { name: 'old_f', type: 'uint64_t', offset: 0, size: 8, confidence: TYPE_CONFIDENCE.USER_PINNED },
      ],
    },
  };

  // HEURISTIC must NOT replace TIL_MATCH
  const r1 = promoteStructMemberSafe(
    notesStructs,
    'Actor',
    { name: 'guess', type: 'uint32_t', offset: 0, size: 4, confidence: TYPE_CONFIDENCE.HEURISTIC },
    { resolution: 'replace_overlapping' }
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'lower_confidence');

  // HEURISTIC must NOT split TIL_MATCH
  const r2 = promoteStructMemberSafe(
    notesStructs,
    'Actor',
    { name: 'guess_lo', type: 'uint32_t', offset: 0, size: 4, confidence: TYPE_CONFIDENCE.HEURISTIC },
    { resolution: 'split_container' }
  );
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'lower_confidence');

  // Higher confidence (USER_PINNED) CAN split TIL_MATCH
  const r3 = promoteStructMemberSafe(
    notesStructs,
    'Actor',
    { name: 'hp', type: 'int32_t', offset: 0, size: 4, confidence: TYPE_CONFIDENCE.USER_PINNED },
    { resolution: 'split_container' }
  );
  assert.equal(r3.ok, true);

  // USER_PINNED -> USER_PINNED with allowOverwritePinned: true still succeeds (Gate 1 ADJUST)
  const r4 = promoteStructMemberSafe(
    notesStructs,
    'Pinned',
    { name: 'new_f', type: 'uint32_t', offset: 0, size: 4, confidence: TYPE_CONFIDENCE.USER_PINNED },
    { resolution: 'replace_overlapping', allowOverwritePinned: true }
  );
  assert.equal(r4.ok, true);
});

// ---------------------------------------------------------------------------
// N4-8: dwarf.js createStringResolver exposes decodedBudget for DW_FORM_string
// ---------------------------------------------------------------------------
test('N4-8: DwarfDebugInfoProvider enforces maxDecodedStringBytes on inline DW_FORM_string', () => {
  // Build minimal DWARF v4 CU with 1 subprogram DIE having DW_AT_name (DW_FORM_string = 0x08) of 128 bytes
  const longName = 'A'.repeat(128);
  const abbrev = Uint8Array.from([
    1,    // abbrev code 1
    0x2e, // DW_TAG_subprogram
    0,    // DW_CHILDREN_no
    0x03, 0x08, // DW_AT_name, DW_FORM_string
    0, 0, // end of attrs
    0,    // end of table
  ]);
  const nameBytes = new TextEncoder().encode(longName + '\0');
  const cuBodyLen = 2 + 4 + 1 + 1 + nameBytes.length; // version(2) + abbrevOff(4) + addrSize(1) + abbrevCode(1) + inlineStr
  const info = new Uint8Array(4 + cuBodyLen);
  const dv = new DataView(info.buffer);
  dv.setUint32(0, cuBodyLen, true);
  dv.setUint16(4, 4, true); // DWARF v4
  dv.setUint32(6, 0, true); // abbrev offset 0
  info[10] = 8;             // addr_size 8
  info[11] = 1;             // abbrev code 1
  info.set(nameBytes, 12);

  const parsed = parseDebugInfo(
    { debug_info: info, debug_abbrev: abbrev },
    { maxDecodedStringBytes: 32, maxRecords: 1000, maxBytesScanned: 1024 * 1024, maxDepth: 16 },
    { endian: 'little' }
  );
  // With maxDecodedStringBytes: 32, a 128-char (256-byte UTF-16) DW_FORM_string must exhaust decodedBudget
  assert.equal(parsed.complete, false, 'expected complete=false when DW_FORM_string exceeds maxDecodedStringBytes');
  assert.ok(
    parsed.diagnostics.some((d) => /string|budget/i.test(d)),
    `expected decoded string budget exhaustion diagnostic, got: ${JSON.stringify(parsed.diagnostics)}`
  );
});

// ---------------------------------------------------------------------------
// N4-9: hexsig-hub-loader mountHexSigPackToWasm does not treat status=3 as matched
// ---------------------------------------------------------------------------
test('N4-9: mountHexSigPackToWasm treats status=3 (NEED_CG_TIEBREAK) as unmatched', () => {
  const pack = encodeHsig1Pack({ entries: [
    {
      arch: 1,
      libId: 1,
      name: '_ambiguous_fn',
      symbolName: '_ambiguous_fn',
      pattern: new Uint8Array(32).fill(0x1f),
      mask: new Uint8Array(32).fill(0xff),
      prologueLen: 16,
      l1Simhash64: 0x1234n,
      l2WlHash64: 0x5678n,
      l3ConstHash64: 0n,
      l3StrHash64: 0n,
      l1Minhash: [1, 2, 3, 4],
      l1OpProfile32: 0x01020304,
      l2BbCount: 2,
      l2EdgeCount: 1,
      l2MaxLoopDepth: 0,
      l2LoopCount: 0,
      l3CryptoMask: 0,
      l3LibHintMask: 0,
      flags: 0,
    },
  ] });

  const memory = new WebAssembly.Memory({ initial: 4 });
  let mockStatus = 3; // NEED_CG_TIEBREAK
  let cursor = 1024;
  const mockEx = {
    memory,
    hex_type_arena_alloc_slot(_slot, bytes) { const p = cursor; cursor += ((bytes + 7) & ~7); return p; },
    hex_hexsig_mount() { return 0; },
    hex_engine_scratch_reset() {},
    hex_engine_scratch_alloc(bytes) { const p = cursor; cursor += ((bytes + 7) & ~7); return p; },
    hex_hexsig_match_fn(_codePtr, _len, _archId, outPtr) {
      const encoded = encodeMatchResult32({
        entryIndex: 0,
        confidence: 800,
        runnerUpConf: 790,
        status: mockStatus,
        libId: 1,
        nameOff: 0xffffffff,
        nameLen: 0,
      });
      new Uint8Array(memory.buffer, outPtr, 32).set(encoded);
      return 0;
    },
  };

  const mounted = mountHexSigPackToWasm(pack, null, { wasmExports: mockEx });
  assert.equal(mounted?.engine, 'wasm');

  mockStatus = 3;
  const rTie = mounted.matchFn(new Uint8Array(16).fill(0x1f), 1);
  assert.equal(rTie.matched, false);
  assert.equal(rTie.symbolName, null);
  assert.equal(rTie.entryIndex, -1);

  mockStatus = 1;
  const rExact = mounted.matchFn(new Uint8Array(16).fill(0x1f), 1);
  assert.equal(rExact.matched, true);
  assert.equal(rExact.symbolName, '_ambiguous_fn');
});

// ---------------------------------------------------------------------------
// N4-10: delta-porting stringJaccardBonus deduplicates newStrings
// ---------------------------------------------------------------------------
test('N4-10: portSymbolsDelta computes bounded Jaccard bonus even with duplicate newStrings', () => {
  const fp = {
    l1Simhash64: 0x1111222233334444n,
    l2WlHash64: 0x5555666677778888n,
    l3ConstHash64: 0n,
    l3StrHash64: 0n,
    l1Minhash: [1, 2, 3, 4],
    l1OpProfile32: 0x01010101,
    l2BbCount: 4,
    l2EdgeCount: 4,
    l2MaxLoopDepth: 0,
    l2LoopCount: 0,
    l3CryptoMask: 0,
    l3LibHintMask: 0,
  };
  const resDup = matchFunctionsCrossVersion(
    [{ va: 0x1000n, name: 'symA', fingerprint: fp, strings: ['hello', 'world'] }],
    [{ va: 0x2000n, fingerprint: fp, strings: ['hello', 'hello', 'hello', 'hello', 'world'] }]
  );
  const resUnique = matchFunctionsCrossVersion(
    [{ va: 0x1000n, name: 'symA', fingerprint: fp, strings: ['hello', 'world'] }],
    [{ va: 0x2000n, fingerprint: fp, strings: ['hello', 'world'] }]
  );
  assert.equal(resDup.matches.length, 1);
  assert.equal(resUnique.matches.length, 1);
  assert.equal(resDup.matches[0].score, resUnique.matches[0].score, 'duplicate strings in newStrings must produce identical Jaccard score');
});

// ---------------------------------------------------------------------------
// N4-11: auto.js budgetExceeded tracks per-function timeouts even with { signal, perFunctionBudgetMs }
// ---------------------------------------------------------------------------
test('N4-11: autoAnalyze records budgetExceeded when pinpoint calls analyze with { signal, perFunctionBudgetMs }', async (t) => {
  let analyzeCalls = 0;
  const targetAddr = 0x1000n;
  const symbols = {
    symbolCount: 1,
    functionCount: 1,
    addrs: [targetAddr],
    names: ['Hero_applyHpDamage'],
    funcs: BigUint64Array.from([targetAddr]),
    nameAt: (a) => (a === targetAddr ? 'Hero_applyHpDamage' : null),
    functionStartAt: (a) => (a === targetAddr ? targetAddr : null),
  };
  const program = {
    statsComplete: true,
    functionRange: (a) => (a === targetAddr ? { start: targetAddr, end: 0x1040n } : null),
    calleesOf: () => [],
    callersOf: () => [],
    functionsReferencing: () => [],
    callCountOf: () => 5,
    statsOf: () => ({ total: 10, numeric: 2, store: 2, cmp: 1, covered: true }),
  };
  const analyze = async (_addr, _end, opts) => {
    analyzeCalls += 1;
    // Simulate per-function timeout rejection
    const err = new Error('timeout');
    err.reason = 'per-function-budget-exceeded';
    err.code = 'pinpoint-analysis-timeout';
    assert.ok(opts && typeof opts === 'object', 'pinpoint passes options object');
    throw err;
  };
  const input = {
    goals: [
      { id: 'hp', title: 'HP', strong: [/hp/i], weak: [], expects: { store: true } },
      { id: 'damage', title: 'Damage', strong: [/damage/i], weak: [], expects: { store: true } },
    ],
    strings: [],
    program,
    symbols,
    analyze,
    deep: true,
    perFunctionBudgetMs: 25,
  };
  const rejected = await autoAnalyze(input);
  assert.equal(analyzeCalls, 1, 'timed-out function must not be re-analyzed across goals or deep phase');

  // REG-AUTO-TIMEOUT: Results must distinguish missing evidence from a
  // completed check with no match, even when every goal was visited.
  const { createAnalysisSnapshot } = await import('../js/analysis/query/snapshot.js');
  const { createProductSurfaceQueries } = await import('../js/analysis/query/product-surface.js');
  const { loadCanonicalClaims } = await import('../js/ui/product-hardened.js');
  const snapshot = createAnalysisSnapshot({ binaryId:'timeout', analysisEpoch:1 });
  const status = async (report) => {
    assert.equal(report.unexamined.length, 0);
    const app = { autoReport:{ report }, analysisQueries:{ snapshot:async () => snapshot } };
    return (await loadCanonicalClaims(createProductSurfaceQueries(app), snapshot)).completeness;
  };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const late = await autoAnalyze({ ...input, analyze:async (_addr, _end, opts) => {
    // A synchronous check can outlast the watchdog before its timer fires.
    if (opts) now += opts.perFunctionBudgetMs + 1;
    return null;
  } });
  const empty = await autoAnalyze({ ...input, analyze:async () => null });
  assert.equal(await status(empty), 'complete');
  assert.equal(await status(rejected), 'partial');
  assert.equal(await status(late), 'partial');
});

// ---------------------------------------------------------------------------
// N4-12: til-storage IndexedDbTilStorage rejects on tx.onabort
// ---------------------------------------------------------------------------
test('N4-12: IndexedDbTilStorage put/delete/clear reject cleanly when transaction aborts', async () => {
  const makeAbortingDb = () => ({
    transaction() {
      const tx = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: new Error('quota-aborted'),
        objectStore() {
          return {
            getAll() {
              const req = { onsuccess: null, onerror: null, result: [] };
              queueMicrotask(() => tx.onabort?.());
              return req;
            },
            delete() { queueMicrotask(() => tx.onabort?.()); },
            clear() { queueMicrotask(() => tx.onabort?.()); },
          };
        },
      };
      return tx;
    },
  });

  const storage = new IndexedDbTilStorage();
  storage._open = async () => makeAbortingDb();

  await assert.rejects(() => storage.put('k1', new Uint8Array([1, 2, 3])), /quota-aborted|aborted/);
  await assert.rejects(() => storage.delete('k1'), /quota-aborted|aborted/);
  await assert.rejects(() => storage.clear(), /quota-aborted|aborted/);
});

// ---------------------------------------------------------------------------
// N4-13: stack-slot-override splitSlot validates positive integer subSlot byteSize
// ---------------------------------------------------------------------------
test('N4-13: StackSlotOverrideRegistry.splitSlot rejects non-positive or non-integer sub-slot sizes', () => {
  const reg = new StackSlotOverrideRegistry();
  assert.equal(reg.setOverride(0x1000n, { spOffset: 0, byteSize: 8 }).ok, true);

  const neg = reg.splitSlot(0x1000n, 0, [{ byteSize: 12 }, { byteSize: -4 }]);
  assert.equal(neg.ok, false);
  assert.equal(neg.reason, 'invalid_subslot_byte_size');

  const zero = reg.splitSlot(0x1000n, 0, [{ byteSize: 8 }, { byteSize: 0 }]);
  assert.equal(zero.ok, false);
  assert.equal(zero.reason, 'invalid_subslot_byte_size');

  const frac = reg.splitSlot(0x1000n, 0, [{ byteSize: 4.5 }, { byteSize: 3.5 }]);
  assert.equal(frac.ok, false);
  assert.equal(frac.reason, 'invalid_subslot_byte_size');
});

// ---------------------------------------------------------------------------
// N4-14: custom-abi-spec validateCustomAbiSpec checks isFrameOrLinkReg on GPR_PAIR regIdHi
// ---------------------------------------------------------------------------
test('N4-14: validateCustomAbiSpec rejects GPR_PAIR with FP/LR in regIdHi unless ALLOW_FP_LR is set', () => {
  const archAdapter = {
    spRegId: 31,
    isFrameOrLinkReg: (r) => r === 29 || r === 30,
  };
  const blocked = validateCustomAbiSpec({
    argCount: 1,
    spPurgeBytes: 0,
    argLocs: [{ locKind: ABI_LOC_KIND.GPR_PAIR, regId: 0, regIdHi: 29, locFlags: 0 }],
  }, archAdapter);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'arg0:fp_lr_requires_allow_flag');

  const allowed = validateCustomAbiSpec({
    argCount: 1,
    spPurgeBytes: 0,
    argLocs: [{ locKind: ABI_LOC_KIND.GPR_PAIR, regId: 0, regIdHi: 29, locFlags: ABI_LOC_FLAGS.ALLOW_FP_LR }],
  }, archAdapter);
  assert.equal(allowed.ok, true);
});

// ---------------------------------------------------------------------------
// N4-15: jev-advisory requestJevFunctionAlternative checks options.signal.aborted before fetch
// ---------------------------------------------------------------------------
test('N4-15: requestJevFunctionAlternative skips fetch when options.signal is already aborted', async () => {
  const ac = new AbortController();
  ac.abort('already-cancelled');
  let fetchCalls = 0;
  const res = await requestJevFunctionAlternative(
    'find hp function',
    [{ addr: 0x1000n, name: 'f1', reasons: [] }, { addr: 0x2000n, name: 'f2', reasons: [] }],
    {
      enabled: true,
      apiKey: 'test-key',
      signal: ac.signal,
      fetchImpl: async () => { fetchCalls += 1; throw new Error('must-not-be-called'); },
    }
  );
  assert.equal(fetchCalls, 0);
  assert.equal(res.advisory.source, 'none');
});

// ---------------------------------------------------------------------------
// N4-16: crypto-entropy scanCryptoConstants falls back to JS when scratch alloc fails
// ---------------------------------------------------------------------------
test('N4-16: scanCryptoConstants throws to JS fallback on scratch alloc failure instead of returning empty', () => {
  // Buffer containing AES S-Box prefix (16 bytes)
  const aesSbox = Uint8Array.from([
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5,
    0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  ]);
  const buf = new Uint8Array(64);
  buf.set(aesSbox, 16);

  // Requesting a huge maxHits causes remain * 12 > 2.5MB WASM scratch arena -> scratch_alloc returns 0
  // Previously L231 did `break` and returned [] with engine='wasm'; now it falls back to JS and finds AES S-Box.
  const hits = scanCryptoConstants(buf, { baseAddress: 0x4000n, maxHits: 1_000_000 });
  assert.ok(hits.length >= 1, 'must fall back to JS and detect AES S-Box when WASM scratch_alloc fails');
  assert.equal(hits[0].id, 'aes-sbox');
  assert.equal(hits[0].address, 0x4010n);
});
