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

test('Lane 10: entryPoint, asyncHooks, generic instantiationFunction, VWT, and known stdlib PWT emit exact names without synthetics', async () => {
  const { buildSwiftMetadataModel } = await import('../js/swift.js');

  const base = 0x10000n;
  const mem = new Uint8Array(0x4000);
  const dv = new DataView(mem.buffer);
  const writeU32 = (off, v) => dv.setUint32(off, v >>> 0, true);
  const writeI32 = (off, v) => dv.setInt32(off, v | 0, true);
  const writeU64 = (off, v) => dv.setBigUint64(off, BigInt(v), true);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) mem[off + i] = s.charCodeAt(i);
    mem[off + s.length] = 0;
  };
  const encAdrp = (rd, pc, targetPage) => {
    const imm = Number((BigInt(targetPage) - (BigInt(pc) & ~0xfffn)) >> 12n);
    const immlo = imm & 3;
    const immhi = (imm >> 2) & 0x7ffff;
    return (0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 31)) >>> 0;
  };
  const encAddImm = (rd, rn, imm12) => (0x91000000 | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | (rd & 31)) >>> 0;

  // Layout inside [0x10000, 0x14000):
  // 0x10000..0x10800: __text (exec)
  //   0x10020: main
  //   0x10040: Rect Ma (adrp x0, 0x12000; add x0, x0, #0x108; mov x1, #0; ret)
  //   0x10060: Rect VWT wet
  //   0x10080: Rect VWT wst
  //   0x100a0: __swift_noop_void_return (ret)
  //   0x100b0: __swift_memcpy16_8
  //   0x100c0: Swift.Equatable.== witness
  //   0x100e0: swift56override_swift_task_create_common
  //   0x10100: swift56override_swift_task_future_wait
  //   0x10120: swift56override_swift_task_future_wait_throwing
  writeU32(0x0040, encAdrp(0, 0x10040, 0x12000));
  writeU32(0x0044, encAddImm(0, 0, 0x108));
  writeU32(0x0048, 0xd2800001);
  writeU32(0x004c, 0xd65f03c0);
  writeU32(0x00a0, 0xd65f03c0); // ret

  // 0x11000: strings & descriptors (ELF names: swift5_types, swift5_entry, swift5_protos, swift5_proto)
  writeStr(0x1000, 'App');
  writeStr(0x1010, 'Rect');
  writeStr(0x1020, 'Swift');
  writeStr(0x1030, 'Equatable');
  // Module descriptor at 0x11040 (flags=0, parent=0, name=0x11000)
  writeU32(0x1040, 0);
  writeI32(0x1044, 0);
  writeI32(0x1048, 0x11000 - 0x11048);
  // Swift Module descriptor at 0x11050 (flags=0, parent=0, name=0x11020)
  writeU32(0x1050, 0);
  writeI32(0x1054, 0);
  writeI32(0x1058, 0x11020 - 0x11058);
  // Rect StructDescriptor at 0x11100 (flags=0x51, parent=0x11040, name=0x11010, ma=0x10040)
  writeU32(0x1100, 0x51);
  writeI32(0x1104, 0x11040 - 0x11104);
  writeI32(0x1108, 0x11010 - 0x11108);
  writeI32(0x110c, 0x10040 - 0x1110c);
  writeI32(0x1110, 0);
  writeU32(0x1114, 0);
  writeU32(0x1118, 0);
  // Swift.Equatable ProtocolDescriptor at 0x11140 (numReq=1)
  writeU32(0x1140, 3);
  writeI32(0x1144, 0x11050 - 0x11144);
  writeI32(0x1148, 0x11030 - 0x11148);
  writeU32(0x114c, 0);
  writeU32(0x1150, 1);
  writeI32(0x1154, 0);
  writeU32(0x1158, 0x11); // kind=1 (method), callable
  writeI32(0x115c, 0);
  // ConformanceDescriptor at 0x11180 (Rect : Equatable, wt=0x12200)
  writeI32(0x1180, 0x11140 - 0x11180);
  writeI32(0x1184, 0x11100 - 0x11184);
  writeI32(0x1188, 0x12200 - 0x11188);
  writeU32(0x118c, 0);

  // ELF sections at 0x11800..
  writeI32(0x1800, 0x11100 - 0x11800); // swift5_types
  writeI32(0x1810, 0x11140 - 0x11810); // swift5_protos
  writeI32(0x1820, 0x11180 - 0x11820); // swift5_proto
  writeI32(0x1830, 0x10020 - 0x11830); // swift5_entry -> main

  // 0x12000: VWT (0x12000..0x12060), Rect FullMetadata (0x12108), WitnessTable (0x12200), __s_async_hook (0x12300)
  writeU64(0x2000, 0x100b0); // initializeBufferWithCopyOfBuffer
  writeU64(0x2008, 0x100a0); // destroy -> __swift_noop_void_return
  writeU64(0x2010, 0x100b0); // initializeWithCopy
  writeU64(0x2018, 0x100b0); // assignWithCopy
  writeU64(0x2020, 0x100b0); // initializeWithTake
  writeU64(0x2028, 0x100b0); // assignWithTake
  writeU64(0x2030, 0x10060); // getEnumTagSinglePayload
  writeU64(0x2038, 0x10080); // storeEnumTagSinglePayload
  writeU64(0x2040, 16);      // size
  writeU64(0x2048, 16);      // stride
  writeU64(0x2050, 7);       // flags: POD, align=8
  // FullMetadata at 0x12108: -8=VWT(0x12000), +0=0x200(struct), +8=Desc(0x11100)
  writeU64(0x2100, 0x12000);
  writeU64(0x2108, 0x200);
  writeU64(0x2110, 0x11100);
  // WitnessTable at 0x12200: +0=conf, +8=0x100c0
  writeU64(0x2200, 0x11180);
  writeU64(0x2208, 0x100c0);
  // __s_async_hook at 0x12300
  writeU64(0x2330, 0x100e0);
  writeU64(0x2338, 0x10100);
  writeU64(0x2340, 0x10120);

  const read = async (addr, len) => {
    const off = Number(BigInt(addr) - base);
    if (off < 0 || off >= mem.length) return null;
    return mem.subarray(off, Math.min(mem.length, off + len));
  };
  const sections = [
    { section: '__text', vmAddr: 0x10000n, size: 0x1000n, exec: true },
    { section: 'swift5_types', vmAddr: 0x11800n, size: 4n },
    { section: 'swift5_protos', vmAddr: 0x11810n, size: 4n },
    { section: 'swift5_proto', vmAddr: 0x11820n, size: 4n },
    { section: 'swift5_entry', vmAddr: 0x11830n, size: 4n },
    { section: '__s_async_hook', vmAddr: 0x12300n, size: 0x50n },
  ];
  const execRanges = [{ start: 0x10000n, end: 0x11000n, exec: true }];
  const model = await buildSwiftMetadataModel(read, sections, {
    architecture: 'arm64',
    allowRawPointers: true,
    execRanges,
  });
  const names = await extractSwiftSymbolNames(model, {
    architecture: 'arm64',
    execRanges,
    regions: sections,
    read,
    includeSyntheticSlotNames: false,
  });
  const byAddr = new Map(names.map((x) => [x.addr, x.name]));
  assert.equal(byAddr.get(0x10020n), 'main');
  assert.equal(byAddr.get(0x10040n), 'type metadata accessor for App.Rect');
  assert.equal(byAddr.get(0x10060n), 'getEnumTagSinglePayload value witness for App.Rect');
  assert.equal(byAddr.get(0x10080n), 'storeEnumTagSinglePayload value witness for App.Rect');
  assert.equal(byAddr.get(0x100a0n), '__swift_noop_void_return');
  assert.equal(byAddr.get(0x100b0n), '__swift_memcpy16_8');
  assert.equal(byAddr.get(0x100c0n), 'App.Rect.==');
  assert.equal(byAddr.get(0x100e0n), 'swift56override_swift_task_create_common');
  assert.equal(byAddr.get(0x10100n), 'swift56override_swift_task_future_wait');
  assert.equal(byAddr.get(0x10120n), 'swift56override_swift_task_future_wait_throwing');
});
