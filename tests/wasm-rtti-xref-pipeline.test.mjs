import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { linkWasmStructuralHints } from '../js/analysis/wasm-xref-linker.js';
import { runWasmStructuralAnalysis } from '../js/analysis/wasm-suite.js';
import { slotReader } from '../js/analysis/cxx/auto-rtti-wasm.js';
import { autoAnalyze } from '../js/auto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const XREF_LINKER_PATH = path.resolve(__dirname, '../js/analysis/wasm-xref-linker.js');

// Build a synthetic Mach-O-like image with:
//   - __TEXT.__text   @ 0x100004000 (4 functions: Base::v0, Base::v1, Derived::v2, helper)
//   - __TEXT.__cstring @ 0x100008000 (Itanium _ZTS names)
//   - __DATA_CONST.__const @ 0x10000c000 (typeinfo + vtables with absolute pointers)
function buildSyntheticCppImage() {
  const imageBase = 0x100000000n;
  const textVa = 0x100004000n;
  const textSize = 0x1000;
  const textOff = 0x1000;

  const cstrVa = 0x100008000n;
  const cstrSize = 0x400;
  const cstrOff = 0x2000;

  const dataVa = 0x10000c000n;
  const dataSize = 0x400;
  const dataOff = 0x3000;

  const totalSize = 0x4000;
  const bytes = new Uint8Array(totalSize);
  const dv = new DataView(bytes.buffer);
  const enc = new TextEncoder();

  // ARM64 RMW sequence inside Derived::v2 (fn2 at textVa + 0x80):
  //   LDR W9, [X0, #0x18]  -> 0xB9401809
  //   ADD W9, W9, #1       -> 0x11000529
  //   STR W9, [X0, #0x18]  -> 0xB9001809
  //   RET                  -> 0xD65F03C0
  const writeU32 = (off, val) => dv.setUint32(off, val >>> 0, true);
  // fn0 @ +0x00, fn1 @ +0x40, fn2 @ +0x80, helper @ +0xc0
  writeU32(textOff + 0x00, 0xD65F03C0);
  writeU32(textOff + 0x40, 0xD65F03C0);
  writeU32(textOff + 0x80, 0xB9401809);
  writeU32(textOff + 0x84, 0x11000529);
  writeU32(textOff + 0x88, 0xB9001809);
  writeU32(textOff + 0x8c, 0xD65F03C0);
  writeU32(textOff + 0xc0, 0xD65F03C0);

  // _ZTS strings
  const ztsBase = 'N4Game6System4Coin4BaseE';
  const ztsDerived = 'N4Game6System4Coin6WalletE';
  const ztsBaseOff = 0x10;
  const ztsDerivedOff = 0x60;
  bytes.set(enc.encode(ztsBase), cstrOff + ztsBaseOff);
  bytes.set(enc.encode(ztsDerived), cstrOff + ztsDerivedOff);

  const ztsBaseVa = cstrVa + BigInt(ztsBaseOff);
  const ztsDerivedVa = cstrVa + BigInt(ztsDerivedOff);

  // typeinfo for Base @ dataVa + 0x20 (__class_type_info: vptr=bind, name=ztsBaseVa)
  const tiBaseOff = 0x20;
  const tiBaseVa = dataVa + BigInt(tiBaseOff);
  dv.setBigUint64(dataOff + tiBaseOff + 0, 0x8000000000000001n, true); // chained bind
  dv.setBigUint64(dataOff + tiBaseOff + 8, ztsBaseVa, true);

  // typeinfo for Derived @ dataVa + 0x60 (__si_class_type_info: vptr=bind, name=ztsDerivedVa, base=tiBaseVa)
  const tiDerivedOff = 0x60;
  const tiDerivedVa = dataVa + BigInt(tiDerivedOff);
  dv.setBigUint64(dataOff + tiDerivedOff + 0, 0x8000000000000002n, true);
  dv.setBigUint64(dataOff + tiDerivedOff + 8, ztsDerivedVa, true);
  dv.setBigUint64(dataOff + tiDerivedOff + 16, tiBaseVa, true);

  const fn0 = textVa + 0x00n;
  const fn1 = textVa + 0x40n;
  const fn2 = textVa + 0x80n;
  const fnHelper = textVa + 0xc0n;

  // Base vtable @ dataVa + 0x100 (offsetToTop=0, rtti=tiBaseVa, slots=[fn0, fn1, fn0])
  const vtBaseOff = 0x100;
  dv.setBigInt64(dataOff + vtBaseOff - 16, 0n, true);
  dv.setBigUint64(dataOff + vtBaseOff - 8, tiBaseVa, true);
  dv.setBigUint64(dataOff + vtBaseOff + 0, fn0, true);
  dv.setBigUint64(dataOff + vtBaseOff + 8, fn1, true);
  dv.setBigUint64(dataOff + vtBaseOff + 16, fn0, true);

  // Derived vtable @ dataVa + 0x160 (offsetToTop=0, rtti=tiDerivedVa, slots=[fn0, fn1, fn2])
  const vtDerivedOff = 0x160;
  dv.setBigInt64(dataOff + vtDerivedOff - 16, 0n, true);
  dv.setBigUint64(dataOff + vtDerivedOff - 8, tiDerivedVa, true);
  dv.setBigUint64(dataOff + vtDerivedOff + 0, fn0, true);
  dv.setBigUint64(dataOff + vtDerivedOff + 8, fn1, true);
  dv.setBigUint64(dataOff + vtDerivedOff + 16, fn2, true);

  const image = {
    imageBase,
    bytes,
    sections: [
      { segment: '__TEXT', name: '__text', address: textVa, size: textSize, fileOffset: textOff, fileSize: textSize },
      { segment: '__TEXT', name: '__cstring', address: cstrVa, size: cstrSize, fileOffset: cstrOff, fileSize: cstrSize },
      { segment: '__DATA_CONST', name: '__const', address: dataVa, size: dataSize, fileOffset: dataOff, fileSize: dataSize },
    ],
  };

  const functions = [
    { start: fn0, end: fn1, name: null },
    { start: fn1, end: fn2, name: null },
    { start: fn2, end: fnHelper, name: null },
    { start: fnHelper, end: textVa + 0x100n, name: null },
  ];

  return {
    image,
    imageBase,
    textVa,
    textLo: textVa,
    textHi: textVa + BigInt(textSize),
    codeBytes: bytes.subarray(textOff, textOff + textSize),
    dataBytes: bytes.subarray(dataOff, dataOff + dataSize),
    dataVa,
    functions,
    addrs: { fn0, fn1, fn2, fnHelper },
  };
}

test('1. wasm-xref-linker.js strictly imports ONLY from ./arm64-insn-bits.js', () => {
  const src = fs.readFileSync(XREF_LINKER_PATH, 'utf8');
  const importMatches = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)];
  assert.equal(importMatches.length, 1, 'wasm-xref-linker.js must have exactly 1 import statement');
  assert.equal(importMatches[0][1], './arm64-insn-bits.js');
  assert.equal(/\bimport\s*\(/.test(src), false, 'wasm-xref-linker.js must not use dynamic import()');
});

test('2. linkWasmStructuralHints preserves exact legacy shape when cxxRtti is omitted', () => {
  const functions = [
    { start: 0x1000n, end: 0x1040n, name: 'sub_1000' },
    { start: 0x1040n, end: 0x1080n, name: 'sub_1040' },
  ];
  const vtables = {
    vtables: [
      { vtableOff: 0x20, va: 0x20020n, firstFnVa: 0x1000n, entryCount: 3, hasRtti: true, encoding: 'absolute' },
    ],
  };

  const res = linkWasmStructuralHints({ functions, vtables });
  assert.equal('cxxMethodLinks' in res.stats, false);
  const entry = res.byFunction['0x1000'];
  assert.ok(entry);
  assert.equal('cxxClass' in entry, false);
  assert.deepEqual(entry.tags, ['vtable_member']);
  assert.equal(res.byFunction['0x1040'], undefined);
});

test('3. linkWasmStructuralHints links all cxxRtti slots with cxxClass metadata and cxx_method tag', () => {
  const functions = [
    { start: 0x1000n, end: 0x1040n, name: null },
    { start: 0x1040n, end: 0x1080n, name: null },
    { start: 0x1080n, end: 0x10c0n, name: null },
  ];
  const cxxRtti = {
    classes: [
      { className: 'Game::Wallet', rttiVa: 0x20060n, baseClassNames: ['Game::Base'] },
    ],
    byRttiVa: new Map([
      [0x20060n, { className: 'Game::Wallet', rttiVa: 0x20060n, baseClassNames: ['Game::Base'] }],
    ]),
    byFunction: new Map([
      [0x1000n, { fnVa: 0x1000n, primaryOwner: 'Game::Base', primaryRttiVa: 0x20020n, slotIndex: 0, isShared: false, sharedOwners: [] }],
      [0x1040n, { fnVa: 0x1040n, primaryOwner: 'Game::Wallet', primaryRttiVa: 0x20060n, slotIndex: 1, isShared: false, sharedOwners: [] }],
      [0x1080n, { fnVa: 0x1080n, primaryOwner: null, primaryRttiVa: null, slotIndex: 2, isShared: true, sharedOwners: ['Game::A', 'Game::B'] }],
    ]),
  };

  const res = linkWasmStructuralHints({ functions, cxxRtti });
  assert.equal(res.stats.cxxMethodLinks, 3);
  assert.equal(res.stats.functionsLinked, 3);

  const e1 = res.byFunction['0x1040'];
  assert.ok(e1);
  assert.deepEqual(e1.cxxClass, {
    primaryOwner: 'Game::Wallet',
    slotIndex: 1,
    isShared: false,
    sharedOwners: [],
    baseClassNames: ['Game::Base'],
  });
  assert.ok(e1.tags.includes('vtable_member'));
  assert.ok(e1.tags.includes('cxx_method'));

  const e2 = res.byFunction['0x1080'];
  assert.ok(e2);
  assert.equal(e2.cxxClass.primaryOwner, null);
  assert.equal(e2.cxxClass.isShared, true);
  assert.deepEqual(e2.cxxClass.sharedOwners, ['Game::A', 'Game::B']);
});

test('4. runWasmStructuralAnalysis orchestrates RTTI, unifiedMetadata, xrefLinks, callgraph edges, virtualTree, semanticNames, and classFields', () => {
  const syn = buildSyntheticCppImage();
  const { fn0, fn1, fn2, fnHelper } = syn.addrs;

  // Callgraph: fn2 (Wallet) -> fnHelper (unclassified helper)
  const callgraph = {
    numNodes: 4,
    nodes: [fn0, fn1, fn2, fnHelper],
    edgeSrc: Uint32Array.from([2]),
    edgeDst: Uint32Array.from([3]),
  };

  const stringsByFunc = new Map([
    [fn2, ['coin_balance_updated', 'wallet_add_coins']],
  ]);
  const apisByFunc = new Map([
    [fn2, ['CC_SHA256']],
  ]);

  const out = runWasmStructuralAnalysis({
    codeBytes: syn.codeBytes,
    image: syn.image,
    dataSections: [
      { name: '__DATA_CONST.__const', bytes: syn.dataBytes, va: syn.dataVa },
    ],
    imageBase: syn.imageBase,
    textVa: syn.textVa,
    textLo: syn.textLo,
    textHi: syn.textHi,
    functions: syn.functions,
    callgraph,
    stringsByFunc,
    apisByFunc,
    arch: 'arm64',
  });

  // Callgraph preserves edgeSrc / edgeDst for downstream Tier 3 & callerOwners
  assert.ok(out.callgraph);
  assert.ok(out.callgraph.edgeSrc instanceof Uint32Array);
  assert.ok(out.callgraph.edgeDst instanceof Uint32Array);
  assert.equal(out.callgraph.edgeSrc.length, 1);

  // T1: RTTI resolution
  assert.ok(out.cxxRtti, 'cxxRtti must be populated');
  assert.equal(out.cxxRtti.byFunction.get(fn0)?.primaryOwner, 'Game::System::Coin::Base');
  assert.equal(out.cxxRtti.byFunction.get(fn2)?.primaryOwner, 'Game::System::Coin::Wallet');
  assert.equal(out.cxxRtti.byFunction.get(fn2)?.slotIndex, 2);

  // T9: Unified metadata
  assert.ok(out.unifiedMetadata);
  assert.ok(out.unifiedMetadata.stats.cppClasses >= 2);

  // T2: xrefLinks full-slot binding
  assert.ok(out.xrefLinks);
  assert.equal(out.xrefLinks.byFunction[`0x${fn2.toString(16)}`]?.cxxClass?.primaryOwner, 'Game::System::Coin::Wallet');
  assert.ok(out.xrefLinks.byFunction[`0x${fn2.toString(16)}`]?.tags.includes('cxx_method'));

  // T3: Virtual folder tree (Tier 1 + Tier 3 callgraph propagation)
  assert.ok(out.virtualTree);
  assert.ok(out.virtualTree.functionToFolderId.has(fn2));
  const helperFolderId = out.virtualTree.functionToFolderId.get(fnHelper);
  assert.ok(helperFolderId, 'fnHelper should be placed in virtualTree');
  const helperNode = out.virtualTree.nodes.get(helperFolderId);
  assert.equal(helperNode?.kind, 'helpers', 'fnHelper called only by Wallet should propagate to helpers folder');

  // T4: Semantic names
  assert.ok(out.semanticNames);
  const fn2Card = out.semanticNames.byFunction.get(fn2);
  assert.ok(fn2Card);
  assert.equal(fn2Card.ownerClass, 'Game::System::Coin::Wallet');
  assert.equal(fn2Card.naming.confidence, 'high');

  // T8: Class fields from RMW hit at offset 0x18 inside fn2
  assert.ok(out.classFields);
  const walletLayout = out.classFields.layouts.get('Game::System::Coin::Wallet');
  assert.ok(walletLayout, 'Wallet field layout must be aggregated from ARM64 RMW hit');
  assert.ok(walletLayout.fields.some((f) => f.offset === 0x18));
});

test('REG-AUTO-FIELD-FAIL: direct structural analysis propagates an unavailable class-field engine', async () => {
  const { autoStructure } = await import('../js/analysis/auto-structure-wasm.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  const { autoXref } = await import('../js/analysis/auto-xref-wasm.js');
  const { autoObjc } = await import('../js/analysis/auto-objc-wasm.js');
  const syn = buildSyntheticCppImage();
  const opts = {
    ...syn, arch: 'arm64', autoWasm: true, autoTree, autoStructure, autoXref, autoObjc,
    dataSections: [{ name: '__DATA_CONST.__const', bytes: syn.dataBytes, va: syn.dataVa }],
  };
  assert.ok(runWasmStructuralAnalysis(opts).classFields);
  assert.throws(() => runWasmStructuralAnalysis({
    ...opts, autoStructure: { ...autoStructure, aggregate: null },
  }), { code: 'AUTO_WASM_REQUIRED' });
});

test('5. runWasmStructuralAnalysis fails closed on empty or malformed inputs', () => {
  const empty = runWasmStructuralAnalysis({});
  assert.equal(empty.cxxRtti, null);
  assert.equal(empty.unifiedMetadata, null);
  assert.equal(empty.virtualTree, null);
  assert.equal(empty.semanticNames, null);
  assert.equal(empty.classFields, null);
});

test('6. autoAnalyze runs WASM/RTTI analysis before rankCandidates and feeds classOwners into goal ranking', async () => {
  const syn = buildSyntheticCppImage();
  const { fn0, fn1, fn2, fnHelper } = syn.addrs;
  const funcs = BigUint64Array.from([fn0, fn1, fn2, fnHelper]);

  const symbols = {
    funcs,
    functionCount: funcs.length,
    addrs: BigUint64Array.from([]),
    names: [],
    nameAt: () => null,
    functionList: () => syn.functions.map((f) => ({ addr: f.start, end: f.end, name: null })),
  };

  const program = {
    architecture: 'arm64',
    functionsReferencing: () => [],
    functionRange: (va) => syn.functions.find((f) => va >= f.start && va < f.end) || null,
    calleesOf: () => [],
    callersOf: () => [],
    callCountOf: () => 0,
    statsOf: () => ({ total: 4, numeric: 1, store: 1, cmp: 0, covered: true }),
  };

  const report = await autoAnalyze({
    strings: [],
    program,
    symbols,
    image: syn.image,
    codeBytes: syn.codeBytes,
    region: { vmAddr: syn.textVa, size: 0x1000n, bytes: syn.codeBytes },
    deepLimit: 0,
    pinpointBudget: 0,
  });

  assert.ok(report.wasmAnalysis, 'report.wasmAnalysis must be populated');
  assert.ok(report.wasmAnalysis.cxxRtti, 'report.wasmAnalysis.cxxRtti must be populated');

  // Currency/coin goal should rank fn2 (Game::System::Coin::Wallet) via REASON.CLASS_OWNER
  // even with zero strings and zero symbols!
  const coinGoal = report.goals.find((g) => g.goal.id === 'currency' || g.candidates.some((c) => c.addr === fn2));
  assert.ok(coinGoal, 'a goal should match restored C++ class Game::System::Coin::Wallet');
  const walletCandidate = coinGoal.candidates.find((c) => c.addr === fn2 || c.addr === fn0);
  assert.ok(walletCandidate, 'restored C++ class method must appear in ranked candidates');
  assert.ok(
    walletCandidate.reasons.some((r) => r.code === 'class-owner'),
    'ranked candidate must carry class-owner reason from pre-rank RTTI analysis',
  );
});

test('7. autoAnalyze respects cancellation before WASM/RTTI phase', async () => {
  const syn = buildSyntheticCppImage();
  let calls = 0;
  const report = await autoAnalyze({
    strings: [],
    image: syn.image,
    codeBytes: syn.codeBytes,
    region: { vmAddr: syn.textVa, size: 0x1000n, bytes: syn.codeBytes },
    isCancelled: () => ++calls >= 1,
    deepLimit: 0,
    pinpointBudget: 0,
  });

  assert.ok(report.notes.includes('cancelled'));
  assert.equal(report.wasmAnalysis, null);
});

test('REG-RTTI-FIRST-BOUNDARY: snapshot only through the first header beyond guaranteed slots', () => {
  const image = 0x100000000n, table = image + 0x3000n;
  const section = { dv: new DataView(new ArrayBuffer(64)) };
  for (const fast of [false, true]) {
    for (let i = 0; i < 8; ++i)
      section.dv.setBigUint64(8 * i, (fast ? 0n : image) + 0x1000n + BigInt(i * 4), true);
    const reads = [];
    const headers = { has(va) {
      const index = Number(BigInt(va) - table) / 8;
      reads.push(index);
      return index === 0 || index === 2 || index === 5;
    } };
    const read = slotReader([], headers, new Set(), headers, new Set(), image,
      image + 0x1000n, image + 0x2000n, null, false, 1024);
    const slots = read(section, 0, 64, table, 1, 8, fast ? 'chained_offset' : 'absolute', fast);
    assert.equal(slots.length, 8);
    assert.deepEqual(reads, fast ? [1, 2] : [1, 1, 2]);
    assert.equal(slots[6], 1);
  }
});

test('REG-RTTI-RANGE-PLAN: nested ranges respect both scan limits and retain sorted source indices', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const { resolveVtableRefOwners } = await import('../js/analysis/cxx/vtable-ref-resolver.js');
  const { getWasmCallCount } = await import('../js/core/wasm-telemetry.js');
  const engine = getHexEngineExports(), size = 32 * 4;
  const ptr = engine.hex_engine_scratch_alloc(size);
  const length = 256 * 1024, textVa = 0x100000000n;
  const functions = [
    { start: textVa + 4096n, end: textVa + 167936n },
    { start: textVa, end: textVa + 163840n },
    { start: textVa + 4096n, end: textVa + 8192n },
    { start: textVa + 8192n, end: textVa + 12288n },
  ];
  try {
    const nums = new Float64Array(engine.memory.buffer, ptr, 12);
    const data = new Uint32Array(engine.memory.buffer, ptr, 32);
    data.fill(0);
    functions.forEach(({ start, end }, i) => {
      nums[3 * i] = Number(start);
      nums[3 * i + 1] = Number(end);
    });
    assert.equal(engine.hex_auto_vtable_ranges(ptr, size - 4, 4, Number(textVa), length, 2), -1);
    assert.equal(engine.hex_auto_vtable_ranges(ptr, size, 4, Number(textVa), length, 2), 0x40000003);
    assert.deepEqual([...data.slice(24, 27)], [1, 0, 3]);
    assert.equal(data[28], 2);
    assert.deepEqual([...data.slice(0, 6)], [0, 163840, 0, 163840, 4096, 8192]);
    assert.deepEqual([...data.slice(6, 14)], [1, 0, 163840, 40960, 3, 4096, 167936, 41984]);
  } finally { engine.hex_engine_scratch_reset(); }
  const codeBytes = new Uint8Array(length), dv = new DataView(codeBytes.buffer);
  dv.setUint32(8192, 0x90000008, true);
  dv.setUint32(8196, 0x91040109, true);
  const cxxRtti = { classes: [{ className: 'Box', vtableVas: [textVa + 8448n] }], byFunction: new Map() };
  const before = getWasmCallCount('auto_vtable_refs');
  const result = resolveVtableRefOwners({ autoWasm: true, textVa, codeBytes, functions, cxxRtti });
  assert.equal(getWasmCallCount('auto_vtable_refs') - before, 2);
  assert.deepEqual([...result.addedByFunction.keys()], [textVa, textVa + 4096n, textVa + 8192n]);
});

test('REG-VTABLE-PAGES: more than 262,144 functions are scanned in pages with one owner each', async () => {
  const { resolveVtableRefOwners } = await import('../js/analysis/cxx/vtable-ref-resolver.js');
  const textVa = 0x100000000n, count = 262144 + 5000, last = count - 1, length = count * 8;
  const functions = Array.from({ length:count }, (_, i) => ({ start:textVa + BigInt(i * 8) }));
  // A second record at the page cut must not split the group of equal starts.
  functions[262143] = { start:functions[262142].start };
  const codeBytes = new Uint8Array(length), dv = new DataView(codeBytes.buffer);
  const table = textVa + 0x2000n, users = [262141, 262142, 262144, last];
  for (const i of users) {
    const pages = Number((table >> 12n) - ((textVa + BigInt(i * 8)) >> 12n)), imm = pages & 0x1fffff;
    dv.setUint32(i * 8, (0x90000008 | (imm & 3) << 29 | (imm >> 2) << 5) >>> 0, true);
    dv.setUint32(i * 8 + 4, 0x91000109, true);
  }
  const cxxRtti = { classes:[{ className:'Box', vtableVas:[table] }], byFunction:new Map() };
  const run = list => resolveVtableRefOwners({ autoWasm:true, textVa, codeBytes, functions:list, cxxRtti });
  const result = run(functions);
  assert.deepEqual([...result.addedByFunction.keys()], users.map(i => functions[i].start));
  assert.equal(result.stats.scannedFunctions, count - 1);
  assert.throws(() => run([functions[1], functions[0], ...functions.slice(2)]), { code:'AUTO_WASM_REQUIRED' });
});

test('REG-VTABLE-PACKED: size hints, known starts and duplicate boundaries survive packed planning', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const engine = getHexEngineExports(), size = 32*5;
  const ptr=engine.hex_engine_scratch_alloc(size), va=0x100000000;
  try {
    const nums=new Float64Array(engine.memory.buffer,ptr,10);
    const flags=new Uint8Array(engine.memory.buffer,ptr+80,5);
    const data=new Uint32Array(engine.memory.buffer,ptr,size/4);
    const run=()=>engine.hex_auto_vtable_ranges(ptr,size,5,va,256,4);
    nums.set([va+40,32,va,0,va+24,0,va+40,0,va+80,va+128]);
    flags.set([2,0,1,0,4]);
    assert.equal(run(),-1);
    flags[4]=0;
    assert.equal(engine.hex_auto_vtable_ranges(ptr,size-4,5,va,256,4),-1);
    assert.equal(run(),0x40000003);
    assert.deepEqual([...data.slice(0,10)],[0,24,40,72,80,128,3,0,128,26]);
  } finally { engine.hex_engine_scratch_reset(); }
});

test('REG-VTABLE-RESIDENT: scan cursor owns split offsets and validates every span',async()=>{
  const {getHexEngineExports}=await import('../js/core/hex-engine-wasm.js');
  const ex=getHexEngineExports(), limit=262144, size=8*37+24+limit*3;
  const ptr=ex.hex_engine_scratch_alloc(size), va=0x100000000n, length=limit+8;
  try {
    const a=new Float64Array(ex.memory.buffer,ptr,2);
    const head=new Uint32Array(ex.memory.buffer,ptr+8,6);
    const code=new Uint32Array(ex.memory.buffer,ptr+8*37+24,limit/4);
    const hits=new Uint32Array(ex.memory.buffer,ptr+8*37+24+limit,2);
    const run=(step=0,bytes=size)=>ex.hex_auto_vtable_refs(ptr,bytes,va,1,2,0x80000000+step,length);
    const init=()=>{
      a.set([Number(va),Number(va)+length]);
      new Uint8Array(ex.memory.buffer,ptr+16,1)[0]=0;
      assert.equal(run(),0);
      new BigUint64Array(ex.memory.buffer,ptr+8*37,2).set([va+BigInt(limit)-4096n+0x120n,va]);
      code.fill(0);
      code[code.length-1]=0x90000008;
    };
    assert.equal(run(0,size-1),-1);
    init();
    assert.deepEqual([...head.slice(0,5)],[1,0,1,0,limit]);
    assert.equal(run(1),0);
    assert.deepEqual([...head.slice(3,5)],[limit,length]);
    code[0]=0x91048100;
    assert.equal(run(1),1);
    assert.deepEqual([...hits],[0,0]);
    assert.equal(head[4],0);
    assert.equal(run(1),-1);
    init(); head[2]=2;
    assert.equal(run(1),-1);
    init(); head[4]=limit+1;
    assert.equal(run(1),-1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-BODY-ACTION: structural analysis connects a bounded method to the RTTI card', async () => {
  const { autoStructure } = await import('../js/analysis/auto-structure-wasm.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  const { autoXref } = await import('../js/analysis/auto-xref-wasm.js');
  const { autoObjc } = await import('../js/analysis/auto-objc-wasm.js');
  const syn = buildSyntheticCppImage();
  const { fn2 } = syn.addrs;
  const body = new DataView(syn.codeBytes.buffer, syn.codeBytes.byteOffset + Number(fn2 - syn.textVa), 16);
  body.setUint32(4, 0x0b010129, true); // add w9, w9, w1
  const opts = {
    ...syn, arch: 'arm64', autoWasm: true, autoTree, autoStructure, autoXref, autoObjc,
    dataSections: [{ name: '__DATA_CONST.__const', bytes: syn.dataBytes, va: syn.dataVa }],
  };
  // A matching prefix within a larger range is insufficient.
  const before = runWasmStructuralAnalysis(opts);
  assert.notEqual(before.semanticNames.byFunction.get(fn2).naming.nameEn, 'addToWalletField_Coin_v2');
  const functions = syn.functions.map(f => f.start === fn2 ? { ...f, end: fn2 + 16n } : f);
  const after = runWasmStructuralAnalysis({ ...opts, functions });
  assert.equal(after.tinyFunctions.byAddress.get(fn2).kind, 'field-add');
  assert.equal(after.semanticNames.byFunction.get(fn2).naming.nameEn, 'addToWalletField_Coin_v2');
});

// REG-CONDITION-FLOW. Addresses below are instruction indices in a
// synthetic program. Neither function names nor strings reach the engine.
function conditionFixture() {
  const syn = buildSyntheticCppImage();
  const { fn2 } = syn.addrs;
  const base = Number(fn2 - syn.textVa);
  const data = new DataView(syn.codeBytes.buffer, syn.codeBytes.byteOffset);
  const write = (i, w) => data.setUint32(base + i*4, w, true);
  const call = (i, j) => write(i, 0x94000000 | ((j-i) & 0x03ffffff));
  const ret = 0xd65f03c0;
  // First callee precedes fn2. All its reachable exits produce a boolean.
  write(-8, 0x7100001f); // cmp w0, #0
  write(-7, 0x1a9f07e0); // cset w0, ne
  write(-6, ret);
  call(0, -8);
  write(1, 0x2a0003e9); // mov w9, w0
  write(2, 0x35000049); // cbnz w9, +2
  call(3, 32);
  call(4, 20);
  write(5, 0x90000008); // adrp x8, page
  write(6, 0x37000040); // tbnz w0, #0, +2
  call(7, 32);
  write(8, ret);
  // The cold path loops back to the compare, the dead return is ignored.
  write(20, 0x34000080); // cbz w0, +4
  write(21, 0x7100001f);
  write(22, 0x1a9f17e0); // cset w0, eq
  write(23, ret);
  write(24, 0x17fffffd); // b -3
  write(25, ret);
  write(32, ret);
  syn.functions = [[-32,-16],[-16,-8],[-8,-5],[0,9],[16,17],[20,26],[32,33]].map(([a,b]) =>
    ({ start: fn2 + BigInt(a*4), end: fn2 + BigInt(b*4) }));
  return { syn, fn2, call, write };
}

test('REG-CONDITION-FLOW: trace direct boolean callees through copied results and an ARM64 control-flow join', async () => {
  const { autoStructure } = await import('../js/analysis/auto-structure-wasm.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  const { autoXref } = await import('../js/analysis/auto-xref-wasm.js');
  const { autoObjc } = await import('../js/analysis/auto-objc-wasm.js');
  const { syn, fn2 } = conditionFixture();
  const out = runWasmStructuralAnalysis({
    ...syn, arch: 'arm64', autoWasm: true, autoTree, autoStructure, autoXref, autoObjc,
    dataSections: [{ name: '__DATA_CONST.__const', bytes: syn.dataBytes, va: syn.dataVa }],
  });
  const card = out.semanticNames.byFunction.get(fn2);
  assert.equal(card.naming.nameEn, 'checkWalletConditions_Coin_v2');
  assert.ok(card.naming.reasons.some(r => r.includes('2個の判定関数') && r.includes('2か所')));
  assert.equal(out.tinyFunctions.byAddress.has(fn2), false);
});

test('REG-CONDITION-FLOW: abstain on ambiguous or disconnected call and return evidence', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  for (const [description, mutate] of [
    ['rewritten alias', f => f.write(1, 0x2a0103e9)],
    ['clobbered return', f => f.write(5, 0x90000000)],
    ['intervening indirect call', f => f.write(5, 0xd63f0100)],
    ['unknown indirect predicate', f => f.write(4, 0xd63f0100)],
    ['target inside function', f => f.call(4, 21)],
    ['reused predicate', f => f.call(4, -8)],
    ['different handler', f => f.call(7, 16)],
    ['opposite direction', f => f.write(6, 0x36000040)],
    ['test unrelated bit', f => f.write(6, 0x37080040)],
    ['unreachable second call', f => f.write(0, 0x14000004)],
    ['alternate non-boolean return', f => f.write(24, 0xd65f03c0)],
    ['jump bypassing cset', f => f.write(24, 0x17ffffff)],
    ['branch outside callee', f => f.write(24, 0x14000002)],
    ['ambiguous extent', f => f.syn.functions[0].end = f.fn2],
    ['missing predicate', f => f.syn.functions.splice(2, 1)],
  ]) {
    const f = conditionFixture();
    mutate(f);
    const { functions, codeBytes, textVa } = f.syn;
    assert.equal(runSteps(conditionFlowSteps(functions, codeBytes, textVa, 'arm64')).size, 0, description);
  }
});

test('REG-CONDITION-FLOW: resolve across batches, release scratch between steps and fail closed', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { syn, fn2 } = conditionFixture();
  const code = new Uint8Array(20000);
  code.set(syn.codeBytes);
  const functions = syn.functions.slice(0, 4);
  // Move the second predicate to a later batch, beyond 4096 short functions.
  const offset = Number(fn2 - syn.textVa);
  const dest = offset + 4200*4;
  code.copyWithin(dest, offset+80, offset+104);
  new DataView(code.buffer).setUint32(offset+16, 0x94000000 + 4196, true);
  for (let i = 0; i < 4096; ++i) {
    const start = fn2 + 4n*BigInt(i+40);
    functions.push({ start, end: start+4n });
  }
  functions.push({ start: syn.textVa+BigInt(dest), end: syn.textVa+BigInt(dest+24) });
  const scan = arch => conditionFlowSteps(functions, code, syn.textVa, arch);
  assert.equal(runSteps(scan('x86_64')).size, 0);
  const cancelled = scan('arm64');
  assert.equal(cancelled.next().done, false);
  cancelled.return();
  assert.deepEqual(runSteps(scan('arm64e')).get(fn2), { kind: 'condition-check', predicates: 2, sites: 2 });
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => runSteps(scan('arm64')), { code: 'AUTO_WASM_REQUIRED' });
  } finally {
    if (old == null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
});

test('REG-CONDITION-FLOW: Clang 18 AArch64 Form::check uses separate width and length predicates', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { buildSemanticNames } = await import('../js/analysis/semantic-namer.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  // clang++ -O2 -fno-optimize-sibling-calls, linked .text. Both helpers
  // are noinline comparisons of member values against different limits.
  // if (tooWide()) report(1); if (tooLong()) report(2); finish();
  const code = Buffer.from(
    'fd7bbea9f30b00f9fd030091f30300aa0f00009460000036200080520a000094' +
    'e00313aa0e00009460000036400080520500009405000094f30b40f9fd7bc2a8' +
    'c0035fd6c0035fd6c0035fd6080c40b91f690171e0d79f1ac0035fd6080840b9' +
    '1f790071e0d79f1ac0035fd6', 'hex');
  const base = 0x10000n;
  const starts = [0, 68, 72, 76, 92, code.length].map(n => base + BigInt(n));
  const functions = starts.slice(0, -1).map((start, i) => ({ start, end: starts[i+1] }));
  const conditionFlows = runSteps(conditionFlowSteps(functions, code, base, 'aarch64'));
  const byFunction = new Map([[base, { primaryOwner: 'Form', slotIndex: 0, isShared: false }]]);
  const input = { cxxRtti: { byFunction }, autoWasm: true, autoTree, conditionFlows };
  const name = opts => buildSemanticNames({ ...input, ...opts }).byFunction.get(base).naming.nameEn;
  assert.equal(name({}), 'checkFormConditions_v0');
  assert.equal(name({ stringsByFunc: new Map([[base, ['verify', 'save']]]) }), 'verifyAndSaveForm');
  byFunction.get(base).isShared = true;
  assert.notEqual(name({}), 'checkFormConditions_v0');
});

test('REG-CONDITION-FLOW: admit a shared direct stub target only within an adjacent executable mapping', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { syn, fn2, call } = conditionFixture();
  const { functions, codeBytes, textVa } = syn;
  const hi = textVa + BigInt(codeBytes.length);
  const dest = Number((hi - fn2) / 4n) + 3;
  call(3, dest);
  call(7, dest);
  const stub = { name: '__stubs', address: hi, size: 24n, fileSize: 24n, perms: { execute: true } };
  const scan = sections => runSteps(conditionFlowSteps(functions, codeBytes, textVa, 'arm64', sections));
  assert.equal(scan([stub]).get(fn2).predicates, 2);
  for (const bad of [{ perms: { execute: false } }, { address: hi + 4n }, { name: '__data' },
    { fileSize: 12n }, { size: 8n }]) assert.equal(scan([{ ...stub, ...bad }]).size, 0);
  assert.equal(scan([]).size, 0);
});

test('REG-DEEP-CONDITION: follow returned predicates across bounded call and tail chains', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { syn, fn2, call, write } = conditionFixture();
  const scan = () => runSteps(conditionFlowSteps(syn.functions, syn.codeBytes, syn.textVa, 'arm64')).get(fn2);
  const range = (i, end) => ({ start: fn2 + BigInt(4*i), end: fn2 + BigInt(4*end) });
  // Two ordinary ABI wrappers and a tail thunk return a predicate unchanged.
  for (const i of [40, 44]) {
    write(i, 0xa9bf7bfd); // stp x29, x30, [sp, #-16]!
    call(i+1, i+4);
    write(i+2, 0xa8c17bfd); // ldp x29, x30, [sp], #16
    write(i+3, 0xd65f03c0);
    syn.functions.push(range(i, i+4));
  }
  const branch = (i, j) => write(i, 0x14000000 | ((j-i) & 0x03ffffff));
  syn.functions.push(range(48, 49), range(49, 50));
  branch(48, 20);
  branch(49, 40);
  call(4, 40);
  write(-7, 0x1a9f17e0); // cset w0, eq
  assert.deepEqual(scan(), { kind: 'condition-check', sites: 2, predicates: 2, depth: 4, callWhen: 'unequal' });
  write(2, 0x34000049); // cbz rather than cbnz
  write(6, 0x36000040);
  assert.equal(scan().callWhen, 'equal');
  write(21, 0x7200001f); // tst, not cmp
  assert.equal(scan().callWhen, undefined);
  write(21, 0x7100001f);
  call(4, 49);
  assert.equal(scan(), undefined, 'depth limit');
  call(4, 40);
  branch(48, 44);
  assert.equal(scan(), undefined, 'recursive cycle');
  branch(48, -8);
  assert.equal(scan(), undefined, 'two paths to the same predicate');
  branch(48, 20);
  write(46, 0x52800000); // overwrite w0
  assert.equal(scan(), undefined, 'lost return value');
});

test('REG-DEEP-CONDITION: join an exact ARM64 vtable load to a forwarded predicate, without assuming the owner', async () => {
  const { autoStructure } = await import('../js/analysis/auto-structure-wasm.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  const { autoXref } = await import('../js/analysis/auto-xref-wasm.js');
  const { autoObjc } = await import('../js/analysis/auto-objc-wasm.js');
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { syn, fn2, write, call } = conditionFixture();
  syn.functions[1].end = syn.functions[1].start + 4n;
  syn.functions[3].end = fn2 + 48n;
  write(-16, 0x14000008); // Base slot 1 forwards to the first predicate
  write(0, 0x90000048); // adrp x8, page of Base address point
  write(1, 0x91040108); // add x8, x8, #0x100
  write(2, 0xf9000008); // str x8, [x0]
  write(3, 0xf9400009); // ldr x9, [x0]
  write(4, 0xf9400529); // ldr x9, [x9, #8]
  write(5, 0xd63f0120); // blr x9
  write(6, 0x35000040);
  call(7, 32);
  call(8, 20);
  write(9, 0x35000040);
  call(10, 32);
  write(11, 0xd65f03c0);
  const out = runWasmStructuralAnalysis({
    ...syn, arch: 'arm64', autoWasm: true, autoTree, autoStructure, autoXref, autoObjc,
    dataSections: [{ name: '__DATA_CONST.__const', bytes: syn.dataBytes, va: syn.dataVa }],
  });
  const name = out.semanticNames.byFunction.get(fn2).naming;
  assert.equal(name.nameEn, 'checkWalletConditions_Coin_v2');
  assert.ok(name.reasons.some(r => r.includes('最大2段')));
  assert.ok(name.reasons.some(r => r.includes('RTTI') && r.includes('1か所')));
  const scan = rtti => runSteps(conditionFlowSteps(syn.functions, syn.codeBytes, syn.textVa, 'arm64', null, rtti)).get(fn2);
  const vt = syn.dataVa + 0x100n;
  const record = (fnVa, slotStride = 8) => ({
    vtableVas: [{ va: vt, slotStride }], methods: [{ vtableVa: vt, slotIndex: 1, fnVa }],
  });
  const good = record(syn.addrs.fn1);
  const rtti = { classes: [good] };
  assert.equal(scan(rtti).virtualSites, 1);
  assert.equal(scan(null), undefined, 'no RTTI');
  assert.equal(scan({ classes: [good, record(syn.addrs.fn0)] }), undefined, 'conflicting targets');
  assert.equal(scan({ classes: [record(syn.addrs.fn1, 4)] }), undefined, 'relative slot');
  write(3, 0xf9400029);
  assert.equal(scan(rtti), undefined, 'different receiver');
  write(3, 0xf9400009);
  write(2, 0xd503201f);
  assert.equal(scan(rtti), undefined, 'table reference without a store');
  write(2, 0xf9000008);
  write(4, 0xf9400929);
  assert.equal(scan(rtti), undefined, 'wrong slot');
});

test('REG-CALL-WHEN-ALL-SITES: a handler that runs on both outcomes gets no condition', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { syn, fn2, call, write } = conditionFixture();
  const range = (i, end) => ({ start: fn2 + BigInt(4*i), end: fn2 + BigInt(4*end) });
  write(-7, 0x1a9f17e0); // cset w0, eq, like the other two predicates
  // Third predicate: cmp w0, #0; cset w0, eq; ret.
  write(40, 0x7100001f); write(41, 0x1a9f17e0); write(42, 0xd65f03c0);
  syn.functions.push(range(40, 43));
  write(8, 0xd503201f); // the first two sites fall through to a third one
  call(9, 40);
  call(11, 32);
  write(12, 0xd65f03c0);
  syn.functions[3].end = fn2 + 52n;
  const scan = () => runSteps(conditionFlowSteps(syn.functions, syn.codeBytes, syn.textVa, 'arm64')).get(fn2);
  write(10, 0x35000040); // cbnz: all three run the handler when unequal
  assert.deepEqual(scan(), { kind: 'condition-check', predicates: 3, sites: 3, callWhen: 'unequal' });
  write(10, 0x34000040); // cbz: the third one runs it when equal
  assert.deepEqual(scan(), { kind: 'condition-check', predicates: 2, sites: 2 });
  write(41, 0x1a9f07e0); // cset w0, ne + cbz means unequal again
  assert.equal(scan().callWhen, 'unequal');
  write(40, 0x7200001f); // tst: the meaning of the third site is unknown
  assert.equal(scan().callWhen, undefined);
});

test('REG-DEEP-CONDITION: a function without a return is neither a predicate nor a caller', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  for (const last of [0xd61f0100, 0x14000000, 0xd4200000]) { // br x8, b ., brk
    const { syn, fn2, write } = conditionFixture();
    const scan = () => runSteps(conditionFlowSteps(syn.functions, syn.codeBytes, syn.textVa, 'arm64')).size;
    assert.equal(scan(), 1);
    write(-6, last); // one of the two predicates no longer returns
    assert.equal(scan(), 0, last.toString(16));
    write(-6, 0xd65f03c0);
    write(8, last); // the caller no longer returns
    assert.equal(scan(), 0, last.toString(16));
    assert.ok(fn2);
  }
});

test('REG-VTABLE-ROW-LIMIT: too many vtable rows leave indirect calls undecided, not unmatched', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { buildSemanticNames } = await import('../js/analysis/semantic-namer.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { syn, fn2, write, call } = conditionFixture();
  // Two direct checks, then one through a vtable slot, as in the join test.
  write(8, 0x90000048); write(9, 0x91040108); write(10, 0xf9000008);
  write(11, 0xf9400009); write(12, 0xf9400529); write(13, 0xd63f0120);
  write(14, 0x35000040); call(15, 32); write(16, 0xd65f03c0);
  syn.functions[3].end = fn2 + 68n;
  syn.functions.splice(4, 1);
  const vt = syn.dataVa + 0x100n;
  const cls = count => ({ vtableVas: [{ va: vt, slotStride: 8 }],
    methods: Array.from({ length: count }, (_, i) => ({ vtableVa: vt, slotIndex: i % 4096, fnVa: syn.addrs.fn1 })) });
  const flows = rtti => runSteps(conditionFlowSteps(syn.functions, syn.codeBytes, syn.textVa, 'arm64', null, rtti));
  assert.equal(flows({ classes: [] }).get(fn2).virtualSites, 0);
  // REG-CALL-WHEN-ALL-SITES: the opposite branch direction with the opposite
  // comparison supports the same condition, so its RTTI match and its depth
  // count too. Slot 1 forwards to cmp + cset ne; the direct ones use cset eq.
  write(-7, 0x1a9f17e0); write(-16, 0x14000000 | 56); // b to index 40
  write(40, 0x7100001f); write(41, 0x1a9f07e0); write(42, 0xd65f03c0);
  write(14, 0x34000040); // cbz
  syn.functions.push({ start: fn2 + 160n, end: fn2 + 172n });
  syn.functions[1].end = syn.functions[1].start + 4n;
  assert.deepEqual(flows({ classes: [cls(2)] }).get(fn2),
    { kind: 'condition-check', predicates: 2, sites: 2, callWhen: 'unequal', depth: 2, indirect: 1, virtualSites: 1 });
  assert.equal(flows({ classes: [cls(131072)] }).get(fn2).undecided, undefined);
  const limited = flows({ classes: [cls(131073)] });
  assert.equal(limited.get(fn2).virtualSites, null);
  assert.equal(limited.get(fn2).undecided, 'vtable-row-limit');
  const byFunction = new Map([[fn2, { primaryOwner: 'Form', slotIndex: 0, isShared: false }]]);
  const reasons = buildSemanticNames({ cxxRtti: { byFunction }, autoWasm: true, autoTree, conditionFlows: limited })
    .byFunction.get(fn2).naming.reasons.join('\n');
  assert.match(reasons, /上限を超えたため/);
  assert.doesNotMatch(reasons, /結び付いたものは/);
});

test('REG-DEEP-CONDITION: Clang 18 Form predicates returned through bool wrappers preserve the low bit', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  // Same Form::check as above, with noinline bool wrappers around both
  // comparisons. Each wrapper contains "and w0, w0, #1" after its call.
  const bytes = Buffer.from(
    'fd7bbea9f30b00f9fd030091f30300aa0f00009460000036200080520a000094' +
    'e00313aa1000009460000036400080520500009405000094f30b40f9fd7bc2a8' +
    'c0035fd6c0035fd6c0035fd6fd7bbfa9fd0300910a00009400000012fd7bc1a8' +
    'c0035fd6fd7bbfa9fd0300910800009400000012fd7bc1a8c0035fd6080c40b9' +
    '1f690171e0d79f1ac0035fd6080840b91f790071e0d79f1ac0035fd6', 'hex');
  const starts = [0, 68, 72, 76, 100, 124, 140, bytes.length].map(v => 0x10000n + BigInt(v));
  const functions = starts.slice(0, -1).map((start, i) => ({ start, end: starts[i+1] }));
  const scan = () => runSteps(conditionFlowSteps(functions, bytes, starts[0], 'arm64')).get(starts[0]);
  assert.deepEqual(scan(), { kind: 'condition-check', sites: 2, predicates: 2, depth: 2 });
  bytes.writeUInt32LE(0x121f0000, 88); // and w0, w0, #2
  assert.equal(scan(), undefined);
});

// REG-FLOW-PROTOCOL: check the actual pass 7 header independently of the
// bridge so dropping a marker in either direction cannot select its own oracle.
async function revisedFlowEngine() {
  const { requireAutoBatch } = await import('../js/core/wasm-auto-batch.js');
  const header = requireAutoBatch('auto_tiny.flow', 'hex_auto_tiny', 24, (run, buffer, ptr) => {
    const packet = new Uint32Array(buffer, ptr, 6);
    packet.set([0, 0, 4, 0, 0, 0xd65f03c0]);
    assert.equal(run(ptr, 24, 1, 0, 4, 0n, 7), 0);
    return packet[0];
  });
  assert.ok(header === 0 || header === 0x40000000);
  if (process.env.HEX_FLOW_PROTOCOL) assert.equal(header, Number(process.env.HEX_FLOW_PROTOCOL));
  return header === 0x40000000;
}

function assertPreTrain(flows) {
  assert.equal(flows.partial, true);
  assert.equal(flows.undecided, 'legacy-condition-flow');
  assert.deepEqual(flows.reasons, ['legacy-condition-flow']);
}

test('REG-FLOW-PROTOCOL: successful pre-train calls explicitly report partial evidence', async () => {
  const { scan } = await authenticatedFlow();
  const flows = scan();
  if (await revisedFlowEngine()) {
    assert.equal(flows.partial, undefined);
    assert.equal(flows.reasons, undefined);
  } else assertPreTrain(flows);
});

async function authenticatedFlow() {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const f = conditionFixture();
  const { syn, fn2, write, call } = f;
  const vt = syn.dataVa + 0x100n;
  syn.functions[1].end = syn.functions[1].start + 4n;
  write(-16, 0x14000008); // transparent wrapper
  syn.functions.splice(4, 1);
  syn.functions[3].end = fn2 + 64n;
  write(0, 0x90000048); write(1, 0x91040108); write(2, 0xf9400509);
  write(3, 0xd63f0120); // blr x9
  write(4, 0x35000040); call(5, 32);
  call(6, 20); write(7, 0x35000040); call(8, 32);
  call(9, -8); write(10, 0x34000040); call(11, 32);
  call(12, 20); write(13, 0x34000040); call(14, 32);
  write(15, 0xd65f03c0);
  const row = va => ({ vtableVas: [{ va, slotStride: 8 }],
    methods: [{ vtableVa: va, slotIndex: 1, fnVa: syn.addrs.fn1 }] });
  const scan = (classes = [row(vt)]) =>
    runSteps(conditionFlowSteps(syn.functions, syn.codeBytes, syn.textVa, 'arm64e', null, { classes }));
  return { ...f, scan, row, vt };
}

test('REG-FLOW-TIE: opposite groups preserve all matched sites once and suppress ambiguous polarity', async () => {
  const { fn2, scan, call, write } = await authenticatedFlow();
  if (!await revisedFlowEngine()) return assertPreTrain(scan());
  const expected = { kind: 'condition-check', predicates: 2, sites: 2, depth: 2, indirect: 1, virtualSites: 1 };
  assert.deepEqual(scan().get(fn2), expected);
  call(11, 36); call(14, 36); // equally strong different handlers
  assert.deepEqual(scan().get(fn2), expected);
  write(3, 0xd63f0140); // wrong register; one direct group still survives
  assert.equal(scan().get(fn2).virtualSites, 0);
});

test('REG-FLOW-PAC: authenticated calls use Rn and LR-only epilogues preserve W0', async () => {
  const { syn, fn2, scan, write } = await authenticatedFlow();
  syn.functions[3].end = fn2 + 40n;
  write(9, 0xd65f03c0);
  syn.functions[2].end += 4n;
  write(-5, 0xd65f03c0);
  if (!await revisedFlowEngine()) {
    write(3, 0xd73f092a);
    return assertPreTrain(scan());
  }
  for (const op of [0xd73f092a, 0xd73f0d2a, 0xd63f093f, 0xd63f0d3f]) {
    write(3, op);
    for (const auth of [0xd50323bf, 0xd50323ff, 0xd503239f, 0xd50323df, 0xd50320ff]) {
      write(-6, auth);
      assert.equal(scan().get(fn2)?.virtualSites, 1, [op, auth].map(w => w.toString(16)).join(' '));
    }
  }
  write(3, 0xd63f0120);
  for (const load of [0xf8201509, 0xf8a01509]) {
    write(2, load);
    assert.equal(scan().get(fn2)?.virtualSites, 1);
    write(2, load | 0x800); // pre-indexed load
    assert.equal(scan().has(fn2), false);
    write(2, load | 0x400000); // negative slot
    assert.equal(scan().has(fn2), false);
  }
  write(2, 0xf9400509);
  write(-6, 0xdac11020); // autia x0, x1 writes the predicate
  assert.equal(scan().has(fn2), false);
  write(-6, 0xd50323bf); write(3, 0xd73f0949); // modifier X9 is not the target X10
  assert.equal(scan().has(fn2), false);
});

test('REG-FLOW-PROBE: exhausting a slot probe differs from a miss, even without a winning group', async () => {
  const { syn, fn2, scan, row, vt, call, write } = await authenticatedFlow();
  const collisions = Array.from({ length: 64 }, (_, i) => row(vt + (BigInt(i + 1) << 35n)));
  if (!await revisedFlowEngine()) return assertPreTrain(scan(collisions));
  assert.equal(scan([...collisions.slice(1), row(vt)]).get(fn2).virtualSites, 1);
  for (const classes of [collisions, [...collisions, row(vt)]]) {
    const flows = scan(classes);
    assert.equal(flows.partial, true);
    assert.equal(flows.get(fn2).undecided, 'vtable-probe-limit');
    assert.equal(flows.get(fn2).virtualSites, null);
    assert.equal(flows.get(fn2).indirect, 1);
  }
  const { buildSemanticNames } = await import('../js/analysis/semantic-namer.js');
  const { autoTree } = await import('../js/analysis/auto-tree-wasm.js');
  const byFunction = new Map([[fn2, { primaryOwner: 'Form', slotIndex: 0, isShared: false }]]);
  const tinyFunctions = { byAddress: new Map([[fn2, { kind: 'tiny' }]]) };
  const names = buildSemanticNames({ cxxRtti: { byFunction }, autoWasm: true, autoTree, tinyFunctions, conditionFlows: scan(collisions) });
  assert.equal(names.stats.conditionFlowUndecided, 'vtable-probe-limit');
  assert.match(names.byFunction.get(fn2).naming.reasons.join(' '), /探索回数/);
  const cls = row(vt);
  cls.methods = Array(131073).fill(cls.methods[0]);
  // Two direct groups tie even though the virtual site is unresolved.
  call(9, -8); write(10, 0x35000040);
  call(12, -8); write(13, 0x34000040);
  call(15, 20); write(16, 0x34000040); call(17, 32); write(18, 0xd65f03c0);
  syn.functions[3].end = fn2 + 76n;
  assert.equal(scan([cls]).get(fn2).undecided, 'vtable-row-limit');
  write(9, 0xd65f03c0);
  const limited = scan(collisions);
  assert.equal(limited.size, 0);
  assert.equal(limited.undecided, 'vtable-probe-limit');
  assert.equal(limited.warnings.get(fn2), 'vtable-probe-limit');
  const named = buildSemanticNames({ cxxRtti: { byFunction }, autoWasm: true, autoTree, conditionFlows: limited });
  assert.equal(named.byFunction.get(fn2).conditionFlowWarning, 'vtable-probe-limit');
  assert.doesNotMatch(named.byFunction.get(fn2).naming.nameEn, /^check/);
});

test('REG-FLOW-LIMIT: a 262145th predicate is an explicit partial scan', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const body = new Uint32Array(2 * 262145);
  const functions = Array.from({ length: body.length / 2 }, (_, i) => {
    body[i*2] = 0x1a9f17e0; body[i*2+1] = 0xd65f03c0;
    return { start: BigInt(i*8), end: BigInt(i*8+8) };
  });
  const flows = runSteps(conditionFlowSteps(functions, new Uint8Array(body.buffer), 0n, 'arm64'));
  assert.equal(flows.partial, true);
  assert.equal(flows.undecided, 'predicate-key-limit');
});

test('REG-FLOW-LIMIT: 64 guarded sites fit, 65 are reported without a truncated score', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const code = new Uint32Array(1024);
  code.set([0x1a9f17e0, 0xd65f03c0, 0x1a9f07e0, 0xd65f03c0, 0xd65f03c0]);
  const scan = count => {
    let i = 5;
    const call = dest => { code[i] = 0x94000000 | ((dest-i) & 0x03ffffff); i++; };
    for (let j = 0; j < count; ++j) {
      call(j % 2 ? 0 : 2); code[i++] = 0x35000040; call(4);
    }
    code.fill(0xd63f0120, i, 1023);
    code[1023] = 0xd65f03c0;
    const functions = [[0, 2], [2, 4], [4, 5], [5, 1024]].map(([a,b]) => ({ start: BigInt(a*4), end: BigInt(b*4) }));
    return runSteps(conditionFlowSteps(functions, new Uint8Array(code.buffer), 0n, 'arm64'));
  };
  assert.deepEqual(scan(64).get(20n), { kind: 'condition-check', sites: 64, predicates: 2, indirect: 826, virtualSites: 0 });
  const overflow = scan(65);
  assert.equal(overflow.size, 0);
  if (!await revisedFlowEngine()) return assertPreTrain(overflow);
  assert.equal(overflow.undecided, 'guarded-site-limit');
});

test('REG-FLOW-WARNING: a 28-byte caller padded to 4100 bytes has an address-specific warning only', async () => {
  const { conditionFlowSteps } = await import('../js/analysis/condition-flow-wasm.js');
  const { runSteps } = await import('../js/core/steps.js');
  const { buildSemanticNames } = await import('../js/analysis/semantic-namer.js');
  const code = new Uint32Array(1030);
  code.set([0x1a9f17e0, 0xd65f03c0, 0x1a9f07e0, 0xd65f03c0, 0xd65f03c0,
    0x97fffffb, 0x35000040, 0x97fffffd, 0x97fffffa, 0x35000040, 0x97fffffa, 0xd65f03c0]);
  const scan = size => runSteps(conditionFlowSteps([[0,8],[8,16],[16,20],[20,20+size]]
    .map(([start,end]) => ({ start: BigInt(start), end: BigInt(end) })), new Uint8Array(code.buffer), 0n, 'arm64'));
  assert.equal(scan(28).get(20n).kind, 'condition-check');
  const flows = scan(4100);
  assert.equal(flows.size, 0);
  assert.equal(flows.partial, true);
  assert.equal(flows.warnings.get(20n), 'body-size-limit');
  assert.ok(flows.reasons.includes('body-size-limit'));
  const byFunction = new Map([[20n, { primaryOwner: 'Form', slotIndex: 0, isShared: false }]]);
  const named = buildSemanticNames({ cxxRtti: { byFunction }, conditionFlows: flows });
  assert.equal(named.stats.conditionFlowWarnings.get(20n), 'body-size-limit');
  assert.equal(named.byFunction.get(20n).conditionFlowWarning, 'body-size-limit');
  assert.doesNotMatch(named.byFunction.get(20n).naming.nameEn, /^check/);
});
