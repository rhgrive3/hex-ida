import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import url from 'node:url';
import vm from 'node:vm';

import { buildSwiftMetadataModel } from '../js/swift.js';
import { extractSwiftSymbolNames } from '../js/analysis/apple/swift-method-resolver.js';

const root = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..');

function makeArm64Branch(pc, target, link = false) {
  const delta = Number((BigInt(target) - BigInt(pc)) / 4n);
  const imm26 = delta & 0x03ffffff;
  return ((link ? 0x94000000 : 0x14000000) | imm26) >>> 0;
}

function buildSyntheticSwiftImage() {
  const IMAGE_BASE = 0x100000000n;
  const TEXT_VM = IMAGE_BASE + 0x4000n;
  const TEXT_SIZE = 0x4000n;
  const DATA_VM = IMAGE_BASE + 0x8000n;
  const DATA_SIZE = 0x8000n;

  const mem = new Uint8Array(0x10000);
  const dv = new DataView(mem.buffer);
  const off = (va) => Number(BigInt(va) - IMAGE_BASE);
  const w32 = (va, val) => dv.setUint32(off(va), val >>> 0, true);
  const wi32 = (va, val) => dv.setInt32(off(va), val | 0, true);
  const w64 = (va, val) => dv.setBigUint64(off(va), BigInt(val), true);
  const wrel = (fieldVa, targetVa) => wi32(fieldVa, Number(BigInt(targetVa) - BigInt(fieldVa)));
  const wstr = (va, s) => {
    const bytes = new TextEncoder().encode(`${s}\0`);
    mem.set(bytes, off(va));
  };

  // Executable function addresses in __text
  const FN_BASE_ACC = TEXT_VM + 0x0100n;
  const FN_BASE_COMP = TEXT_VM + 0x0120n;
  const FN_BASE_DESTROY = TEXT_VM + 0x0140n;
  const FN_BASE_IVAR_DESTROY = TEXT_VM + 0x0160n;
  const FN_BASE_INIT = TEXT_VM + 0x0180n;
  const FN_BASE_METHOD1 = TEXT_VM + 0x01a0n;
  const FN_BASE_ASYNC2 = TEXT_VM + 0x01c0n;

  const FN_SUB_ACC = TEXT_VM + 0x0200n;
  const FN_SUB_COMP = TEXT_VM + 0x0220n;
  const FN_SUB_VTABLE0 = TEXT_VM + 0x0240n;
  const FN_SUB_OVERRIDE1 = TEXT_VM + 0x0260n;

  const FN_STRUCT_ACC = TEXT_VM + 0x0300n;
  const FN_PROTO_DEFAULT0 = TEXT_VM + 0x0320n;
  const FN_WIT_THUNK0 = TEXT_VM + 0x0340n;
  const FN_WIT_TARGET0 = TEXT_VM + 0x0380n;
  const FN_WIT_THUNK1 = TEXT_VM + 0x03c0n;
  const FN_WIT_TARGET1 = TEXT_VM + 0x0400n;

  const FN_RESILIENT_WIT = TEXT_VM + 0x0440n;
  const FN_GENERIC_ACC = TEXT_VM + 0x0480n;

  // Arm64 thunk 0: NOP; B FN_WIT_TARGET0
  w32(FN_WIT_THUNK0, 0xd503201f); // NOP
  w32(FN_WIT_THUNK0 + 4n, makeArm64Branch(FN_WIT_THUNK0 + 4n, FN_WIT_TARGET0, false));

  // Arm64 thunk 1: NOP; BL FN_WIT_TARGET1; RET
  w32(FN_WIT_THUNK1, 0xd503201f); // NOP
  w32(FN_WIT_THUNK1 + 4n, makeArm64Branch(FN_WIT_THUNK1 + 4n, FN_WIT_TARGET1, true));
  w32(FN_WIT_THUNK1 + 8n, 0xd65f03c0); // RET

  // Strings area
  const STR_MOD = DATA_VM + 0x0100n;
  const STR_BASE = DATA_VM + 0x0120n;
  const STR_SUB = DATA_VM + 0x0140n;
  const STR_STRUCT = DATA_VM + 0x0160n;
  const STR_PROTO = DATA_VM + 0x0180n;
  const STR_GENERIC = DATA_VM + 0x01a0n;
  wstr(STR_MOD, 'DemoMod');
  wstr(STR_BASE, 'BaseNode');
  wstr(STR_SUB, 'DerivedNode');
  wstr(STR_STRUCT, 'Metric');
  wstr(STR_PROTO, 'Measurable');
  wstr(STR_GENERIC, 'Box');

  // ModuleContextDescriptor (kind = 0)
  const MOD_DESC = DATA_VM + 0x0200n;
  w32(MOD_DESC, 0x00000000);
  wi32(MOD_DESC + 4n, 0);
  wrel(MOD_DESC + 8n, STR_MOD);

  // AsyncFunctionPointer in __const (outside __text)
  const AFP_BASE_ASYNC2 = DATA_VM + 0x0240n;
  wrel(AFP_BASE_ASYNC2, FN_BASE_ASYNC2);
  w32(AFP_BASE_ASYNC2 + 4n, 0x40);

  // IncompleteMetadata for BaseNode (address point at BASE_META)
  // FullMetadata header: -16 = Destroy, -8 = ValueWitnesses, +72 = IVarDestroyer
  const BASE_META = DATA_VM + 0x0300n;
  const BASE_CACHE = DATA_VM + 0x0380n;
  w64(BASE_META - 16n, FN_BASE_DESTROY);
  w64(BASE_META + 72n, FN_BASE_IVAR_DESTROY);

  // BaseNode ClassDescriptor: SingletonMetadataInitialization (1) | HasVTable (1<<15)
  const BASE_DESC = DATA_VM + 0x0400n;
  const BASE_FLAGS = (((1 << 15) | 1) << 16) | 16;
  w32(BASE_DESC, BASE_FLAGS);
  wrel(BASE_DESC + 4n, MOD_DESC);
  wrel(BASE_DESC + 8n, STR_BASE);
  wrel(BASE_DESC + 12n, FN_BASE_ACC);
  wi32(BASE_DESC + 16n, 0);
  // Trailing @ +44: SingletonMetadataInitialization (12B)
  wrel(BASE_DESC + 44n, BASE_CACHE);
  wrel(BASE_DESC + 48n, BASE_META);
  wrel(BASE_DESC + 52n, FN_BASE_COMP);
  // Trailing @ +56: TargetVTableDescriptorHeader (8B) + 3 TargetMethodDescriptors (24B)
  w32(BASE_DESC + 56n, 10); // vtableOffset
  w32(BASE_DESC + 60n, 3);  // count
  const BASE_VTABLE_BODY = BASE_DESC + 64n;
  // slot 0: init (kind=1)
  w32(BASE_VTABLE_BODY + 0n, 0x01);
  wrel(BASE_VTABLE_BODY + 4n, FN_BASE_INIT);
  // slot 1: instance method (kind=0, instance=0x10)
  w32(BASE_VTABLE_BODY + 8n, 0x10);
  wrel(BASE_VTABLE_BODY + 12n, FN_BASE_METHOD1);
  // slot 2: async instance method (kind=0, instance=0x10, async=0x40 -> 0x50) via AsyncFunctionPointer
  w32(BASE_VTABLE_BODY + 16n, 0x50);
  wrel(BASE_VTABLE_BODY + 20n, AFP_BASE_ASYNC2);

  // DerivedNode ClassDescriptor: ResilientSuperclass (1<<13) | SingletonInit (1) | HasVTable (1<<15) | HasOverrideTable (1<<14)
  const SUB_DESC = DATA_VM + 0x0500n;
  const SUB_FLAGS = (((1 << 15) | (1 << 14) | (1 << 13) | 1) << 16) | 16;
  w32(SUB_DESC, SUB_FLAGS);
  wrel(SUB_DESC + 4n, MOD_DESC);
  wrel(SUB_DESC + 8n, STR_SUB);
  wrel(SUB_DESC + 12n, FN_SUB_ACC);
  // Trailing @ +44: TargetResilientSuperclass (4B)
  wrel(SUB_DESC + 44n, BASE_DESC);
  // Trailing @ +48: SingletonMetadataInitialization (12B)
  wrel(SUB_DESC + 48n, DATA_VM + 0x0390n);
  wi32(SUB_DESC + 52n, 0);
  wrel(SUB_DESC + 56n, FN_SUB_COMP);
  // Trailing @ +60: VTable header (8B) + 1 method (8B)
  w32(SUB_DESC + 60n, 13);
  w32(SUB_DESC + 64n, 1);
  w32(SUB_DESC + 68n, 0x10);
  wrel(SUB_DESC + 72n, FN_SUB_VTABLE0);
  // Trailing @ +76: OverrideTableHeader (4B) + 1 override (12B)
  w32(SUB_DESC + 76n, 1);
  wrel(SUB_DESC + 80n, BASE_DESC);
  wrel(SUB_DESC + 84n, BASE_VTABLE_BODY + 8n); // BaseNode slot 1
  wrel(SUB_DESC + 88n, FN_SUB_OVERRIDE1);

  // Metric StructDescriptor (kind = 17)
  const STRUCT_DESC = DATA_VM + 0x0600n;
  w32(STRUCT_DESC, 17);
  wrel(STRUCT_DESC + 4n, MOD_DESC);
  wrel(STRUCT_DESC + 8n, STR_STRUCT);
  wrel(STRUCT_DESC + 12n, FN_STRUCT_ACC);

  // Generic Box StructDescriptor (kind = 17 | generic = 0x80)
  const GENERIC_DESC = DATA_VM + 0x0680n;
  w32(GENERIC_DESC, 0x80 | 17);
  wrel(GENERIC_DESC + 4n, MOD_DESC);
  wrel(GENERIC_DESC + 8n, STR_GENERIC);
  wrel(GENERIC_DESC + 12n, FN_GENERIC_ACC);
  // Generic context header @ +28 (16B): instCache, defaultPattern, numParams=1, numReq=0, numKeyArgs=1, flags=0
  wi32(GENERIC_DESC + 28n, 0);
  wi32(GENERIC_DESC + 32n, 0);
  dv.setUint16(off(GENERIC_DESC + 36n), 1, true); // numParams
  dv.setUint16(off(GENERIC_DESC + 38n), 0, true); // numRequirements
  dv.setUint16(off(GENERIC_DESC + 40n), 1, true); // numKeyArguments
  dv.setUint16(off(GENERIC_DESC + 42n), 0, true); // flags
  mem[off(GENERIC_DESC + 44n)] = 0x80;            // param 0: type param with key arg

  // Measurable ProtocolDescriptor (kind = 3) with 2 requirements
  const PROTO_DESC = DATA_VM + 0x0700n;
  w32(PROTO_DESC, 3);
  wrel(PROTO_DESC + 4n, MOD_DESC);
  wrel(PROTO_DESC + 8n, STR_PROTO);
  w32(PROTO_DESC + 12n, 0); // numRequirementsInSignature
  w32(PROTO_DESC + 16n, 2); // numRequirements
  wi32(PROTO_DESC + 20n, 0);
  // req 0 @ +24: kind=1 (method), defaultImplementation = FN_PROTO_DEFAULT0
  w32(PROTO_DESC + 24n, 1);
  wrel(PROTO_DESC + 28n, FN_PROTO_DEFAULT0);
  // req 1 @ +32: kind=3 (getter), no default
  w32(PROTO_DESC + 32n, 3);
  wi32(PROTO_DESC + 36n, 0);

  // WitnessTable for Metric : Measurable
  const WIT_TABLE = DATA_VM + 0x0800n;
  const CONF_DESC = DATA_VM + 0x0840n;
  w64(WIT_TABLE, CONF_DESC);
  w64(WIT_TABLE + 8n, FN_WIT_THUNK0);
  w64(WIT_TABLE + 16n, FN_WIT_THUNK1);

  // ConformanceDescriptor 0 (concrete witness table)
  wrel(CONF_DESC + 0n, PROTO_DESC);
  wrel(CONF_DESC + 4n, STRUCT_DESC);
  wrel(CONF_DESC + 8n, WIT_TABLE);
  w32(CONF_DESC + 12n, 0);

  // ConformanceDescriptor 1 (resilient witness entry for Box : Measurable)
  const CONF_RESILIENT = DATA_VM + 0x0880n;
  wrel(CONF_RESILIENT + 0n, PROTO_DESC);
  wrel(CONF_RESILIENT + 4n, GENERIC_DESC);
  wi32(CONF_RESILIENT + 8n, 0);
  w32(CONF_RESILIENT + 12n, 1 << 16); // HasResilientWitnesses
  // TargetResilientWitnessesHeader @ +16: count=1
  w32(CONF_RESILIENT + 16n, 1);
  // TargetResilientWitness @ +20: requirement = PROTO_DESC+24, impl = FN_RESILIENT_WIT
  wrel(CONF_RESILIENT + 20n, PROTO_DESC + 24n);
  wrel(CONF_RESILIENT + 24n, FN_RESILIENT_WIT);

  // Sections: __swift5_types (4 entries), __swift5_protos (1 entry), __swift5_proto (2 entries)
  const SEC_TYPES = DATA_VM + 0x1000n;
  wrel(SEC_TYPES + 0n, BASE_DESC);
  wrel(SEC_TYPES + 4n, SUB_DESC);
  wrel(SEC_TYPES + 8n, STRUCT_DESC);
  wrel(SEC_TYPES + 12n, GENERIC_DESC);

  const SEC_PROTOS = DATA_VM + 0x1100n;
  wrel(SEC_PROTOS, PROTO_DESC);

  const SEC_CONF = DATA_VM + 0x1200n;
  wrel(SEC_CONF + 0n, CONF_DESC);
  wrel(SEC_CONF + 4n, CONF_RESILIENT);

  const regions = [
    { section: '__text', vmAddr: TEXT_VM, size: TEXT_SIZE, fileOffset: TEXT_VM - IMAGE_BASE, exec: true, zerofill: false },
    { section: '__const', vmAddr: DATA_VM, size: DATA_SIZE, fileOffset: DATA_VM - IMAGE_BASE, exec: false, zerofill: false },
    { section: '__swift5_types', vmAddr: SEC_TYPES, size: 16n, fileOffset: SEC_TYPES - IMAGE_BASE, exec: false, zerofill: false },
    { section: '__swift5_protos', vmAddr: SEC_PROTOS, size: 4n, fileOffset: SEC_PROTOS - IMAGE_BASE, exec: false, zerofill: false },
    { section: '__swift5_proto', vmAddr: SEC_CONF, size: 8n, fileOffset: SEC_CONF - IMAGE_BASE, exec: false, zerofill: false },
  ];

  const read = async (addr, len, allowShort = false) => {
    const start = Number(BigInt(addr) - IMAGE_BASE);
    if (start < 0 || start >= mem.length) return null;
    const avail = mem.length - start;
    if (!allowShort && avail < len) return null;
    return mem.subarray(start, start + Math.min(len, avail));
  };

  return {
    IMAGE_BASE, TEXT_VM, TEXT_SIZE, mem, regions, read,
    addrs: {
      FN_BASE_ACC, FN_BASE_COMP, FN_BASE_DESTROY, FN_BASE_IVAR_DESTROY,
      FN_BASE_INIT, FN_BASE_METHOD1, FN_BASE_ASYNC2,
      FN_SUB_ACC, FN_SUB_COMP, FN_SUB_VTABLE0, FN_SUB_OVERRIDE1,
      FN_STRUCT_ACC, FN_PROTO_DEFAULT0,
      FN_WIT_THUNK0, FN_WIT_TARGET0, FN_WIT_THUNK1, FN_WIT_TARGET1,
      FN_RESILIENT_WIT, FN_GENERIC_ACC,
    },
  };
}

test('Swift 5 ABI: parent chain, SingletonMetadataInitialization, ResilientSuperclass, AsyncFunctionPointer, Overrides, ResilientWitnesses, and Generic struct', async () => {
  const img = buildSyntheticSwiftImage();
  const execRanges = [{ start: img.TEXT_VM, end: img.TEXT_VM + img.TEXT_SIZE, exec: true }];
  const model = await buildSwiftMetadataModel(img.read, img.regions, {
    budget: 256,
    architecture: 'arm64',
    resolvePointer: async (raw) => raw,
    execRanges,
  });

  assert.equal(model.types.length, 4);
  const byName = new Map(model.types.map((t) => [t.name, t]));

  const base = byName.get('BaseNode');
  assert.equal(base.moduleName, 'DemoMod');
  assert.equal(base.qualifiedName, 'DemoMod.BaseNode');
  assert.equal(base.completionFunction, img.addrs.FN_BASE_COMP);
  assert.equal(base.destroy, img.addrs.FN_BASE_DESTROY);
  assert.equal(base.ivarDestroyer, img.addrs.FN_BASE_IVAR_DESTROY);
  assert.equal(base.vtable.length, 3);
  assert.equal(base.vtable[0].impl, img.addrs.FN_BASE_INIT);
  assert.equal(base.vtable[1].impl, img.addrs.FN_BASE_METHOD1);
  assert.equal(base.vtable[2].async, true);
  assert.equal(base.vtable[2].impl, img.addrs.FN_BASE_ASYNC2);

  const sub = byName.get('DerivedNode');
  assert.equal(sub.qualifiedName, 'DemoMod.DerivedNode');
  assert.equal(sub.completionFunction, img.addrs.FN_SUB_COMP);
  assert.equal(sub.vtable.length, 1);
  assert.equal(sub.vtable[0].impl, img.addrs.FN_SUB_VTABLE0);
  assert.equal(sub.overrides.length, 1);
  assert.equal(sub.overrides[0].baseClassName, 'DemoMod.BaseNode');
  assert.equal(sub.overrides[0].baseMethodSlot, 1);
  assert.equal(sub.overrides[0].impl, img.addrs.FN_SUB_OVERRIDE1);

  const generic = byName.get('Box');
  assert.equal(generic.generic, true);
  assert.equal(generic.genericContext?.complete, true);
  assert.equal(generic.qualifiedName, 'DemoMod.Box');

  assert.equal(model.conformances.length, 2);
  assert.equal(model.conformances[1].resilientWitnesses, true);
  assert.equal(model.conformances[1].resilientWitnessEntries.length, 1);
  assert.equal(model.conformances[1].resilientWitnessEntries[0].requirementSlot, 0);
  assert.equal(model.conformances[1].resilientWitnessEntries[0].impl, img.addrs.FN_RESILIENT_WIT);

  // Default (includeSyntheticSlotNames: false) must emit ONLY confirmed non-synthetic names
  const defaultSymbols = await extractSwiftSymbolNames(model, { execRanges, read: img.read });
  for (const s of defaultSymbols) {
    assert.ok(!/\.(method|getter|setter|modify|override|default)_\d+/.test(s.name), `unexpected synthetic slot name by default: ${s.name}`);
  }
  const symbols = await extractSwiftSymbolNames(model, { execRanges, read: img.read, includeSyntheticSlotNames: true });
  const nameByAddr = new Map(symbols.map((s) => [s.addr.toString(), s.name]));

  // All emitted VAs are inside execRanges and 4-byte aligned, and use dot notation (no ::)
  for (const s of symbols) {
    assert.ok(s.addr >= img.TEXT_VM && s.addr < img.TEXT_VM + img.TEXT_SIZE);
    assert.equal(s.addr & 3n, 0n);
    assert.ok(!s.name.includes('::'), `unexpected C++ separator in ${s.name}`);
  }

  assert.equal(nameByAddr.get(img.addrs.FN_BASE_ACC.toString()), 'type metadata accessor for DemoMod.BaseNode');
  assert.equal(nameByAddr.get(img.addrs.FN_BASE_COMP.toString()), 'type metadata completion function for DemoMod.BaseNode');
  assert.equal(nameByAddr.get(img.addrs.FN_BASE_DESTROY.toString()), 'DemoMod.BaseNode.__deallocating_deinit');
  assert.equal(nameByAddr.get(img.addrs.FN_BASE_IVAR_DESTROY.toString()), 'DemoMod.BaseNode.__ivar_destroyer');
  assert.equal(nameByAddr.get(img.addrs.FN_BASE_INIT.toString()), 'DemoMod.BaseNode.__allocating_init');
  assert.equal(nameByAddr.get(img.addrs.FN_BASE_METHOD1.toString()), 'DemoMod.BaseNode.method_1');
  assert.equal(nameByAddr.get(img.addrs.FN_BASE_ASYNC2.toString()), 'DemoMod.BaseNode.method_2_async');

  assert.equal(nameByAddr.get(img.addrs.FN_SUB_VTABLE0.toString()), 'DemoMod.DerivedNode.method_0');
  assert.equal(nameByAddr.get(img.addrs.FN_SUB_OVERRIDE1.toString()), 'DemoMod.DerivedNode.method_1');

  assert.equal(nameByAddr.get(img.addrs.FN_PROTO_DEFAULT0.toString()), 'DemoMod.Measurable.default_method_0');
  assert.equal(nameByAddr.get(img.addrs.FN_WIT_TARGET0.toString()), 'DemoMod.Metric.Measurable_method_0');
  assert.equal(nameByAddr.get(img.addrs.FN_WIT_THUNK0.toString()), 'DemoMod.Metric.Measurable_method_0_thunk');
  assert.equal(nameByAddr.get(img.addrs.FN_WIT_TARGET1.toString()), 'DemoMod.Metric.Measurable_getter_1');
  assert.equal(nameByAddr.get(img.addrs.FN_WIT_THUNK1.toString()), 'DemoMod.Metric.Measurable_getter_1_thunk');
  assert.equal(nameByAddr.get(img.addrs.FN_RESILIENT_WIT.toString()), 'DemoMod.Box.Measurable_method_0');
  assert.equal(nameByAddr.get(img.addrs.FN_GENERIC_ACC.toString()), 'type metadata accessor for DemoMod.Box');
});

test('worker-legacy: sanitizeStubPointer arm64e auth rebases + swiftReflectionFunctionStarts + analyzeSlice integration', async () => {
  const img = buildSyntheticSwiftImage();
  const context = vm.createContext({
    console, performance, URL, URLSearchParams, TextDecoder, TextEncoder, Blob,
    Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array, Int32Array,
    BigUint64Array, BigInt64Array, DataView, ArrayBuffer,
    BigInt, Map, Set, WeakMap, WeakSet, Promise, Object, Array, Math, Number,
    String, Boolean, RegExp, Error, TypeError, RangeError, JSON, Date,
    setTimeout, clearTimeout,
    WebAssembly,
    process,
    __HEX_SWIFT_RESOLVERS__: { buildSwiftMetadataModel, extractSwiftSymbolNames },
  });
  context.self = context;
  context.globalThis = context;
  context.location = { href: url.pathToFileURL(path.join(root, 'js/worker-legacy.js')).href };
  context.self.postMessage = () => {};
  context.importScripts = () => {};
  for (const file of ['js/macho.js', 'js/words.js', 'js/worker-budget.js', 'js/objc-stub-recovery.js', 'js/address-provenance.js', 'js/worker-legacy.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
  }

  // 1. sanitizeStubPointer arm64e authenticated rebases
  const arm64eAuthRebase = 0x8000000000004120n; // bit 63=1 (auth), bit 62=0 (rebase), offset=0x4120
  const arm64eAuthBind = 0xc000000000000005n;   // bit 63=1, bit 62=1 (bind)
  assert.equal(context.sanitizeStubPointer(arm64eAuthRebase, img.IMAGE_BASE, 7), img.IMAGE_BASE + 0x4120n);
  assert.equal(context.sanitizeStubPointer(arm64eAuthRebase, img.IMAGE_BASE, null), img.IMAGE_BASE + 0x4120n);
  assert.equal(context.sanitizeStubPointer(arm64eAuthBind, img.IMAGE_BASE, 7), null);
  assert.equal(context.sanitizeStubPointer(arm64eAuthRebase, img.IMAGE_BASE, 6), null); // DYLD_CHAINED_PTR_64_OFFSET bind

  // 2. swiftReflectionFunctionStarts & analyzeSlice
  context.__mem = img.mem;
  context.__regions = img.regions;
  context.__lo = img.TEXT_VM;
  context.__hi = img.TEXT_VM + img.TEXT_SIZE;
  context.__base = img.IMAGE_BASE;

  const res = await vm.runInContext(`(async () => {
    readRange = async (off, len) => {
      const o = Number(off);
      if (o < 0 || o >= __mem.length) return new Uint8Array(0);
      return __mem.subarray(o, Math.min(__mem.length, o + Number(len)));
    };
    const slice = {
      offset: 0n,
      size: BigInt(__mem.length),
      regions: __regions,
      info: { is64: true, isArm64: true, architecture: 'arm64e', textVM: __base, pointerFormat: 7 },
    };
    slices = [slice];
    const starts = await swiftReflectionFunctionStarts(slice, __lo, __hi, null);
    const analyzed = await analyzeSlice({ sliceIndex: 0, id: 1, epoch: 0 });
    return {
      starts: Array.from(starts),
      addrs: Array.from(analyzed.addrs),
      names: analyzed.names,
      nameProvenance: analyzed.nameProvenance,
    };
  })()`, context);

  const startSet = new Set(res.starts.map((a) => a.toString()));
  assert.ok(startSet.has(img.addrs.FN_BASE_ACC.toString()), 'missing base metadata accessor');
  assert.ok(startSet.has(img.addrs.FN_BASE_COMP.toString()), 'missing base completion function');
  assert.ok(startSet.has(img.addrs.FN_BASE_INIT.toString()), 'missing base vtable init past singleton init');
  assert.ok(startSet.has(img.addrs.FN_BASE_METHOD1.toString()), 'missing base vtable method1');
  assert.ok(startSet.has(img.addrs.FN_SUB_VTABLE0.toString()), 'missing sub vtable method past resilientSuperclass + singleton init');
  assert.ok(startSet.has(img.addrs.FN_SUB_OVERRIDE1.toString()), 'missing sub override method');

  assert.equal(res.addrs.length, res.names.length);
  assert.equal(res.addrs.length, res.nameProvenance.length);
  const idxMap = new Map(res.addrs.map((a, i) => [a.toString(), i]));
  const baseAccIdx = idxMap.get(img.addrs.FN_BASE_ACC.toString());
  assert.notEqual(baseAccIdx, undefined, 'analyzeSlice should recover Swift metadata accessor');
  assert.equal(res.names[baseAccIdx], 'type metadata accessor for DemoMod.BaseNode');
  assert.deepEqual({ ...res.nameProvenance[baseAccIdx] }, { source: 'swift-metadata', confidence: 0.9, confirmed: true });

  const baseCompIdx = idxMap.get(img.addrs.FN_BASE_COMP.toString());
  assert.notEqual(baseCompIdx, undefined, 'analyzeSlice should recover Swift completion function');
  assert.equal(res.names[baseCompIdx], 'type metadata completion function for DemoMod.BaseNode');

  const baseInitIdx = idxMap.get(img.addrs.FN_BASE_INIT.toString());
  assert.notEqual(baseInitIdx, undefined, 'analyzeSlice should recover Swift allocating init');
  assert.equal(res.names[baseInitIdx], 'DemoMod.BaseNode.__allocating_init');

  // Synthetic slot names must NOT be emitted by default
  const baseMethodIdx = idxMap.get(img.addrs.FN_BASE_METHOD1.toString());
  assert.ok(baseMethodIdx === undefined || res.names[baseMethodIdx] !== 'DemoMod.BaseNode.method_1');
  const subOverrideIdx = idxMap.get(img.addrs.FN_SUB_OVERRIDE1.toString());
  assert.ok(subOverrideIdx === undefined || res.names[subOverrideIdx] !== 'DemoMod.DerivedNode.method_1');
});
