import test from 'node:test';
import assert from 'node:assert/strict';

import { RemoteProtocolClient } from '../js/debug/remote-protocol.js';
import { ChangeLog, createProjectOperation, mergeOperations } from '../js/collaboration/index.js';
import { createSymmetricCodeFunctionSet } from '../js/diff/symmetric-function-set.js';
import { createFormatSafeRebuildTransaction } from '../js/rebuild/format-safe.js';
import { cachedRuntimePlatformForApp } from '../js/runtime/app-runtime.js';
import { EmulatorProvider } from '../js/runtime/emulator-provider.js';
import { InstrumentationProvider } from '../js/runtime/instrumentation-provider.js';
import { DebuggerProvider } from '../js/runtime/debugger-provider.js';
import { validateCilEffectFunction } from '../js/managed/cil/validation.js';
import { resolveJvmMethodSignature } from '../js/managed/jvm/method-reference.js';
import { liftDexMethod } from '../js/managed/dex/lifter-base.js';
import { overlayDexLowering } from '../js/managed/shared/bridge-dex-overlay-v2.js';
import { parseCilTypeSpecSignature } from '../js/managed/cil/call-signature-types.js';
import { liftJvmMethod } from '../js/managed/jvm/lifter-core.js';
import { lowerVMEffectsToSemanticIr, decompileManagedMethod } from '../js/managed/shared/bridge.js';
import { createVMEffectBundle, createVMEffectFunction } from '../js/managed/shared/vm-effects.js';
import { createOriginSet } from '../js/core/identity/origin.js';

// A05-16: RemoteProtocolClient.close() rejects all pending requests even when unsubscribe throws
test('A05-16: RemoteProtocolClient.close() cleans up pending requests if unsubscribe() throws', async () => {
  let transportClosed = false;
  const transport = {
    onMessage() {
      return () => { throw new Error('unsubscribe-boom'); };
    },
    send() {},
    close() { transportClosed = true; },
  };
  const client = new RemoteProtocolClient(transport, { timeoutMs: 5000 });
  const pendingReq = client.request('ping', {});
  assert.doesNotThrow(() => client.close('test-shutdown'));
  await assert.rejects(pendingReq, (err) => err?.code === 'disconnected');
  assert.equal(transportClosed, true);
  assert.equal(client.pending.size, 0);
});

// #5467: ChangeLog.applyOperation keeps triggering parent applied and removes rejected pending child
test('#5467: ChangeLog.applyOperation keeps triggering parent applied when drainPending rejects child', () => {
  const log = new ChangeLog({ projectIdentity: 'proj-1', binaryIdentity: 'bin-1' });
  const parent = createProjectOperation({
    operationId: 'op-parent',
    projectIdentity: 'proj-1',
    binaryIdentity: 'bin-1',
    targetEntityId: 'fn:0x1000',
    factKind: 'name',
    action: 'set',
    payload: { name: 'foo' },
  });
  const badChild = createProjectOperation({
    operationId: 'op-child-bad-resolve',
    projectIdentity: 'proj-1',
    binaryIdentity: 'bin-1',
    targetEntityId: 'fn:0x1000',
    factKind: 'name',
    action: 'resolve',
    payload: { winnerOperationId: 'op-nonexistent' },
    causalParents: ['op-parent'],
  });
  const r1 = log.applyOperation(badChild);
  assert.equal(r1.status, 'unresolved');
  const beforeDigest = log.digest();
  const beforeOpsSize = log.operations.size;
  const beforePendingSize = log.pending.size;

  const r2 = log.applyOperation(parent);
  assert.equal(r2.status, 'rejected');
  assert.ok(log.operations.has('op-parent'), 'triggering parent remains applied (#5467)');
  assert.equal(log.operations.size, beforeOpsSize + 1);
  assert.equal(log.pending.has('op-child-bad-resolve'), false, 'rejected child is removed from pending (#5467)');
  assert.equal(log.pending.size, beforePendingSize - 1);
  assert.notEqual(log.digest(), beforeDigest);
});

// A07-07: mergeOperations is strictly commutative even when metadata differs on same operationId
test('A07-07: mergeOperations is commutative for identical semantic content with differing metadata', () => {
  const opA = createProjectOperation({
    operationId: 'op-shared',
    projectIdentity: 'proj-1',
    binaryIdentity: 'bin-1',
    targetEntityId: 'fn:0x2000',
    factKind: 'name',
    action: 'set',
    payload: { name: 'bar' },
    authorIdentity: 'alice',
  });
  const opB = createProjectOperation({
    operationId: 'op-shared',
    projectIdentity: 'proj-1',
    binaryIdentity: 'bin-1',
    targetEntityId: 'fn:0x2000',
    factKind: 'name',
    action: 'set',
    payload: { name: 'bar' },
    authorIdentity: 'bob',
  });
  const mAB = mergeOperations([opA], [opB]);
  const mBA = mergeOperations([opB], [opA]);
  assert.equal(mAB.length, 1);
  assert.equal(mBA.length, 1);
  assert.equal(mAB[0].authorIdentity, mBA[0].authorIdentity);
});

// A05-22: 0-size __text overlapping non-empty section at same offset/address is rejected
test('A05-22: macho-section-size rejects extending 0-size __text over same-offset section', () => {
  const buf = new Uint8Array(0x2000);
  const dv = new DataView(buf.buffer);
  // Mach-O 64-bit little-endian header (32 bytes)
  dv.setUint32(0, 0xfeedfacf, true);
  dv.setUint32(4, 0x0100000c, true); // ARM64
  dv.setUint32(12, 2, true); // MH_EXECUTE
  dv.setUint32(16, 2, true); // ncmds = 2
  const segCmdSize = 72 + 80 * 2;
  const bvCmdSize = 16;
  dv.setUint32(20, segCmdSize + bvCmdSize, true);
  // LC_SEGMENT_64 (0x19)
  let o = 32;
  dv.setUint32(o, 0x19, true);
  dv.setUint32(o + 4, segCmdSize, true);
  buf.set(new TextEncoder().encode('__TEXT'), o + 8);
  dv.setBigUint64(o + 24, 0x100000000n, true); // vmaddr
  dv.setBigUint64(o + 32, 0x2000n, true); // vmsize
  dv.setBigUint64(o + 40, 0n, true); // fileoff
  dv.setBigUint64(o + 48, 0x2000n, true); // filesize
  dv.setUint32(o + 64, 2, true); // nsects = 2
  // Section 0: __text (size 0, addr 0x100001000, offset 0x1000)
  const s0 = o + 72;
  buf.set(new TextEncoder().encode('__text'), s0);
  buf.set(new TextEncoder().encode('__TEXT'), s0 + 16);
  dv.setBigUint64(s0 + 32, 0x100001000n, true);
  dv.setBigUint64(s0 + 40, 0n, true);
  dv.setUint32(s0 + 48, 0x1000, true);
  // Section 1: __cstring (size 0x40, addr 0x100001000, offset 0x1000)
  const s1 = s0 + 80;
  buf.set(new TextEncoder().encode('__cstring'), s1);
  buf.set(new TextEncoder().encode('__TEXT'), s1 + 16);
  dv.setBigUint64(s1 + 32, 0x100001000n, true);
  dv.setBigUint64(s1 + 40, 0x40n, true);
  dv.setUint32(s1 + 48, 0x1000, true);
  // LC_VERSION_MIN_MACOSX (0x24)
  const bv = o + segCmdSize;
  dv.setUint32(bv, 0x24, true);
  dv.setUint32(bv + 4, bvCmdSize, true);
  dv.setUint32(bv + 8, 0x000d0000, true); // version
  dv.setUint32(bv + 12, 0x000d0000, true); // sdk

  assert.throws(() => {
    createFormatSafeRebuildTransaction({
      source: buf,
      format: 'macho',
      architecture: 'arm64',
      mutation: {
        kind: 'macho-section-size',
        segment: '__TEXT',
        section: '__text',
        size: 0x20,
      },
    });
  }, /format-safe-macho-layout/);
});

// A06-20: cachedRuntimePlatformForApp returns null synchronously when uninitialized
test('A06-20: cachedRuntimePlatformForApp is synchronous and returns null when uninitialized', () => {
  assert.equal(cachedRuntimePlatformForApp(null), null);
  assert.equal(cachedRuntimePlatformForApp({ store: { get: () => null } }), null);
});

// A07-03 / #4626: EmulatorProvider & InstrumentationProvider retain activeSession on failed disconnect so close() can be retried
test('A07-03: EmulatorProvider retains activeSession on disconnect failure and clears after retry succeeds (#4626)', async () => {
  let failOnce = true;
  const engine = {
    capabilities: { execute: true },
    async execute() { return {}; },
    async connect() {},
    async disconnect() { if (failOnce) { failOnce = false; throw new Error('disconnect-failed'); } },
  };
  const provider = new EmulatorProvider(engine);
  const session = await provider.openSession({ binaryId: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', sessionNonce: 'n1', target: { processKey: 'p1' } });
  await assert.rejects(() => session.close(), /disconnect-failed/);
  assert.equal(session.closed, false);
  assert.equal(session.state, 'closing');
  assert.equal(provider.activeSession, session);
  await session.close();
  assert.equal(session.closed, true);
  assert.equal(session.state, 'closed');
  assert.equal(provider.activeSession, null);
  const session2 = await provider.openSession({ binaryId: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', sessionNonce: 'n1', target: { processKey: 'p1' } });
  assert.ok(session2);
});

test('A07-03: InstrumentationProvider retains activeSession on disconnect failure and clears after retry succeeds (#4626)', async () => {
  let unsubCalled = false;
  let failOnce = true;
  const backend = {
    capabilities: { hooks: true },
    onEvent() { return () => { unsubCalled = true; }; },
    async connect() {},
    async disconnect() { if (failOnce) { failOnce = false; throw new Error('backend-disconnect-failed'); } },
  };
  const provider = new InstrumentationProvider(backend);
  const session = await provider.openSession({ binaryId: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', sessionNonce: 'n1', target: { processKey: 'p1' } });
  await assert.rejects(() => session.close(), /backend-disconnect-failed/);
  assert.equal(session.closed, false);
  assert.equal(session.state, 'closing');
  assert.equal(provider.activeSession, session);
  assert.equal(unsubCalled, false);
  await session.close();
  assert.equal(session.closed, true);
  assert.equal(session.state, 'closed');
  assert.equal(provider.activeSession, null);
  assert.equal(unsubCalled, true);
});

// A05-17 / A07-04 / A07-05: DebuggerProvider deferredConnect & disconnect cleanup & epoch handoff
test('A05-17/A07-04/A07-05: DebuggerProvider handles disconnect failure, deferred connect, and implicit epoch handoff', async () => {
  let eventCb = null;
  let currentEpoch = 1;
  const adapter = {
    connected: false,
    capabilities: { attach: true, modules: true },
    onEvent(cb) { eventCb = cb; return () => { eventCb = null; }; },
    async connect() { this.connected = true; },
    _failDisconnectOnce: true,
    async disconnect() { this.connected = false; if (this._failDisconnectOnce) { this._failDisconnectOnce = false; throw new Error('dbg-disconnect-fail'); } },
    setEpoch(next) {
      currentEpoch = next;
      // Emit an implicit-epoch (no epoch field) event during handoff window
      if (eventCb) eventCb({ kind: 'stopped', address: 0x1000n });
    },
    async getModules() { return []; },
  };
  const provider = new DebuggerProvider(adapter);
  // connect: false must not expose unnegotiated debugger facet (#5811)
  const deferredSession = await provider.openSession({ binaryId: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', sessionNonce: 'n1', target: { processKey: 'p1' } }, { connect: false });
  assert.equal(deferredSession.negotiated, false);
  assert.equal(deferredSession.facets.debugger, undefined);
  await deferredSession.close();
  assert.equal(provider.activeSession, null);

  // Connected session: newProviderEpoch captures implicit-epoch event without losing it
  const session = await provider.openSession({ binaryId: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', sessionNonce: 'n1', target: { processKey: 'p1' } });
  const committed = session.newProviderEpoch('step');
  assert.equal(committed, currentEpoch);
  const flushed = session.facets.debugger.events.flush();
  const list = Array.isArray(flushed) ? flushed : (flushed.events || []);
  assert.ok(list.length >= 1 && list.some((e) => e.sessionEpoch === committed));
  // disconnect() throwing retains activeSession until retry succeeds (#4626)
  await assert.rejects(() => session.close(), /dbg-disconnect-fail/);
  assert.equal(session.closed, false);
  assert.equal(session.state, 'closing');
  assert.equal(provider.activeSession, session);
  await session.close();
  assert.equal(session.closed, true);
  assert.equal(session.state, 'closed');
  assert.equal(provider.activeSession, null);
});

// A07-08: createSymmetricCodeFunctionSet handles short-read without crashing or losing completeness signal
test('A07-08: createSymmetricCodeFunctionSet safely handles short reads and oversized parts', async () => {
  const set = await createSymmetricCodeFunctionSet({
    symbols: { funcs: [0n], functionStartsComplete: true, nameAt: () => 'fn0' },
    regions: [{ id: 'text', vmAddr: 0n, size: 4n, exec: true }],
    architecture: 'arm64',
    backend: { async readAt() { return { found: true, bytes: Uint8Array.from([1, 2]) }; } },
  });
  assert.equal(set.complete, false);
  assert.equal(set[0].evidenceCompleteness, 'partial');
});

// A08-25: CIL validation continues stack validation after signatureResolved callEffects
test('A08-25: validateCilEffectFunction does not emit unresolved warning for resolved callEffects', () => {
  const origin = createOriginSet({ operationIds: ['op:0'], byteRanges: [{ start: 0, end: 5 }] });
  const callBundle = createVMEffectBundle({
    schemaVersion: 1, contractVersion: '1.0.0', frontendId: 'cil', frontendSemanticVersion: '1.0.0',
    profileId: 'ecma-335', methodId: 'm:1', operationId: 'op:0', bytecodeOffset: 0, opcode: 0x28,
    mnemonic: 'call',
    consumedValues: [],
    producedValues: [{ id: 'ret', bits: 32, stackType: 'int32' }],
    locationReads: [], locationWrites: [], memoryEffects: [],
    callEffects: [{ kind: 'direct', targetToken: '0x06000001', signatureResolved: true, callTargetResolved: true }],
    controlEffects: [], possibleExceptions: [], origin, completeness: 'exact', unknownEffects: [],
  });
  const retBundle = createVMEffectBundle({
    schemaVersion: 1, contractVersion: '1.0.0', frontendId: 'cil', frontendSemanticVersion: '1.0.0',
    profileId: 'ecma-335', methodId: 'm:1', operationId: 'op:5', bytecodeOffset: 5, opcode: 0x2a,
    mnemonic: 'ret',
    consumedValues: [{ id: 'retVal', bits: 32, stackType: 'int32' }],
    producedValues: [],
    locationReads: [], locationWrites: [], memoryEffects: [],
    callEffects: [], controlEffects: [{ kind: 'return' }], possibleExceptions: [], origin, completeness: 'exact', unknownEffects: [],
  });
  const fn = createVMEffectFunction({
    methodId: 'm:1', profileId: 'ecma-335', frontendId: 'cil',
    bundles: [callBundle, retBundle],
    entryState: { maxStack: 2, returnStackSlots: 1 },
    exceptionRegions: [],
  });
  const report = validateCilEffectFunction(fn);
  assert.equal(report.warnings.some((w) => w.code === 'cil-call-stack-effect-unresolved'), false);
  assert.equal(report.errors.length, 0);
});

// A08-27 & A08-28: bridge.js does not misclassify JVM istore* as binary 'or' and handles unary sext/zext/trunc
test('A08-28 & A08-27: bridgeManagedFunction keeps istore_1 non-binary and handles unary sext/trunc', () => {
  const origin = createOriginSet({ operationIds: ['op:0'], byteRanges: [{ start: 0, end: 1 }] });
  const storeBundle = createVMEffectBundle({
    schemaVersion: 1, contractVersion: '1.0.0', frontendId: 'jvm', frontendSemanticVersion: '1.0.0',
    profileId: 'jvms-21', methodId: 'jvm:m1', operationId: 'op:0', bytecodeOffset: 0, opcode: 0x3c,
    mnemonic: 'istore_1',
    consumedValues: [{ id: 'v0', bits: 32 }],
    producedValues: [],
    locationReads: [],
    locationWrites: [{ kind: 'local', index: 1, bits: 32 }],
    memoryEffects: [], callEffects: [], controlEffects: [], possibleExceptions: [],
    origin, completeness: 'exact', unknownEffects: [],
  });
  const unaryBundle = createVMEffectBundle({
    schemaVersion: 1, contractVersion: '1.0.0', frontendId: 'jvm', frontendSemanticVersion: '1.0.0',
    profileId: 'jvms-21', methodId: 'jvm:m1', operationId: 'op:1', bytecodeOffset: 1, opcode: 0x85,
    mnemonic: 'i2l',
    consumedValues: [{ id: 'v1', bits: 32 }],
    producedValues: [{ id: 'v2', bits: 64 }],
    locationReads: [], locationWrites: [], memoryEffects: [], callEffects: [],
    controlEffects: [], possibleExceptions: [], origin, completeness: 'exact', unknownEffects: [],
  });
  const fn = createVMEffectFunction({
    methodId: 'jvm:m1', profileId: 'jvms-21', frontendId: 'jvm',
    bundles: [storeBundle, unaryBundle],
    entryState: { maxStack: 2, maxLocals: 2 },
    exceptionRegions: [],
  });
  const bridged = lowerVMEffectsToSemanticIr(fn);
  const decomp = decompileManagedMethod(bridged);
  assert.ok(decomp);
  const storeNodes = bridged.semanticIr.nodes.filter((n) => n.metadata?.mnemonic === 'istore_1');
  assert.ok(storeNodes.every((n) => n.kind !== 'binary'), 'istore_1 must never be classified as binary');
});

// A08-29: resolveJvmMethodSignature accepts array-type owners like [I.clone()
test('A08-29: resolveJvmMethodSignature accepts array owner descriptors ([I, [Ljava/lang/Object;)', () => {
  const jvmClass = {
    constantPool: [
      null,
      { tag: 10, classIndex: 2, nameAndTypeIndex: 3 }, // Methodref
      { tag: 7, nameIndex: 4 }, // Class '[I'
      { tag: 12, nameIndex: 5, descriptorIndex: 6 }, // NameAndType
      { tag: 1, value: '[I' },
      { tag: 1, value: 'clone' },
      { tag: 1, value: '()Ljava/lang/Object;' },
    ],
  };
  const resolved = resolveJvmMethodSignature(jvmClass, 1, { dispatchKind: 'virtual' });
  assert.ok(resolved);
  assert.equal(resolved.owner, '[I');
  assert.equal(resolved.name, 'clone');
});


// Helper: build minimal DEX image with a single method code_item at offset 0
function makeMinimalDexImage(codeUnits, tryItems = []) {
  const codeOff = 16;
  const insnsSize = codeUnits.length;
  const padBytes = (tryItems.length > 0 && (insnsSize % 2 === 1)) ? 2 : 0;
  const totalBytes = codeOff + 16 + insnsSize * 2 + padBytes + tryItems.length * 8;
  const rawBytes = new Uint8Array(totalBytes);
  const view = new DataView(rawBytes.buffer);
  view.setUint16(codeOff + 0, 4, true); // registersSize
  view.setUint16(codeOff + 2, 2, true); // insSize
  view.setUint16(codeOff + 4, 0, true); // outsSize
  view.setUint16(codeOff + 6, tryItems.length, true); // triesSize
  view.setUint32(codeOff + 8, 0, true); // debugInfoOff
  view.setUint32(codeOff + 12, insnsSize, true); // insnsSize
  for (let i = 0; i < insnsSize; i++) {
    view.setUint16(codeOff + 16 + i * 2, codeUnits[i], true);
  }
  let tOff = codeOff + 16 + insnsSize * 2 + padBytes;
  for (const ti of tryItems) {
    view.setUint32(tOff, ti.startAddr, true);
    view.setUint16(tOff + 4, ti.insnCount, true);
    view.setUint16(tOff + 6, ti.handlerOff ?? 0, true);
    tOff += 8;
  }
  return {
    moduleId: 'dex:test',
    vmSpecEdition: 'dex-039',
    rawBytes,
    methods: [{ name: 'testMethod', classType: 'LTest;', descriptor: '(II)I' }],
    classes: [{
      classType: 'LTest;',
      directMethods: [{ methodIdx: 0, accessFlags: 0x0001, codeOff }],
      virtualMethods: [],
    }],
    strings: [],
    types: [],
    fields: [],
  };
}

// A08-24: DEX binop-2addr & binop-lit8 (including rsub-int/lit8) lower as 2-input binary ops without constant-collapsing producedValues
test('A08-24: DEX binop-2addr and binop-lit8 preserve binary operators and immediate operands in decompilation', () => {
  // 0: add-int/2addr v0, v1       -> 0x10b0
  // 1..2: add-int/lit8 v2, v1, #5 -> 0x02d8, 0x0501
  // 3..4: rsub-int/lit8 v3, v1, #7 -> 0x03d9, 0x0701
  // 5: return v2                  -> 0x020f
  const dexImage = makeMinimalDexImage([0x10b0, 0x02d8, 0x0501, 0x03d9, 0x0701, 0x020f]);
  const fn = liftDexMethod(0, dexImage);
  const add2Addr = fn.bundles.find((b) => b.mnemonic === 'add-int/2addr');
  const addLit8 = fn.bundles.find((b) => b.mnemonic === 'add-int/lit8');
  const rsubLit8 = fn.bundles.find((b) => b.mnemonic === 'rsub-int/lit8');
  assert.ok(add2Addr, 'add-int/2addr bundle emitted');
  assert.ok(addLit8, 'add-int/lit8 bundle emitted');
  assert.ok(rsubLit8, 'rsub-int/lit8 bundle emitted');
  assert.equal(addLit8.producedValues[0].constant, undefined, 'add-int/lit8 producedValues must not carry constant');
  assert.equal(addLit8.consumedValues[0].constant, 5, 'add-int/lit8 immediate must be in consumedValues');
  assert.equal(rsubLit8.producedValues[0].constant, undefined, 'rsub-int/lit8 producedValues must not carry constant');
  assert.equal(rsubLit8.consumedValues[0].constant, 7, 'rsub-int/lit8 immediate must be in consumedValues');

  const bridged = lowerVMEffectsToSemanticIr(fn);
  const addLit8Node = bridged.semanticIr.nodes.find((n) => n.metadata?.mnemonic === 'add-int/lit8');
  const rsubLit8Node = bridged.semanticIr.nodes.find((n) => n.metadata?.mnemonic === 'rsub-int/lit8');
  assert.equal(addLit8Node.kind, 'binary');
  assert.equal(addLit8Node.inputs.length, 2);
  assert.equal(rsubLit8Node.kind, 'binary');
  assert.equal(rsubLit8Node.inputs.length, 2);

  const valMap = new Map(bridged.semanticIr.values.map((v) => [v.id, v]));
  assert.equal(valMap.get(addLit8Node.inputs[1])?.metadata?.constant, '5', 'add-int/lit8 RHS must be constant 5');
  assert.equal(valMap.get(rsubLit8Node.inputs[0])?.metadata?.constant, '7', 'rsub-int/lit8 LHS must be constant 7 (lit8 - vBB)');

  const decomp = decompileManagedMethod(bridged);
  const code = String(decomp?.pseudocode || '');
  assert.match(code, /register_1\s*\+\s*5/, 'add-int/lit8 must decompile as register_1 + 5, not constant 5');
  assert.match(code, /7\s*-\s*register_1/, 'rsub-int/lit8 must decompile as 7 - register_1');
});

// A08-26: CIL readCompressedSigned / parseArrayShape decodes negative lower bounds per ECMA-335
test('A08-26: CIL parseCilTypeSpecSignature decodes negative array lower bounds without throwing', () => {
  // ELEMENT_TYPE_ARRAY (0x14), elemType = ELEMENT_TYPE_I4 (0x08),
  // rank = 1, numSizes = 1, size[0] = 10, numLoBounds = 1, loBound[0] = -1 (0x7f in 1-byte compressed signed)
  const blob1 = new Uint8Array([0x14, 0x08, 0x01, 0x01, 0x0a, 0x01, 0x7f]);
  const parsed1 = parseCilTypeSpecSignature(blob1);
  assert.ok(parsed1, '1-byte negative loBound array signature must parse');
  assert.deepEqual(parsed1.arrayShape, { rank: 1, sizes: [10], lowerBounds: [-1] });

  // 2-byte compressed signed loBound = -65: (-65 & 0x3fff) = 0x3fbf; rotate left 1 in 14b = 0x3f7f; prefix 0x8000 => 0xbf, 0x7f
  const blob2 = new Uint8Array([0x14, 0x08, 0x01, 0x01, 0x0a, 0x01, 0xbf, 0x7f]);
  const parsed2 = parseCilTypeSpecSignature(blob2);
  assert.ok(parsed2, '2-byte negative loBound array signature must parse');
  assert.deepEqual(parsed2.arrayShape, { rank: 1, sizes: [10], lowerBounds: [-65] });
});

// A08-30: JVM idiv / irem emit integer-divide-by-zero in possibleExceptions
test('A08-30: JVM idiv and irem emit integer-divide-by-zero possibleExceptions', () => {
  const jvmClass = {
    moduleId: 'jvm:test',
    vmSpecEdition: 'jvms-21',
    constantPool: [null],
    methods: [{
      name: 'divRem',
      descriptor: '(II)I',
      code: {
        maxStack: 4,
        maxLocals: 2,
        bytecode: new Uint8Array([
          0x1a, // iload_0
          0x1b, // iload_1
          0x6c, // idiv
          0x1b, // iload_1
          0x70, // irem
          0xac, // ireturn
        ]),
        exceptionTable: [],
      },
    }],
  };
  const fn = liftJvmMethod(0, jvmClass);
  const idiv = fn.bundles.find((b) => b.mnemonic === 'idiv');
  const irem = fn.bundles.find((b) => b.mnemonic === 'irem');
  assert.ok(idiv, 'idiv bundle emitted');
  assert.ok(irem, 'irem bundle emitted');
  assert.ok(
    idiv.possibleExceptions.some((e) => e.kind === 'integer-divide-by-zero'),
    'idiv must declare integer-divide-by-zero',
  );
  assert.ok(
    irem.possibleExceptions.some((e) => e.kind === 'integer-divide-by-zero'),
    'irem must declare integer-divide-by-zero',
  );
});

// A10-29: DEX exceptionRegions and bytecodeOffset are unified in byte offsets and align in overlayDexLowering
test('A10-29: DEX exceptionRegions match byte-unit bytecodeOffset and split exception blocks cleanly without off/2 aliasing', () => {
  // 4 single-unit instructions at code units 0, 1, 2, 3 -> byte offsets 0, 2, 4, 6
  // try_item: startAddr = 1 (code unit 1 => byte 2), insnCount = 2 (2 code units => 4 bytes => end=6, handler=6)
  const dexImage = makeMinimalDexImage(
    [0x0000, 0x10b3, 0x0000, 0x000e], // nop @0, div-int/2addr v0,v1 @2, nop @4, return-void @6
    [{ startAddr: 1, insnCount: 2, handlerOff: 0 }],
  );
  const fn = liftDexMethod(0, dexImage);
  assert.deepEqual(fn.bundles.map((b) => b.bytecodeOffset), [0, 2, 4, 6]);
  assert.equal(fn.exceptionRegions.length, 1);
  assert.equal(fn.exceptionRegions[0].startOffset, 2);
  assert.equal(fn.exceptionRegions[0].endOffset, 6);
  assert.equal(fn.exceptionRegions[0].handlerOffset, 6);

  const lowered = lowerVMEffectsToSemanticIr(fn);
  const overlaid = overlayDexLowering(fn, lowered);
  const tryBlock = overlaid.cfg.blocks.find((b) => b.id === 'bb_0x2');
  assert.ok(tryBlock, 'exception region start at byte offset 2 must create block bb_0x2');
  assert.ok(
    tryBlock.successors.some((e) => e.kind === 'exception' && e.to === 'bb_0x6'),
    'bb_0x2 must have exception edge to handler bb_0x6',
  );
  const entryBlock = overlaid.cfg.blocks.find((b) => b.id === 'bb_0x0');
  assert.ok(
    !entryBlock.successors.some((e) => e.kind === 'exception'),
    'bb_0x0 outside try region must not receive an aliased exception edge',
  );
});
