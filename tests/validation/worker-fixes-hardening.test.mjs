import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function loadWorkerContext({ withScanLayers = false, withProvenanceFix = false } = {}) {
  const context = vm.createContext({
    console, TextDecoder, TextEncoder, Uint8Array, Uint8ClampedArray, Uint16Array,
    Uint32Array, Int32Array, BigUint64Array, BigInt64Array, DataView, ArrayBuffer,
    BigInt, Map, Set, WeakMap, WeakSet, Promise, Object, Array, Math, Number,
    String, Boolean, RegExp, Error, TypeError, RangeError, JSON, Date,
    setTimeout, clearTimeout,
  });
  context.self = context;
  context.globalThis = context;
  context.self.postMessage = () => {};
  context.importScripts = () => {};
  const files = [
    'js/macho.js',
    'js/words.js',
    'js/worker-budget.js',
    'js/address-provenance.js',
    'js/worker-legacy.js',
    'js/worker-fixes.js',
  ];
  if (withScanLayers) files.push('js/worker-xref-memory-fix.js', 'js/worker-loop-provenance-fix.js',
    'js/worker-loop-unconditional-fix.js', 'js/worker-data-in-code-fix.js');
  if (withProvenanceFix) files.push('js/worker-function-provenance-fix.js');
  for (const rel of files) {
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'), context, { filename: rel });
  }
  return context;
}

function installSyntheticBinary(context) {
  const bytes = new Uint8Array(16);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0xd65f03c0, true); // ret
  context.__bytes = bytes;
  vm.runInContext(`
    blocks.clear();
    fileSize = BigInt(__bytes.length);
    file = {
      size: __bytes.length,
      slice(start, end) {
        const copy = __bytes.slice(Number(start), Number(end));
        return { arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) };
      },
    };
    const region = {
      id: 'code', kind: 'section', name: '__text', section: '__text',
      fileOffset: 0n, vmAddr: 0x1000n, size: BigInt(__bytes.length),
      exec: true, zerofill: false,
    };
    regions = new Map([['code', region]]);
    slices = [{ regions: [region], info: { architecture: 'arm64' }, functionStarts: [] }];
    currentEpoch = 1;
  `, context);
}

test('#10085 lane2-worker-fixes-000: dead js/worker-fixes-base.js is removed', () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'js/worker-fixes-base.js')), false);
});

test('#10085 lane2-worker-fixes-001: canonicalAddress rejects -0 and "-0" directly in worker-fixes.js', () => {
  const ctx = loadWorkerContext({ withScanLayers: false });
  assert.equal(vm.runInContext('canonicalAddress(0)', ctx), 0n);
  assert.equal(vm.runInContext('canonicalAddress("0")', ctx), 0n);
  assert.equal(vm.runInContext('canonicalAddress(4096)', ctx), 4096n);
  assert.equal(vm.runInContext('canonicalAddress("4096")', ctx), 4096n);
  assert.throws(() => vm.runInContext('canonicalAddress(-0)', ctx), /Invalid xref target/);
  assert.throws(() => vm.runInContext('canonicalAddress("-0")', ctx), /Invalid xref target/);
  assert.throws(() => vm.runInContext('canonicalAddress("-1")', ctx), /Invalid xref target/);

  const ctxWithFix = loadWorkerContext({ withScanLayers: true });
  assert.throws(() => vm.runInContext('canonicalAddress(-0)', ctxWithFix), /Invalid xref target/);
  assert.throws(() => vm.runInContext('canonicalAddress("-0")', ctxWithFix), /Invalid xref target/);
  assert.equal(vm.runInContext('canonicalAddress(0x1000n)', ctxWithFix), 0x1000n);
});

test('#10085 lane2-worker-fixes-002: __activeGuessEpochByReq isolates bare requestId namespace and concurrent epochs', async () => {
  const ctx = loadWorkerContext({ withProvenanceFix: true });
  installSyntheticBinary(ctx);
  const result = await vm.runInContext(`(async () => {
    let releaseFirst, releaseSameA, releaseSameB;
    let firstEntered, sameAEntered, sameBEntered;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const enteredPromise = new Promise((r) => { firstEntered = r; });
    const sameAGate = new Promise((r) => { releaseSameA = r; });
    const sameBGate = new Promise((r) => { releaseSameB = r; });
    const sameAEnteredPromise = new Promise((r) => { sameAEntered = r; });
    const sameBEnteredPromise = new Promise((r) => { sameBEntered = r; });
    const origLegacy = __budgetedLegacyGuessFunctions;
    let calls = 0;
    __budgetedLegacyGuessFunctions = async () => {
      calls++;
      if (calls === 1) { firstEntered(); await firstGate; }
      else if (calls === 3) { sameAEntered(); await sameAGate; }
      else if (calls === 4) { sameBEntered(); await sameBGate; }
      return { starts: new BigUint64Array(0), cancelled: false };
    };
    const p1 = guessFunctions({ regionId: 'code', requestId: '0:req', epoch: 1 });
    await enteredPromise;
    const hasBareKey = __activeGuessEpochByReq.has('0:req');
    const hasCompositeKey = __activeGuessEpochByReq.has('1:0:req');
    const resolvedSingle = __resolveActiveGuessEpoch('0:req');

    const p2 = guessFunctions({ regionId: 'code', requestId: '0:req', epoch: 2 });
    const resolvedAmbiguous = __resolveActiveGuessEpoch('0:req');
    const ambiguousEv = await __functionEvidence(regions.get('code'), slices[0], '0:req');
    releaseFirst();
    await Promise.all([p1, p2]);

    // Overlapping same-(epoch, requestId) calls with 1 vs '1' normalize together
    // and keep __metaReadCacheByReq + __activeGuessEpochByReq alive until BOTH finish.
    const sameA = guessFunctions({ regionId: 'code', requestId: 'same', epoch: 1 });
    await sameAEnteredPromise;
    const sameB = guessFunctions({ regionId: 'code', requestId: 'same', epoch: '1' });
    await sameBEnteredPromise;
    const resolvedNormalized = __resolveActiveGuessEpoch('same');
    releaseSameA();
    await sameA;
    const cacheAliveAfterFirst = __metaReadCacheByReq.has('1:same');
    const epochAliveAfterFirst = __activeGuessEpochByReq.has('1:same');
    releaseSameB();
    await sameB;
    __budgetedLegacyGuessFunctions = origLegacy;
    return {
      hasBareKey,
      hasCompositeKey,
      resolvedSingle,
      resolvedAmbiguous,
      ambiguousEv,
      resolvedNormalized,
      cacheAliveAfterFirst,
      epochAliveAfterFirst,
      remainingEpochMapSize: __activeGuessEpochByReq.size,
      remainingReqIdMapSize: __activeGuessEpochsByReqId.size,
      remainingCacheSize: __metaReadCacheByReq.size,
    };
  })()`, ctx);

  assert.equal(result.hasBareKey, false, 'bare requestId must never be stored in __activeGuessEpochByReq');
  assert.equal(result.hasCompositeKey, true, 'requestKey(epoch, requestId) must be stored while active');
  assert.equal(result.resolvedSingle, 1);
  assert.equal(result.resolvedAmbiguous, null, 'concurrent epochs sharing requestId must fail closed to null');
  assert.equal(result.ambiguousEv.cancelled, true);
  assert.equal(result.ambiguousEv.truncationReason, 'ambiguous-request-epoch');
  assert.equal(result.resolvedNormalized, 1, 'epoch 1 and "1" normalize identically to requestKey');
  assert.equal(result.cacheAliveAfterFirst, true, 'first overlapping sibling must not evict shared cache entry');
  assert.equal(result.epochAliveAfterFirst, true, 'first overlapping sibling must not evict active epoch key');
  assert.equal(result.remainingEpochMapSize, 0);
  assert.equal(result.remainingReqIdMapSize, 0);
  assert.equal(result.remainingCacheSize, 0);
});

test('#10085 lane2-worker-fixes-003: __functionEvidence does not borrow currentEpoch cache when epoch is null', async () => {
  const ctx = loadWorkerContext({ withProvenanceFix: false });
  installSyntheticBinary(ctx);
  const result = await vm.runInContext(`(async () => {
    currentEpoch = 2;
    let cacheReadCount = 0;
    const origReadMeta = readMetadataRange;
    readMetadataRange = async (...args) => { cacheReadCount++; return origReadMeta(...args); };
    // Put a synthetic cache entry under currentEpoch=2 with an unwind section present
    // so __functionEvidence hits readMetadataRange / __metaReadCacheByReq if it falls back.
    const cacheEntry = {
      file,
      epoch: 2,
      buffers: new Map(),
      bytes: 0,
      unwind: new Map([['u1', []]]),
      dataPointers: null,
    };
    __metaReadCacheByReq.set(requestKey(2, 'shared'), cacheEntry);
    const unwindRegion = {
      id: 'uw', kind: 'section', name: '__unwind_info', section: '__unwind_info',
      fileOffset: 0n, vmAddr: 0x2000n, size: 16n, exec: false, zerofill: false,
    };
    const sliceWithUnwind = { regions: [regions.get('code'), unwindRegion], info: { architecture: 'arm64', textVM: 0x1000n }, functionStarts: [] };
    // Call with explicit epoch=null: unmodified code computes requestKey(null ?? 2, 'shared')
    // and borrows epoch 2's cache; fixed code fails closed (returns cancelled:true).
    const ev = await __functionEvidence(regions.get('code'), sliceWithUnwind, 'shared', 100, null);
    readMetadataRange = origReadMeta;
    __metaReadCacheByReq.clear();
    return { cacheReadCount, cancelled: ev?.cancelled === true, reason: ev?.truncationReason ?? null };
  })()`, ctx);

  assert.equal(result.cacheReadCount, 0, 'null epoch must not borrow currentEpoch cache via readMetadataRange');
  assert.equal(result.cancelled, true, 'null epoch must fail closed');
  assert.equal(result.reason, 'missing-request-epoch');
});

test('REG-WORKER-SCOPE: loop scans work with read-only provenance and do not publish private code spans', async () => {
  const ctx = loadWorkerContext({ withScanLayers:true });
  installSyntheticBinary(ctx);
  const result = await vm.runInContext(`(async () => {
    const dv = new DataView(__bytes.buffer);
    dv.setUint32(0, 0x90000008, true); // ADRP x8
    dv.setUint32(4, 0x58000001, true); // LDR x1, literal
    dv.setUint32(8, 0x54ffffc0, true); // B.EQ -> first word
    dv.setUint32(12, 0x94000000, true); // BL-shaped data
    Object.defineProperty(globalThis, 'AddressProvenance', {value:AddressProvenance, writable:false});
    const args = { regionId:'code', epoch:1, requestId:'scope' };
    const plain = await scanProgram(args);
    regions.get('code').dataInCode = [{address:0x100cn, length:4}];
    const put = regions.set;
    let writes = 0;
    regions.set = function(...values) { writes++; return put.apply(this,values); };
    const [mapped, xrefs] = await Promise.all([
      scanProgram(args), findXrefs({...args, target:0x100cn, requestId:'xref'})
    ]);
    return {writes, plain:plain.callCount, mapped:mapped.callCount, hits:xrefs.results.length};
  })()`, ctx);
  assert.equal(result.plain, 1);
  assert.equal(result.mapped, 0);
  assert.equal(result.hits, 0);
  assert.equal(result.writes, 0, 'no transient region may leak across a yield');
});

test('REG-WORKER-SCOPE: overlapping discovery windows cannot remove a real region with a colliding id', async () => {
  const ctx = loadWorkerContext();
  installSyntheticBinary(ctx);
  const result = await vm.runInContext(`(async () => {
    const original = regions.get('code');
    original.size = 25n * 1024n * 1024n;
    const existing = {id:'code:fn:0'};
    regions.set(existing.id, existing);
    const before = slices.length;
    const part = await __budgetedLegacyGuessFunctions({regionId:'code', requestId:1, epoch:1});
    return {kept:regions.get(existing.id) === existing, clean:slices.length === before, cancelled:part.cancelled};
  })()`, ctx);
  assert.equal(result.cancelled, false);
  assert.equal(result.kept, true);
  assert.equal(result.clean, true);
});

test('REG-WORKER-SCOPE: an incomplete code span cannot silently erase edges', async () => {
  const ctx = loadWorkerContext();
  installSyntheticBinary(ctx);
  vm.runInContext(`
    regions.get('code').dataInCode = [{address:0x1004n, length:4}];
    scanProgram = async () => ({cancelled:false});
  `, ctx);
  const rel = 'js/worker-data-in-code-fix.js';
  vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'), ctx, { filename:rel });
  await assert.rejects(vm.runInContext("scanProgram({regionId:'code'})", ctx), /Invalid program scan result/);
});
