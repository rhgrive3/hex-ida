import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { transformSync } from 'esbuild';

import {
  createLivePropagationController,
  normalizePropagationAddr,
} from '../js/analysis/live-propagation.js';
import {
  analyzeFunctionCached,
  clearAnalysisCache,
  invalidateAnalysisCacheAt,
} from '../js/analyze.js';
import {
  createAppAnalysisQueryAdapter,
  hasUserFunctionPrototype,
  resolveUserFunctionPrototype,
} from '../js/analysis/query/app-adapter.js';
import { Backend } from '../js/backend.js';
import { buildSemanticModel } from '../js/blocks.js';
import { decompiledText } from '../js/decompile.js';
import { NoteStore } from '../js/names.js';
import { getCallersForApp, parseNoteEventAddr } from '../js/ui/product-base.js';

// ---------------------------------------------------------------------------
// 1. Live Propagation controller unit tests
// ---------------------------------------------------------------------------

test('normalizePropagationAddr validates non-negative addresses and rejects invalid inputs', () => {
  assert.equal(normalizePropagationAddr(0x1000n), 0x1000n);
  assert.equal(normalizePropagationAddr(0), 0n);
  assert.equal(normalizePropagationAddr(4096), 4096n);
  assert.equal(normalizePropagationAddr('0x1000'), 0x1000n);
  assert.equal(normalizePropagationAddr(' 4096 '), 4096n);

  assert.equal(normalizePropagationAddr(null), null);
  assert.equal(normalizePropagationAddr(undefined), null);
  assert.equal(normalizePropagationAddr(-1), null);
  assert.equal(normalizePropagationAddr(-4n), null);
  assert.equal(normalizePropagationAddr(''), null);
  assert.equal(normalizePropagationAddr('   '), null);
  assert.equal(normalizePropagationAddr('not-an-addr'), null);
  assert.equal(normalizePropagationAddr(Number.NaN), null);
  assert.equal(normalizePropagationAddr(1.5), null);
});

test('createLivePropagationController coalesces rapid updates within debounce window and invokes invalidateScoped strictly once', async () => {
  const invalidatedAddrs = [];
  let scopedCalls = 0;
  let clearAllCalls = 0;
  const flushedEpochs = [];
  const dispatched = [];

  const ctrl = createLivePropagationController({
    debounceMs: 25,
    getCallers: (addr) => {
      if (addr === 0x1000n) return [0x2000n, 0x3000n, 0x2000n];
      if (addr === 0x1040n) return [0x3000n, 0x4000n];
      return [];
    },
    invalidateDecompileCache: (va) => invalidatedAddrs.push(va),
    invalidateScoped: () => { scopedCalls += 1; },
    clearAllCaches: () => { clearAllCalls += 1; },
    onFlushed: (epoch) => flushedEpochs.push(epoch),
    dispatchEvent: (ev) => dispatched.push(ev),
  });

  ctrl.notifySymbolRenamed({ addr: 0x1000n, newName: 'foo' });
  ctrl.notifyTypeChanged({ addr: '0x1040', action: 'commit', afterType: 'int' });
  ctrl.notifySymbolRenamed({ addr: null });
  ctrl.notifyTypeChanged({ addr: -1n });

  assert.equal(dispatched.length, 0, 'should debounce before flushing');
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(ctrl.getEpoch(), 1);
  assert.deepEqual(flushedEpochs, [1]);
  assert.equal(scopedCalls, 1);
  assert.equal(clearAllCalls, 0);
  assert.deepEqual(
    invalidatedAddrs.sort((a, b) => (a < b ? -1 : 1)),
    [0x1000n, 0x1040n, 0x2000n, 0x3000n, 0x4000n],
  );
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'hex:analysis-propagated');
  assert.equal(dispatched[0].detail.bulk, false);
  assert.equal(dispatched[0].detail.epoch, 1);
  assert.equal(dispatched[0].detail.targetAddr, null);
  assert.equal(dispatched[0].detail.affectedAddrs.length, 5);

  ctrl.dispose();
});

test('createLivePropagationController enforces maxAffectedCallers cap and survives getCallers throwing', () => {
  const invalidated = [];
  const events = [];

  const ctrlCap = createLivePropagationController({
    debounceMs: 100,
    maxAffectedCallers: 3,
    getCallers: () => [0x2000n, 0x2004n, 0x2008n, 0x200cn, 0x2010n],
    invalidateDecompileCache: (va) => invalidated.push(va),
    dispatchEvent: (ev) => events.push(ev),
  });
  ctrlCap.notifySymbolRenamed({ addr: 0x1000n });
  const detail = ctrlCap.flush();
  assert.equal(detail.targetAddr, 0x1000n);
  // target + 3 callers = 4
  assert.deepEqual(invalidated, [0x1000n, 0x2000n, 0x2004n, 0x2008n]);
  ctrlCap.dispose();

  const invalidatedThrow = [];
  const ctrlThrow = createLivePropagationController({
    debounceMs: 100,
    getCallers: () => { throw new Error('callgraph unavailable'); },
    invalidateDecompileCache: (va) => invalidatedThrow.push(va),
    dispatchEvent: () => {},
  });
  ctrlThrow.notifyTypeChanged({ addr: 0x5000n, action: 'commit' });
  const throwDetail = ctrlThrow.flush();
  assert.deepEqual(invalidatedThrow, [0x5000n]);
  assert.equal(throwDetail.kind, 'type');
  assert.equal(throwDetail.targetAddr, 0x5000n);
  ctrlThrow.dispose();
});

test('createLivePropagationController handles bulk, session-restored, no-op invalid addr, and dispose cancellation', async () => {
  let clearAllCalls = 0;
  let scopedCalls = 0;
  const events = [];

  const ctrl = createLivePropagationController({
    debounceMs: 20,
    clearAllCaches: () => { clearAllCalls += 1; },
    invalidateScoped: () => { scopedCalls += 1; },
    dispatchEvent: (ev) => events.push(ev),
  });

  // Invalid addresses are no-op
  ctrl.notifySymbolRenamed({ addr: 'not-a-number' });
  ctrl.notifyTypeChanged({ addr: null });
  assert.equal(ctrl.flush(), null);
  assert.equal(ctrl.getEpoch(), 0);

  // Bulk rename
  ctrl.notifySymbolRenamed({ bulk: true });
  const bulkDetail = ctrl.flush();
  assert.equal(bulkDetail.bulk, true);
  assert.equal(bulkDetail.kind, 'bulk');
  assert.equal(clearAllCalls, 1);
  assert.equal(scopedCalls, 1);

  // Session restored
  ctrl.notifySessionRestored();
  const sessDetail = ctrl.flush();
  assert.equal(sessDetail.bulk, true);
  assert.equal(sessDetail.kind, 'session');
  assert.equal(clearAllCalls, 2);
  assert.equal(scopedCalls, 2);

  // Pending event cancelled by dispose
  ctrl.notifySymbolRenamed({ addr: 0x9000n });
  ctrl.dispose();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(events.length, 2);
  assert.equal(ctrl.flush(), null);
});

// ---------------------------------------------------------------------------
// 2. js/analyze.js partial invalidation & stale write-back prevention
// ---------------------------------------------------------------------------

function makeFakeBackend(chunksByRow, { delayMs = 0, onFetch = null } = {}) {
  return {
    binaryId: 'live-prop-test-bin',
    async fetchChunk(regionId, chunkIdx, _decoded, { signal } = {}) {
      onFetch?.(regionId, chunkIdx);
      if (delayMs > 0) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, delayMs);
          if (signal) {
            if (signal.aborted) {
              clearTimeout(t);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
              return;
            }
            signal.addEventListener('abort', () => {
              clearTimeout(t);
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }
        });
      }
      return chunksByRow(chunkIdx);
    },
  };
}

test('invalidateAnalysisCacheAt evicts only the target function while preserving other cached functions', async () => {
  clearAnalysisCache();
  let fetchCount = 0;
  const backend = makeFakeBackend(() => ({
    mn: ['mov', 'ret', 'mov', 'ret'],
    ops: ['x0, #1', '', 'x0, #2', ''],
    bytes: new Uint8Array(16),
  }), { onFetch: () => { fetchCount += 1; } });

  const region = { id: 'text', vmAddr: 0x1000n, size: 0x100n };
  const symbols = { gen: 1, nameAt: () => null, label: () => null };

  // Function A at 0x1000 (rows 0..1), Function B at 0x1008 (rows 2..3)
  await analyzeFunctionCached(backend, region, 0, 1, symbols, null, { texts: false });
  await analyzeFunctionCached(backend, region, 2, 3, symbols, null, { texts: false });
  assert.equal(fetchCount, 2);

  // Cache hits for both
  await analyzeFunctionCached(backend, region, 0, 1, symbols, null, { texts: false });
  await analyzeFunctionCached(backend, region, 2, 3, symbols, null, { texts: false });
  assert.equal(fetchCount, 2);

  // Invalidate only Function A (0x1000n)
  invalidateAnalysisCacheAt(0x1000n);

  // Function B (0x1008n) still hits cache
  await analyzeFunctionCached(backend, region, 2, 3, symbols, null, { texts: false });
  assert.equal(fetchCount, 2);

  // Function A (0x1000n) re-fetches
  await analyzeFunctionCached(backend, region, 0, 1, symbols, null, { texts: false });
  assert.equal(fetchCount, 3);

  // null clears all
  invalidateAnalysisCacheAt(null);
  await analyzeFunctionCached(backend, region, 2, 3, symbols, null, { texts: false });
  assert.equal(fetchCount, 4);
  clearAnalysisCache();
});

test('invalidateAnalysisCacheAt aborts in-flight analysis for target address without unhandledRejection', async () => {
  clearAnalysisCache();
  let fetchCount = 0;
  const backend = makeFakeBackend(() => ({
    mn: ['mov', 'ret'],
    ops: ['x0, #7', ''],
    bytes: new Uint8Array(8),
  }), { delayMs: 40, onFetch: () => { fetchCount += 1; } });

  const region = { id: 'text', vmAddr: 0x4000n, size: 0x100n };
  const symbols = { gen: 1, nameAt: () => null, label: () => null };

  const inflight = analyzeFunctionCached(backend, region, 0, 1, symbols, null, { texts: false });
  await new Promise((r) => setTimeout(r, 10));
  invalidateAnalysisCacheAt(0x4000n);

  await assert.rejects(inflight, (err) => err?.name === 'AbortError' || /aborted/i.test(String(err)));
  // Subsequent call must re-fetch (stale result was not written to cache)
  const fresh = await analyzeFunctionCached(backend, region, 0, 1, symbols, null, { texts: false });
  assert.equal(fresh.startAddr, 0x4000n);
  assert.equal(fetchCount, 2);
  clearAnalysisCache();
});

// ---------------------------------------------------------------------------
// 3. js/backend.js _semanticFunctionArtifactDescriptor config.name
// ---------------------------------------------------------------------------

test('Backend._semanticFunctionArtifactDescriptor includes options.name in config for cache key separation', () => {
  const backend = Object.create(Backend.prototype);
  const d1 = backend._semanticFunctionArtifactDescriptor({
    binaryId: 'bin_sha256_' + 'a'.repeat(64),
    sliceIndex: 0,
    architecture: 'x86_64',
    abiId: 'sysv-amd64',
    address: 0x1000n,
    length: 32,
    name: 'old_name',
  });
  const d2 = backend._semanticFunctionArtifactDescriptor({
    binaryId: 'bin_sha256_' + 'a'.repeat(64),
    sliceIndex: 0,
    architecture: 'x86_64',
    abiId: 'sysv-amd64',
    address: 0x1000n,
    length: 32,
    name: 'new_name',
  });
  const dNull = backend._semanticFunctionArtifactDescriptor({
    binaryId: 'bin_sha256_' + 'a'.repeat(64),
    sliceIndex: 0,
    architecture: 'x86_64',
    abiId: 'sysv-amd64',
    address: 0x1000n,
    length: 32,
  });
  assert.notEqual(d1.canonicalConfigHash, d2.canonicalConfigHash);
  assert.notEqual(d1.artifactId, d2.artifactId);
  assert.notEqual(d1.artifactId, dNull.artifactId);
});

// ---------------------------------------------------------------------------
// 4. app-adapter.js: user prototype parsing & cachedDecompiler safe bypass
// ---------------------------------------------------------------------------

test('hasUserFunctionPrototype and resolveUserFunctionPrototype handle signatures, single types, function pointers, priority, sparse slots, and fail-closed inputs', () => {
  const addr = 0x1000n;
  const dec = '4096';
  const fallback = { returnType: 'void', params: [{ name: 'x', type: 'int' }] };

  // Empty / invalid -> fail-closed
  assert.equal(hasUserFunctionPrototype(null, addr), false);
  assert.equal(hasUserFunctionPrototype(new Map([['0x1000', '   ']]), addr), false);
  assert.equal(hasUserFunctionPrototype(new Map([['0x1000', null]]), addr), false);
  assert.equal(hasUserFunctionPrototype(new Map([['0x1000', 123]]), addr), false);
  assert.equal(hasUserFunctionPrototype(new Map([['0x1000', 'int foo(int a']]), addr), false);
  assert.equal(resolveUserFunctionPrototype(new Map([['0x1000', '???;;;']]), addr, fallback), fallback);

  // Full C signature
  const sigMap = new Map([['0x1000', 'int compute_score(uint32_t level, const char *tag)']]);
  assert.equal(hasUserFunctionPrototype(sigMap, addr), true);
  const sigProto = resolveUserFunctionPrototype(sigMap, addr, fallback);
  assert.equal(sigProto.returnType, 'int');
  assert.equal(sigProto.signature, 'int compute_score(uint32_t level, const char *tag)');
  assert.deepEqual(sigProto.params, [
    { name: 'level', type: 'uint32_t' },
    { name: 'tag', type: 'const char *' },
  ]);
  assert.deepEqual(sigProto.parameters, sigProto.params);

  // Single C type
  const singleMap = new Map([['0x1000', 'const char *']]);
  assert.equal(hasUserFunctionPrototype(singleMap, addr), true);
  const singleProto = resolveUserFunctionPrototype(singleMap, addr, fallback);
  assert.equal(singleProto.returnType, 'const char *');
  assert.deepEqual(singleProto.params, fallback.params);

  // Function pointer type is treated as single type (NOT full function signature)
  const fnPtrMap = new Map([['0x1000', 'int (*)(int, void *)']]);
  assert.equal(hasUserFunctionPrototype(fnPtrMap, addr), true);
  const fnPtrProto = resolveUserFunctionPrototype(fnPtrMap, addr, fallback);
  assert.equal(fnPtrProto.returnType, 'int (*)(int, void *)');
  assert.equal(fnPtrProto.signature, undefined);

  // Hex key takes priority over decimal key, and slot entries override specific slots
  const priorityMap = new Map([
    [dec, 'uint16_t old_fn(int a)'],
    ['0x1000', 'uint64_t new_fn(int a, int b)'],
    [`${dec}:ret`, 'double'],
    [`${dec}:arg1`, 'const char *'],
  ]);
  const merged = resolveUserFunctionPrototype(priorityMap, addr, fallback);
  assert.equal(merged.returnType, 'double');
  assert.deepEqual(merged.params, [
    { name: 'a', type: 'int' },
    { name: 'b', type: 'const char *' },
  ]);
  assert.equal(merged.signature, undefined, 'slot overrides must clear stale whole-function signature string');

  // Unnamed tagged parameter types (struct/union/enum) must not split tag name into param name
  const taggedMap = new Map([
    ['0x1000', 'int handle_pkt(struct Packet, const union Payload, enum Flags)'],
  ]);
  const taggedProto = resolveUserFunctionPrototype(taggedMap, addr, null);
  assert.equal(taggedProto.returnType, 'int');
  assert.deepEqual(taggedProto.params, [
    { name: 'a1', type: 'struct Packet' },
    { name: 'a2', type: 'const union Payload' },
    { name: 'a3', type: 'enum Flags' },
  ]);

  // Single C type override on fallbackProto with signature must clear stale signature
  const fallbackWithSig = { returnType: 'int', params: [{ name: 'x', type: 'int' }], signature: 'int old_fn(int x)' };
  const singleTypeMap = new Map([['0x1000', 'const char *']]);
  const singleOverrideProto = resolveUserFunctionPrototype(singleTypeMap, addr, fallbackWithSig);
  assert.equal(singleOverrideProto.returnType, 'const char *');
  assert.equal(singleOverrideProto.signature, undefined, 'single C type override must remove stale fallback signature');

  // C++ qualified method signature parses cleanly
  const cxxMap = new Map([['0x1000', 'void Player::addCoins(Player *self, int32_t delta)']]);
  const cxxProto = resolveUserFunctionPrototype(cxxMap, addr, fallback);
  assert.equal(cxxProto.returnType, 'void');
  assert.deepEqual(cxxProto.params, [
    { name: 'self', type: 'Player *' },
    { name: 'delta', type: 'int32_t' },
  ]);

  // Balanced-paren malformed signatures must fail-closed to fallbackProto (never fall through to single C type)
  for (const badSig of ['int foo(int a, )', 'int foo(123)', 'foo(int x)', 'int, char']) {
    const badMap = new Map([['0x1000', badSig]]);
    assert.equal(hasUserFunctionPrototype(badMap, addr), false, `must reject malformed signature: ${badSig}`);
    assert.equal(resolveUserFunctionPrototype(badMap, addr, fallback), fallback, `must return fallback for: ${badSig}`);
  }

  // Sparse argN slot (only arg2 set) fills 0..1 without sparse undefined holes
  const sparseMap = new Map([[`${dec}:arg2`, 'size_t']]);
  assert.equal(hasUserFunctionPrototype(sparseMap, addr), true);
  const sparseProto = resolveUserFunctionPrototype(sparseMap, addr, fallback);
  assert.equal(sparseProto.params.length, 3);
  assert.deepEqual(sparseProto.params[0], { name: 'x', type: 'int' });
  assert.deepEqual(sparseProto.params[1], { name: 'a2', type: 'uint64_t' });
  assert.deepEqual(sparseProto.params[2], { name: 'a3', type: 'size_t' });
  assert.equal(0 in sparseProto.params && 1 in sparseProto.params && 2 in sparseProto.params, true);
});

test('app-adapter cachedDecompiler bypass respects canonical-semantic-function, WeakMap reuse, and rename/type triggers', async () => {
  const addr = 0x1000n;
  let symName = 'sub_1000';
  let symGen = 1;
  const cachedProjection = {
    name: 'sub_1000',
    signature: 'uint64_t sub_1000(void)',
    lines: [{ kind: 'sig', indent: 0, text: 'uint64_t sub_1000(void)' }],
    objcSyntax: 'objc',
  };

  // Real semantic model for decompile()
  const minimalModel = buildSemanticModel([
    { row: 0, address: addr, mn: 'mov', ops: 'x0, #42', word: 0xd2800540 },
    { row: 1, address: addr + 4n, mn: 'ret', ops: '', word: 0xd65f03c0 },
  ], { startRow: 0, endRow: 1, name: 'sub_1000' });

  let producerKind = 'legacy-arm64-compatibility';
  const app = {
    store: { get: (k) => (k === 'fileInfo' ? { arch: 'arm64' } : null) },
    symbols: {
      get gen() { return symGen; },
      renames: new Map(),
      nameAt: (a) => (BigInt(a) === addr ? symName : null),
      functionPrototypeAt: () => null,
    },
    notes: { types: new Map() },
    _livePropagationEpoch: 0,
    analyzeFunction: async () => ({
      startAddr: addr,
      name: 'sub_1000',
      model: minimalModel,
      decompiler: cachedProjection,
    }),
  };

  const queries = createAppAnalysisQueryAdapter(app);
  const snap = { id: 'snap-1' };

  // 1. Baseline: no user proto, matching name, epoch 0 -> reuses cachedDecompiler
  const res1 = await queries.decompile(snap, addr);
  assert.match(decompiledText(res1.value), /sub_1000/);

  // 2. Rename symbol (name mismatch) -> bypasses cachedDecompiler and rebuilds
  symName = 'player_tick';
  symGen = 2;
  app._livePropagationEpoch = 1;
  const res2 = await queries.decompile(snap, addr);
  assert.match(decompiledText(res2.value), /player_tick/);

  // 3. Repeated call at same (epoch, symGen, protoSig) reuses WeakMap-cached rebuild (shared lines reference)
  const res3 = await queries.decompile(snap, addr);
  assert.equal(res3.value.lines, res2.value.lines, 'WeakMap cache must reuse the exact same rebuilt projection lines array');

  // 4. User type edit -> rebuilds with updated returnType
  app.notes.types.set('0x1000', 'const char *');
  app._livePropagationEpoch = 2;
  const res4 = await queries.decompile(snap, addr);
  assert.match(decompiledText(res4.value), /const char \*/);

  // 5. canonical-semantic-function producer is NEVER bypassed (both decompile() and translationUnit())
  const canonicalCached = {
    name: 'stale_x86_name',
    signature: 'int stale_x86_name(void)',
    pseudocode: 'int stale_x86_name(void) {\n  /* canonical-x86-preserved */\n  return 0;\n}',
    lines: [
      { kind: 'sig', indent: 0, text: 'int stale_x86_name(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: '/* canonical-x86-preserved */' },
      { kind: 'stmt', indent: 1, text: 'return 0;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
    objcSyntax: 'objc',
  };
  let canonicalCalls = 0;
  const textRegion = { id: 'text', name: '__text', vaddr: addr, vmAddr: addr, start: addr, end: addr + 64n, size: 64n, exec: true, executable: true, flags: 'r-x', perm: 'r-x', readable: true };
  const canonicalApp = {
    info: { arch: 'x86_64', architecture: 'x86_64', format: 'elf', platform: 'unix', os: 'linux', regions: [textRegion] },
    store: {
      get: (k) => {
        if (k === 'fileInfo' || k === 'info') return { arch: 'x86_64', architecture: 'x86_64', format: 'elf', platform: 'unix', os: 'linux', regions: [textRegion] };
        if (k === 'regions') return [textRegion];
        if (k === 'format') return 'elf';
        if (k === 'platform') return 'unix';
        if (k === 'architecture') return 'x86_64';
        if (k === 'sliceIndex') return 0;
        return null;
      },
    },
    symbols: {
      gen: 5,
      renames: new Map([[addr, 'renamed_x86']]),
      nameAt: () => 'renamed_x86',
      functionPrototypeAt: () => null,
      functionAt: (a) => (BigInt(a) === addr ? { address: addr, start: addr, end: addr + 16n, size: 16, name: 'renamed_x86' } : null),
      funcs: [{ addr, size: 16, name: 'renamed_x86' }],
    },
    notes: { types: new Map([['0x1000', 'int']]) },
    _livePropagationEpoch: 3,
    backend: {
      binaryMetadata: async () => ({ summary: { platform: 'unix', bits: 64, format: 'elf' } }),
      analyzeSemanticFunction: async () => {
        canonicalCalls++;
        return {
          startAddr: addr,
          name: 'renamed_x86',
          model: minimalModel,
          decompiler: canonicalCached,
        };
      },
    },
    program: {
      regions: [textRegion],
      funcs: [{ addr, start: addr, end: addr + 16n, size: 16, name: 'renamed_x86' }],
      functionContaining: () => ({ start: addr, end: addr + 16n, region: textRegion }),
    },
  };
  const canonicalQueries = createAppAnalysisQueryAdapter(canonicalApp);
  const canonDec = await canonicalQueries.decompile({ id: 'snap-canon' }, addr);
  assert.equal(canonicalCalls > 0, true, 'canonical analyzeSemanticFunction must be invoked');
  assert.equal(canonDec.value.lines, canonicalCached.lines, 'canonical-semantic-function cached decompiler must NEVER be bypassed in decompile()');
  assert.equal(canonDec.value.signature, 'int stale_x86_name(void)');
  const canonTu = await canonicalQueries.translationUnit({ id: 'snap-canon' }, [addr], { objcSyntax: 'objc' });
  assert.ok(canonTu.value, 'translationUnit() on canonical-semantic-function must succeed');
  const tuText = Array.isArray(canonTu.value?.lines)
    ? canonTu.value.lines.map((l) => (typeof l === 'string' ? l : (l?.text || ''))).join('\n')
    : JSON.stringify(canonTu.value);
  assert.match(tuText, /canonical-x86-preserved/, 'canonical-semantic-function cached decompiler must NEVER be bypassed in translationUnit()');
});

test('product-base.js runtime helpers: real NoteStore detail events & WASM edgeSrc/edgeDst callgraph', async () => {
  // 1. Real NoteStore emits { kind, detail: { key, value }, count, remote }
  const notes = new NoteStore('rt-test', [], { storage: null, enableSync: false });
  const seen = [];
  notes.subscribe((ev) => {
    const va = parseNoteEventAddr(ev);
    const val = ev.value !== undefined ? ev.value : ev.detail?.value;
    seen.push({ kind: ev.kind, va, val });
  });
  notes.setName(0x4000n, 'Boss::Enrage');
  notes.setType(0x4000n, 'ret', 'int');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], { kind: 'name', va: 0x4000n, val: 'Boss::Enrage' });
  assert.deepEqual(seen[1], { kind: 'type', va: 0x4000n, val: 'int' });

  // 2. Real WASM callgraph { nodes, edgeSrc, edgeDst } TypedArrays
  const wasmApp = {
    v6Workbench: {
      getWasmAnalysis: () => ({
        callgraph: {
          nodes: new BigUint64Array([0x1000n, 0x2000n, 0x3000n]),
          edgeSrc: new Uint32Array([0, 2, 99]), // 99 is out-of-bounds and must be safely ignored
          edgeDst: new Uint32Array([1, 1, 1]),
        },
      }),
    },
  };
  const callers = getCallersForApp(wasmApp, 0x2000n);
  assert.deepEqual(callers, [0x1000n, 0x3000n]);
});

// ---------------------------------------------------------------------------
// 5. product-base.js & product-hardened.js wiring contracts
// ---------------------------------------------------------------------------

function hasStaticPrototypeResolverImport(source) {
  // Let the existing JS parser erase comments and quote multi-line template
  // contents before inspecting the normalized static import declarations.
  const { code } = transformSync(source, {
    loader: 'js',
    format: 'esm',
    legalComments: 'none',
    supported: { 'template-literal': false },
  });
  const imports = code.matchAll(/^import\s+\{([^}]+)\} from "\.\.\/analysis\/query\/app-adapter\.js";$/gm);
  return Array.from(imports).some(([, bindings]) =>
    bindings.split(',').some((binding) => binding.trim() === 'resolveUserFunctionPrototype'));
}

test('static prototype resolver import is not satisfied by comments, strings, aliases or dynamic imports', () => {
  const path = '../analysis/query/app-adapter.js';
  const fakeLine = `import { resolveUserFunctionPrototype } from '${path}';`;
  for (const fake of [
    `/*\n${fakeLine}\n*/`,
    `const note = \`\n${fakeLine}\n\`;`,
    `await import('${path}');`,
    `import { another as resolveUserFunctionPrototype } from '${path}';`,
    `import { resolveUserFunctionPrototype } from './other.js';`,
  ]) {
    assert.equal(hasStaticPrototypeResolverImport(fake), false, fake);
  }
  assert.equal(hasStaticPrototypeResolverImport(fakeLine), true);
  assert.equal(hasStaticPrototypeResolverImport(
    `import { helper,\n resolveUserFunctionPrototype } from '${path}';`), true);
});

test('product-base.js and product-hardened.js wire live propagation, pseudocode LRU cache, and disposal cleanly', () => {
  const pbSrc = fs.readFileSync('js/ui/product-base.js', 'utf8');
  const phSrc = fs.readFileSync('js/ui/product-hardened.js', 'utf8');

  // product-base.js contracts
  assert.match(pbSrc, /import \{ LRU \} from '\.\.\/lru\.js';/);
  assert.match(pbSrc, /import \{ invalidateAnalysisCacheAt, clearAnalysisCache \} from '\.\.\/analyze\.js';/);
  assert.match(pbSrc, /import \{ createLivePropagationController \} from '\.\.\/analysis\/live-propagation\.js';/);
  assert.ok(hasStaticPrototypeResolverImport(pbSrc),
    'must import the named prototype resolver from app-adapter.js, including when grouped with other named bindings');
  assert.match(pbSrc, /app\._pseudocodeCache = new LRU\(200\);/);
  assert.match(pbSrc, /document\.addEventListener\('hex:analysis-propagated', onAnalysisPropagated\);/);
  assert.match(pbSrc, /document\.removeEventListener\('hex:analysis-propagated', onAnalysisPropagated\);/);
  assert.match(pbSrc, /livePropagation\.dispose\(\);/);
  assert.match(pbSrc, /app\._pseudocodeCache\?\.clear\?\.\(\);/);
  assert.match(pbSrc, /resolveUserFunctionPrototype\(app\.notes\?\.types, addr, fallbackProto\)/);

  // product-hardened.js contracts
  assert.match(phSrc, /document\.addEventListener\('hex:analysis-propagated', onAnalysisPropagated\);/);
  assert.match(phSrc, /document\.removeEventListener\('hex:analysis-propagated', onAnalysisPropagated\);/);
  assert.match(phSrc, /overviewController\?\.abort\('overview-refreshed'\);/);
  assert.match(phSrc, /overviewController\?\.abort\('overview-disposed'\);/);
});
