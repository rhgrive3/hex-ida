import test from 'node:test';
import assert from 'node:assert/strict';

import { createNativeAppleDispatchResolver } from '../js/analysis/apple/native-metadata.js';
import { buildCanonicalQueryProjection } from '../js/analysis/query/semantic/projection.js';
import { captured } from './scpa/native-owner-fixture.mjs';
import { resolveStrippedObjcMethods } from '../js/analysis/apple/objc-method-resolver.js';
import { createSessionClient } from '../js/auth/client.js';
import { stackPointerProvenanceOf } from '../js/architecture/compat/ir-core-arm64-aapcs64-v1.js';
import { App } from '../js/app.js';

import { scope } from './scpa/native-owner-fixture.mjs';
import { workFor } from './scpa/helpers.mjs';
import { appleFixture, contextFor, appleProjection } from './scpa/native-apple-fixture.mjs';

// ---------------------------------------------------------------------------
// R4-T03-1: createNativeAppleDispatchResolver — out-of-order & duplicate
// ObjC selector symbols must not trigger false native-apple-owner-changed.
// ---------------------------------------------------------------------------
test('R4-T03-1: native-metadata dispatch resolver handles out-of-order and duplicate ObjC selectors without false owner-changed', async (t) => {
  const f = scope();
  const fixture = await appleFixture();
  const context = contextFor(fixture, f);

  // Build an immutable-compatible objcIndex copy with two extra selectors
  // ('zLast:' and 'aFirst:') so encounter order disagrees with sorted order.
  const zMethod = { selector: 'zLast:', className: 'Widget', classMethod: false, source: 'class', types: 'v16@0:8', imp: 0x6000n };
  const aMethod = { selector: 'aFirst:', className: 'Widget', classMethod: false, source: 'class', types: 'v16@0:8', imp: 0x6000n };
  const methodsBySelector = new Map(fixture.objcIndex.methodsBySelector);
  methodsBySelector.set('zLast:', [zMethod]);
  methodsBySelector.set('aFirst:', [aMethod]);
  context.objcIndex = { ...fixture.objcIndex, methodsBySelector };

  // Create two callee projections at 0x6200n and 0x6204n and a caller whose
  // canonical call node declares both targetEntityIds in order [0x6200n, 0x6204n].
  const callee1 = await buildCanonicalQueryProjection(
    captured(0x6200n, [['ret', '', 0xd65f03c0]]).result.pipeline,
    { ...f, snapshotId: 'snap', work: workFor(t), producerArtifactId: 'owned-apple-stub-1', sourceLocation: { start: 0x6200n, end: 0x6204n, snapshotId: 'snap' } },
  );
  t.after(() => callee1.release());
  const callee2 = await buildCanonicalQueryProjection(
    captured(0x6204n, [['ret', '', 0xd65f03c0]]).result.pipeline,
    { ...f, snapshotId: 'snap', work: workFor(t), producerArtifactId: 'owned-apple-stub-2', sourceLocation: { start: 0x6204n, end: 0x6208n, snapshotId: 'snap' } },
  );
  t.after(() => callee2.release());

  const callerCap = captured(0x9000n, [['blr', 'x8', 0xd63f0100], ['ret', '', 0xd65f03c0]]);
  const mutablePipeline = structuredClone(callerCap.result.pipeline);
  const callNode = mutablePipeline.semanticIr.nodes.find((n) => n.call);
  assert.ok(callNode, 'caller must have a semantic call node');
  callNode.call = { ...callNode.call, targetEntityIds: [callee1.functionId, callee2.functionId] };
  const callerProjection = await buildCanonicalQueryProjection(
    mutablePipeline,
    { ...f, snapshotId: 'snap', work: workFor(t), producerArtifactId: 'owned-apple-multi-call', sourceLocation: { start: 0x9000n, end: 0x9008n, snapshotId: 'snap' } },
  );
  t.after(() => callerProjection.release());

  const native = await appleProjection(t, f, 0x6000n);
  native.projection = callerProjection;
  native.callSiteId = callNode.id;
  const nativeContext = { members: [{ projection: callee1 }, { projection: callee2 }] };

  // Case 1: Out-of-order selectors ('zLast:' encountered before 'aFirst:')
  context.symbolFor = (at) => {
    if (at === 0x6200n) return '_objc_msgSend$zLast:';
    if (at === 0x6204n) return '_objc_msgSend$aFirst:';
    return null;
  };
  const resolver = createNativeAppleDispatchResolver({
    snapshotId: 'snap',
    getContext: async () => context,
    resolveFunctionIdentity: native.resolveFunctionIdentity,
  });
  const resOutOfOrder = await resolver.resolve(
    { callSiteId: native.callSiteId, maxTargets: 16, maxHops: 4 },
    { ...f, projection: native.projection, nativeContext, work: workFor(t) },
  );
  const resolvedSelectors = resOutOfOrder.candidates
    .map((c) => c.provenance?.declaration?.selectorFromOwnerSymbol)
    .filter(Boolean)
    .sort();
  assert.deepEqual(resolvedSelectors, ['aFirst:', 'zLast:']);

  // Case 2: Duplicate selectors (both targets resolve to 'save:')
  context.symbolFor = (at) => (at === 0x6200n || at === 0x6204n ? '_objc_msgSend$save:' : null);
  const resDuplicate = await resolver.resolve(
    { callSiteId: native.callSiteId, maxTargets: 16, maxHops: 4 },
    { ...f, projection: native.projection, nativeContext, work: workFor(t) },
  );
  const dupSelectors = resDuplicate.candidates
    .map((c) => c.provenance?.declaration?.selectorFromOwnerSymbol)
    .filter(Boolean);
  assert.equal(dupSelectors.length, 2);
  assert.ok(dupSelectors.every((s) => s === 'save:'));
});

// ---------------------------------------------------------------------------
// R4-T03-2: objc-method-resolver — ARM64E auth rebase with offset === 0n or
// 64-bit overflow must return null, while valid non-zero auth rebases work.
// ---------------------------------------------------------------------------
test('R4-T03-2: objc-method-resolver rejects ARM64E auth rebase with zero offset or 64-bit overflow', () => {
  const buf = new Uint8Array(0x300);
  const dv = new DataView(buf.buffer);
  const imageBase = 0x100000000n;

  // Trap class_t at offset 0 (VA === imageBase) that would be falsely parsed
  // if 0x8000000000000000n resolved to imageBase.
  dv.setBigUint64(0x00 + 32, 0x40n, true);
  dv.setBigUint64(0x40 + 24, 0x80n, true);
  dv.setBigUint64(0x40 + 32, 0xa0n, true);
  buf.set(Buffer.from('TrapHeaderClass\0'), 0x80);
  dv.setUint32(0xa0, 24, true);
  dv.setUint32(0xa4, 1, true);
  dv.setBigUint64(0xa8, 0x90n, true);
  dv.setBigUint64(0xa8 + 16, 0x8000000000000000n, true);
  buf.set(Buffer.from('trapSel\0'), 0x90);

  // Legitimate class at offset 0x100 with two methods:
  //   method 0: auth=1, bind=0, offset=0 (0x8000000000000000n) -> MUST be rejected
  //   method 1: auth=1, bind=0, offset=0xc0 (0x80000000000000c0n) -> MUST resolve to imageBase + 0xc0
  dv.setBigUint64(0x100 + 32, 0x140n, true); // roVa = imageBase + 0x140
  dv.setBigUint64(0x140 + 24, 0x180n, true); // name = "RealClass"
  dv.setBigUint64(0x140 + 32, 0x1a0n, true); // mlist at 0x1a0
  buf.set(Buffer.from('RealClass\0'), 0x180);
  buf.set(Buffer.from('nullImp\0'), 0x18c);
  buf.set(Buffer.from('realImp\0'), 0x195);
  dv.setUint32(0x1a0, 24, true);
  dv.setUint32(0x1a4, 2, true);
  dv.setBigUint64(0x1a8, 0x18cn, true);
  dv.setBigUint64(0x1a8 + 16, 0x8000000000000000n, true); // auth zero-offset
  dv.setBigUint64(0x1a8 + 24, 0x195n, true);
  dv.setBigUint64(0x1a8 + 24 + 16, 0x80000000000000c0n, true); // valid auth rebase

  // __objc_classlist at 0x240: entry 0 = auth zero-offset, entry 1 = valid RealClass (0x100)
  dv.setBigUint64(0x240, 0x8000000000000000n, true);
  dv.setBigUint64(0x248, 0x100n, true);

  const res = resolveStrippedObjcMethods({
    bytes: buf,
    imageBase,
    pointerFormat: 7, // DYLD_CHAINED_PTR_ARM64E_USERLAND
    sections: [
      { segment: '__TEXT', name: '__text', va: imageBase, fileOffset: 0, size: 0x240 },
      { segment: '__DATA_CONST', name: '__objc_classlist', va: imageBase + 0x240n, fileOffset: 0x240, size: 16 },
    ],
  });

  assert.equal(res.classes.length, 1);
  assert.equal(res.classes[0].className, 'RealClass');
  assert.equal(res.classes[0].methods.length, 1);
  assert.equal(res.classes[0].methods[0].selector, 'realImp');
  assert.equal(res.classes[0].methods[0].imp, imageBase + 0xc0n);
  assert.equal(res.methodsByIMP.has(imageBase), false);
});

// ---------------------------------------------------------------------------
// R4-T04-1: js/auth/client.js — privateStorage() must not emit an
// UnhandledPromiseRejection when the underlying storage op rejects after timeout.
// ---------------------------------------------------------------------------
test('R4-T04-1: privateStorage timeout does not trigger unhandledRejection when storage later rejects', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let rejectStorage;
  try {
    // Accelerate the 5000ms PRIVATE_STORAGE_TIMEOUT_MS timer to 10ms for the test.
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 5000 ? 10 : ms, ...args);
    globalThis.clearTimeout = (id) => realClearTimeout(id);

    const manager = {
      getValue: () => new Promise((_, reject) => { rejectStorage = reject; }),
      setValue: async () => {},
      deleteValue: async () => {},
      xmlHttpRequest: () => {},
    };
    const client = createSessionClient({
      apiOrigin: 'https://api.example.invalid',
      manager,
      web: false,
    });

    const identity = await client.initialize();
    assert.equal(identity.authenticated, false);

    // Reject the losing storage promise AFTER privateStorage has timed out.
    rejectStorage(new Error('late storage failure'));
    await new Promise((resolve) => realSetTimeout(resolve, 30));
    assert.equal(unhandled.length, 0, `Unexpected unhandled rejections: ${unhandled.map(String).join(', ')}`);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---------------------------------------------------------------------------
// R4-T04-2: stackPointerProvenanceOf() must reject 32-bit narrowing ops and
// shifted/extended pointer operands while preserving valid 64-bit ops.
// ---------------------------------------------------------------------------
test('R4-T04-2: stackPointerProvenanceOf rejects 32-bit narrowed and shifted/extended pointer operands', () => {
  const spArg = { id: 'v_sp', kind: 'arg', reg: 'sp', bits: 64, def: null };
  const fpArg = { id: 'v_fp', kind: 'arg', reg: 'x29', bits: 64, def: null };
  const k = (n) => ({ value: { const: BigInt(n) } });

  // Valid 64-bit MOV and ADD/SUB
  const mov64 = { id: 'v_mov64', kind: 'val', bits: 64, def: { op: 'mov', dstBits: 64, args: [{ value: spArg }] } };
  assert.deepEqual(stackPointerProvenanceOf(mov64), { root: 'sp', offset: 0n, must: true, via: 'mov' });

  const add64 = { id: 'v_add64', kind: 'val', bits: 64, def: { op: 'bin', sub: 'add', dstBits: 64, args: [{ value: spArg }, k(16)] } };
  assert.deepEqual(stackPointerProvenanceOf(add64), { root: 'sp', offset: 16n, must: true, via: 'add' });

  const addComm64 = { id: 'v_addc64', kind: 'val', bits: 64, def: { op: 'bin', sub: 'add', dstBits: 64, args: [k(32), { value: fpArg }] } };
  assert.deepEqual(stackPointerProvenanceOf(addComm64), { root: 'x29', offset: 32n, must: false, via: 'add' });

  // 32-bit narrowed MOV (both via value.bits and def.dstBits)
  const mov32Val = { id: 'v_mov32a', kind: 'val', bits: 32, def: { op: 'mov', dstBits: 64, args: [{ value: fpArg }] } };
  assert.equal(stackPointerProvenanceOf(mov32Val), null);

  const mov32Def = { id: 'v_mov32b', kind: 'val', def: { op: 'mov', dstBits: 32, args: [{ value: spArg }] } };
  assert.equal(stackPointerProvenanceOf(mov32Def), null);

  // Shifted / extended MOV operand
  const movShift = { id: 'v_movsh', kind: 'val', bits: 64, def: { op: 'mov', dstBits: 64, args: [{ value: spArg, shift: { op: 'lsl', amount: 1 } }] } };
  assert.equal(stackPointerProvenanceOf(movShift), null);

  const movExt = { id: 'v_movex', kind: 'val', bits: 64, def: { op: 'mov', dstBits: 64, args: [{ value: spArg, extend: 'uxtw' }] } };
  assert.equal(stackPointerProvenanceOf(movExt), null);

  // 32-bit narrowed ADD/SUB
  const add32 = { id: 'v_add32', kind: 'val', bits: 32, def: { op: 'bin', sub: 'add', dstBits: 32, args: [{ value: fpArg }, k(16)] } };
  assert.equal(stackPointerProvenanceOf(add32), null);

  const sub32 = { id: 'v_sub32', kind: 'val', def: { op: 'bin', sub: 'sub', dstBits: 32, args: [{ value: spArg }, k(16)] } };
  assert.equal(stackPointerProvenanceOf(sub32), null);

  // Shifted / extended pointer operand in BIN (left and commutative right)
  const addLeftShift = { id: 'v_addls', kind: 'val', bits: 64, def: { op: 'bin', sub: 'add', dstBits: 64, args: [{ value: spArg, shift: { op: 'lsl', amount: 2 } }, k(8)] } };
  assert.equal(stackPointerProvenanceOf(addLeftShift), null);

  const addLeftExt = { id: 'v_addle', kind: 'val', bits: 64, def: { op: 'bin', sub: 'add', dstBits: 64, args: [{ value: spArg, extend: 'sxtw' }, k(8)] } };
  assert.equal(stackPointerProvenanceOf(addLeftExt), null);

  const addRightShift = { id: 'v_addrs', kind: 'val', bits: 64, def: { op: 'bin', sub: 'add', dstBits: 64, args: [k(8), { value: fpArg, shift: { op: 'lsr', amount: 1 } }] } };
  assert.equal(stackPointerProvenanceOf(addRightShift), null);

  const addRightExt = { id: 'v_addre', kind: 'val', bits: 64, def: { op: 'bin', sub: 'add', dstBits: 64, args: [k(8), { value: fpArg, extend: 'uxtw' }] } };
  assert.equal(stackPointerProvenanceOf(addRightExt), null);
});

// ---------------------------------------------------------------------------
// R4-T04-3: js/app.js programRegions() uses deterministic code-unit tie-break
// without calling localeCompare().
// ---------------------------------------------------------------------------
test('R4-T04-3: App.prototype.programRegions tie-breaks equal vmAddr by code-unit order without localeCompare', () => {
  const origLocaleCompare = String.prototype.localeCompare;
  let localeCompareCalls = 0;
  String.prototype.localeCompare = function () {
    localeCompareCalls++;
    throw new Error('localeCompare must not be called by programRegions');
  };
  try {
    const regions = [
      { id: 'a_sec', section: '__text_a', exec: true, size: 16n, vmAddr: 0x1000n, fileOffset: 0x100n, zerofill: false },
      { id: 'B_sec', section: '__text_b', exec: true, size: 16n, vmAddr: 0x1000n, fileOffset: 0x200n, zerofill: false },
      { id: '0_sec', section: '__text_0', exec: true, size: 16n, vmAddr: 0x2000n, fileOffset: 0x300n, zerofill: false },
    ];
    const fakeApp = { store: { get: (k) => (k === 'regions' ? regions : null) } };
    const sorted = App.prototype.programRegions.call(fakeApp);
    assert.equal(localeCompareCalls, 0);
    // Code-unit order: 'B_sec' (0x42) < 'a_sec' (0x61), then higher vmAddr '0_sec'
    assert.deepEqual(sorted.map((r) => r.id), ['B_sec', 'a_sec', '0_sec']);
  } finally {
    String.prototype.localeCompare = origLocaleCompare;
  }
});
