import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SWIFT_THUNK_MODE_WITNESS,
  SWIFT_THUNK_MODE_DEINIT,
  SWIFT_THUNK_MODE_INIT,
  SWIFT_ARCH_FLAG_ARM64_32,
  ensureSwiftWasmReady,
  swiftUnwrapArm64ThunkBatch,
  swiftResolveVtableLabelsBatch,
} from '../js/core/hex-engine-bridge.js';
import { extractSwiftSymbolNames } from '../js/analysis/apple/swift-method-resolver.js';

function wordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) dv.setUint32(i * 4, words[i] >>> 0, true);
  return out;
}

function encB(dispBytes, link) {
  const imm26 = (dispBytes >> 2) & 0x03ffffff;
  return ((link ? 0x94000000 : 0x14000000) | imm26) >>> 0;
}

test('Real WASM Swift: default includeSyntheticSlotNames=false emits 0 synthetic slot names and never guesses stored property names', async () => {
  assert.equal(await ensureSwiftWasmReady(), true);

  // Simulate class with private var + computed var (cannot be distinguished from __swift5_fieldmd)
  const vtable = [
    { index: 0, flags: 0x01, impl: 0x10040n, address: 0x2000n }, // Init (non-synthetic)
    { index: 1, flags: 0x12, impl: 0x10080n, address: 0x2008n }, // Instance Getter (synthetic)
    { index: 2, flags: 0x13, impl: 0x100c0n, address: 0x2010n }, // Instance Setter (synthetic)
    { index: 3, flags: 0x10, impl: 0x10100n, address: 0x2018n }, // Instance Method (synthetic)
  ];
  const resolved = await swiftResolveVtableLabelsBatch(vtable);
  assert.equal(resolved.length, 4);
  for (const r of resolved) {
    assert.equal(r.fieldIdx, 0xffff, 'stored property name guessing must remain fail-closed (0xFFFF)');
  }

  const model = {
    types: [{
      address: 0x1000n,
      qualifiedName: 'App.Widget',
      name: 'Widget',
      metadataAccessor: 0x10010n,
      destroy: 0x10020n,
      fields: [{ name: '_privateCache', isVar: true }],
      vtable,
    }],
    protocols: [],
    conformances: [],
    witnessTables: [],
  };
  const regions = [
    { section: '__text', vmAddr: 0x10000n, size: 0x1000n, exec: true },
    { section: '__stubs', vmAddr: 0x20000n, size: 0x1000n, exec: true },
  ];

  const defaultSyms = await extractSwiftSymbolNames(model, {
    execRanges: [{ start: 0x10000n, end: 0x11000n }],
    regions,
    architecture: 'arm64e',
  });
  const names = new Set(defaultSyms.map((s) => s.name));
  assert.ok(names.has('type metadata accessor for App.Widget'));
  assert.ok(names.has('App.Widget.__deallocating_deinit'));
  assert.ok(names.has('App.Widget.__allocating_init'));
  assert.equal(defaultSyms.length, 3, 'synthetic method_*/getter_*/setter_* and guessed _privateCache must NOT be emitted by default');
});

test('Real WASM Swift: 3-mode ARM64/arm64e thunk unwrap, -O inline rejection, stub fail-closed, arm64_32 & x86_64 guards', async () => {
  assert.equal(await ensureSwiftWasmReady(), true);

  const stubs = [{ start: 0x20000n, end: 0x21000n }];

  // 0: valid arm64e PAC witness thunk (pacibsp; bl +0x100; retab)
  const w0 = wordsToBytes([0xd503237f, encB(0x100, true), 0xd65f0fff]);
  // 1: valid __deallocating_deinit (pacibsp; bl 0x10204; b 0x20008 stub)
  const w1 = wordsToBytes([0xd503237f, encB(0x200, true), encB(0x10000, false)]);
  // 2: -O inlined deinit with ADD x0, x19, #16 before BL -> rejected
  const w2 = wordsToBytes([0x91004260, encB(0x200, true), encB(0x10000, false)]);
  // 3: valid __allocating_init (bl 0x20000 stub; b 0x10500)
  const w3 = wordsToBytes([encB(0x10000, true), encB(0x4fc, false)]);
  // 4: -O inlined init with STP x1, x2, [x0] after alloc -> rejected
  const w4 = wordsToBytes([encB(0x10000, true), 0xa9000801, encB(0x4f8, false)]);
  // 5: non-terminated 2-BL sequence (no RET/B in window) -> rejected
  const w5 = wordsToBytes([encB(0x10000, true), encB(0x4fc, true), 0xd503201f]);

  const chunks = [w0, w1, w2, w3, w4, w5];
  const modes = [
    SWIFT_THUNK_MODE_WITNESS,
    SWIFT_THUNK_MODE_DEINIT,
    SWIFT_THUNK_MODE_DEINIT,
    SWIFT_THUNK_MODE_INIT,
    SWIFT_THUNK_MODE_INIT,
    SWIFT_THUNK_MODE_INIT,
  ];
  let total = 0;
  const reqs = chunks.map((c, idx) => {
    const r = { thunkVa: 0x10000n, codeOff: total, codeLen: c.length, mode: modes[idx] };
    total += c.length;
    return r;
  });
  const codeBuf = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { codeBuf.set(c, pos); pos += c.length; }

  const res = await swiftUnwrapArm64ThunkBatch(codeBuf, reqs, stubs, 0);
  assert.equal(res[0].valid, true);
  assert.equal(res[0].targetVa, 0x10104n);
  assert.equal(res[1].valid, true);
  assert.equal(res[1].targetVa, 0x10204n);
  assert.equal(res[2].valid, false, 'inline deinit with ADD x0, x19, #imm must be rejected');
  assert.equal(res[3].valid, true);
  assert.equal(res[3].targetVa, 0x10500n);
  assert.equal(res[4].valid, false, 'inline init with STP [x0] must be rejected');
  assert.equal(res[5].valid, false, 'non-terminated wrapper must be rejected');

  // stub_range_count == 0 must fail-closed for mode 1 & 2
  const noStubRes = await swiftUnwrapArm64ThunkBatch(codeBuf, reqs, [], 0);
  assert.equal(noStubRes[1].valid, false);
  assert.equal(noStubRes[3].valid, false);

  // arm64_32 target > 0xFFFFFFFF rejected
  const arm32Res = await swiftUnwrapArm64ThunkBatch(
    w0,
    [{ thunkVa: 0xfffffff0n, codeOff: 0, codeLen: w0.length, mode: SWIFT_THUNK_MODE_WITNESS }],
    [],
    SWIFT_ARCH_FLAG_ARM64_32,
  );
  assert.equal(arm32Res[0].valid, false);

  // x86_64 architecture: allows non-4-byte-aligned addresses & disables ARM64 thunk unwrap
  const x64Model = {
    types: [{ address: 0x1000n, qualifiedName: 'X64Mod.Foo', metadataAccessor: 0x10001n }],
    protocols: [],
    conformances: [],
    witnessTables: [],
  };
  const x64Syms = await extractSwiftSymbolNames(x64Model, {
    execRanges: [{ start: 0x10000n, end: 0x11000n }],
    architecture: 'x86_64',
  });
  assert.equal(x64Syms.length, 1);
  assert.equal(x64Syms[0].addr, 0x10001n);
});

test('Real WASM Swift: knownSymbols protection, __stubs exclusion, and protocol default precedence', async () => {
  const model = {
    types: [{
      address: 0x1000n,
      qualifiedName: 'App.Item',
      metadataAccessor: 0x10010n,
      destroy: 0x20010n, // inside __stubs -> must be excluded
    }],
    protocols: [{
      address: 0x2000n,
      qualifiedName: 'App.Proto',
      name: 'Proto',
      requirements: [{ index: 0, kind: 1, defaultImplementation: 0x10200n }],
    }],
    conformances: [],
    witnessTables: [{
      address: 0x3000n,
      typeRef: 0x1000n,
      protocol: 0x2000n,
      entries: [{ impl: 0x10200n }], // points to protocol default
    }],
  };
  const syms = await extractSwiftSymbolNames(model, {
    execRanges: [{ start: 0x10000n, end: 0x30000n }],
    regions: [{ section: '__stubs', vmAddr: 0x20000n, size: 0x1000n, exec: true }],
    knownSymbols: new Set([0x10010n]),
    includeSyntheticSlotNames: true,
  });
  const byAddr = new Map(syms.map((s) => [s.addr.toString(), s.name]));
  assert.equal(byAddr.has(0x10010n.toString()), false, 'knownSymbols must not be overwritten');
  assert.equal(byAddr.has(0x20010n.toString()), false, '__stubs address must be excluded');
  assert.equal(byAddr.get(0x10200n.toString()), 'App.Proto.default_method_0', 'protocol default must take precedence over witness entry');
});

test('genericWitnessInstantiator is emitted by default and multiple init slots are non-synthetic', async () => {
  const model = {
    types: [{
      address: 0x1000n,
      qualifiedName: 'App.Builder',
      kind: 'class',
      methods: [
        { impl: 0x10100n, flags: 0x01, kind: 'init', isInstance: false },
        { impl: 0x10200n, flags: 0x01, kind: 'init', isInstance: false },
        { impl: 0x10300n, flags: 0x10, kind: 'method', isInstance: true },
      ],
    }],
    protocols: [{ address: 0x2000n, qualifiedName: 'App.BuildProto', name: 'BuildProto', requirements: [] }],
    conformances: [{
      typeRef: 0x1000n,
      protocol: 0x2000n,
      genericWitnessInstantiator: 0x10400n,
    }],
    witnessTables: [],
  };
  const syms = await extractSwiftSymbolNames(model, {
    execRanges: [{ start: 0x10000n, end: 0x20000n }],
  });
  const byAddr = new Map(syms.map((x) => [x.addr.toString(), x.name]));
  assert.equal(byAddr.get(0x10100n.toString()), 'App.Builder.__allocating_init');
  assert.equal(byAddr.get(0x10200n.toString()), 'App.Builder.__allocating_init');
  assert.equal(byAddr.has(0x10300n.toString()), false, 'synthetic vtable_method_N must be omitted by default');
  assert.equal(byAddr.get(0x10400n.toString()), 'protocol witness table instantiator for App.Builder.BuildProto');
});
