import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { zlibSync } from '../js/vendor/fflate.js';

import {
  decodeImmMem,
  decodeRegUsage,
  scanArm64RmwCore,
  decodeBrReg,
  isPauthBr,
  isNeonStructLdst,
  isLdaprInsn,
  isLdapurStlurInsn,
  isLdraaLdrabInsn,
} from '../js/analysis/arm64-insn-bits.js';
import { createSliceService } from '../js/analysis/slicing/slice-service.js';
import { runCrossFuncSlice } from '../js/analysis/slicing/cross-func-slice.js';
import { runWasmStructuralAnalysis } from '../js/analysis/wasm-suite.js';
import { parseC11Header, compileParsedHeaderToIr } from '../js/analysis/types/core/c11-header-parser.js';
import { compileTil1, parseTil1Buffer } from '../js/analysis/types/core/til-binary-compiler.js';
import { HEX_KIND } from '../js/analysis/types/core/til-lite-data.js';
import { parseUsercallSignature, projectCustomAbiToSig16, ABI_LOC_KIND } from '../js/analysis/recovery/custom-abi-spec.js';
import { FuncChunkTable, FUNC_CHUNK_KIND } from '../js/analysis/recovery/func-chunk-table.js';
import { ManualSegmentMap, MANUAL_SEG_KIND } from '../js/analysis/recovery/manual-segment-map.js';
import { loadHexSigPack } from '../js/analysis/signature/hexsig-hub-loader.js';
import { encodeHsig1Pack } from '../js/analysis/signature/hex-sig-pack.js';
import { analyzeFunctionSymbol, extractCppObjectEvidence } from '../js/analysis/cxx/object-evidence.js';
import { createCxxQueryPlanner } from '../js/analysis/cxx/query-recovery.js';
import { DwarfDebugInfoProvider, companionDebugSections, parseDebugInfo } from '../js/analysis/debug/dwarf.js';
import { semanticAbiAdapter } from '../js/analysis/semantic-function-base.js';
import { AAPCS64_ABI } from '../js/targets/abi/aapcs64.js';
import { buildCTranslationUnit } from '../js/analysis/query/translation-unit.js';
import { compileExperiment } from '../js/dynamic/experiments.js';
import { KnowledgeDB } from '../js/knowledge/index.js';
import { buildWasmAnalysisInputs } from '../js/analysis/wasm-input-builder.js';

// ---------------------------------------------------------------------------
// A01-26 & Contract 2: arm64-insn-bits.js C++/JS parity
// ---------------------------------------------------------------------------
test('A01-26: arm64-insn-bits.js parity with cpp/include/arm64_insn_bits.hpp', () => {
  // fcvt d0, s1 => 0x1E22C020 (ftype=0 S, opcode=5 => dst_opc=1 D => retWriteKind=4)
  const fcvtD0S1 = decodeRegUsage(0x1E22C020);
  assert.equal(fcvtD0S1.fpRead, 1 << 1);
  assert.equal(fcvtD0S1.fpWrite, 1 << 0);
  assert.equal(fcvtD0S1.retWriteKind, 4);

  // fcvt s0, d1 => 0x1E624020 (ftype=1 D, opcode=4 => dst_opc=0 S => retWriteKind=3)
  const fcvtS0D1 = decodeRegUsage(0x1E624020);
  assert.equal(fcvtS0D1.retWriteKind, 3);

  // madd x0, x1, x2, x3 => 0x9B020C20 (reads x1, x2, x3; writes x0)
  const madd = decodeRegUsage(0x9B020C20);
  assert.equal(madd.gpRead, (1 << 1) | (1 << 2) | (1 << 3));
  assert.equal(madd.gpWrite, 1 << 0);
  assert.equal(madd.retWriteKind, 2);

  // ldrsw x0, [x1, #4] => 0xB9800420 (retWriteKind=2 i64, not 1 i32)
  const ldrsw = decodeRegUsage(0xB9800420);
  assert.equal(ldrsw.retWriteKind, 2);

  // ldp x0, x1, [x2, #16]! (pre-index, mode=3) => 0xA9C10440 (writes x0, x1, AND x2)
  const ldpPre = decodeRegUsage(0xA9C10440);
  assert.ok((ldpPre.gpWrite & (1 << 2)) !== 0, 'LDP pre-index must mark Rn writeback');
  assert.ok((ldpPre.gpWrite & (1 << 0)) !== 0);
  assert.ok((ldpPre.gpWrite & (1 << 1)) !== 0);

  // stp x0, x1, [x2], #16 (post-index, mode=1) => 0xA8810440 (writes x2)
  const stpPost = decodeRegUsage(0xA8810440);
  assert.ok((stpPost.gpWrite & (1 << 2)) !== 0, 'STP post-index must mark Rn writeback');

  // ldr x0, [x1, #16]! (pre-index idx_mode=3) => 0xF8410C20
  const ldrPreMem = decodeImmMem(0xF8410C20);
  assert.ok(ldrPreMem && ldrPreMem.valid && ldrPreMem.writeback && ldrPreMem.disp === 16);
  const ldrPreUsage = decodeRegUsage(0xF8410C20);
  assert.ok((ldrPreUsage.gpWrite & (1 << 1)) !== 0, 'LDR pre-index must mark Rn writeback');

  // ldr x0, [x1], #16 (post-index idx_mode=1) => 0xF8410420
  const ldrPostMem = decodeImmMem(0xF8410420);
  assert.ok(ldrPostMem && ldrPostMem.valid && ldrPostMem.isPostIndex && ldrPostMem.writeback);

  // LDAPR x0, [x1] => 0xF8BFC020
  assert.equal(isLdaprInsn(0xF8BFC020), true);
  assert.equal(decodeRegUsage(0xF8BFC020).retWriteKind, 2);

  // LDRAA x0, [x1, #8]! => 0xF8200C20
  assert.equal(isLdraaLdrabInsn(0xF8200C20), true);
  const ldraa = decodeRegUsage(0xF8200C20);
  assert.ok((ldraa.gpWrite & (1 << 1)) !== 0);
  assert.equal(ldraa.retWriteKind, 2);

  // NEON LD1 {v0.16b}, [x1] => 0x4C407020
  assert.equal(isNeonStructLdst(0x4C407020), true);
  assert.equal(decodeRegUsage(0x4C407020).fpWrite, 1 << 0);

  // ADC x0, x1, x2 => 0x9A020020
  const adc = decodeRegUsage(0x9A020020);
  assert.equal(adc.gpRead, (1 << 1) | (1 << 2));
  assert.equal(adc.gpWrite, 1 << 0);

  // EXTR x0, x1, x2, #4 => 0x93C21020
  const extr = decodeRegUsage(0x93C21020);
  assert.equal(extr.gpRead, (1 << 1) | (1 << 2));
  assert.equal(extr.gpWrite, 1 << 0);

  // BRAA x1, x2 => 0xD71F0822
  assert.equal(isPauthBr(0xD71F0822), true);
  assert.equal(decodeBrReg(0xD71F0822), 1);
  const braa = decodeRegUsage(0xD71F0822);
  assert.equal(braa.isBranch, true);
  assert.equal(braa.gpRead, (1 << 1) | (1 << 2));
});

test('R2-B-01 RCpc register-load encoding requires every fixed Rs bit', () => {
  for (let size = 0; size < 4; size++) {
    const word = (0x38bfc020 | (size << 30)) >>> 0;
    assert.equal(isLdaprInsn(word), true);
    for (let rs = 0; rs < 31; rs++) {
      assert.equal(isLdaprInsn((word & ~(31 << 16)) | (rs << 16)), false);
    }
  }
});

// ---------------------------------------------------------------------------
// A01-33 & A07-25: Slicing abort cache safety & no dangling edges
// ---------------------------------------------------------------------------
test('A01-33: aborted slice does not poison SliceService session cache', () => {
  const svc = createSliceService();
  const ac = new AbortController();
  ac.abort('user_cancelled');
  const program = { functions: { '0x1000': { va: 0x1000n, summary: {} } } };
  const res = svc.executeSlice({
    program,
    seed: { funcVa: 0x1000n, port: 'arg0' },
    signal: ac.signal,
  });
  assert.equal(res.stopReason, 'aborted');
  assert.equal(svc.getSession(), null);
});

test('A07-25: cross-func-slice prunes dangling edges when maxVisitedNodes budget is hit', () => {
  const program = {
    functions: {
      '0x1000': {
        va: 0x1000n,
        summary: { retUsedMask: 0x02, directRetSource: 'arg0' },
        callers: [
          { callerVa: 0x2000n, argMap: { arg0: 'arg0' }, callsiteVa: 0x2010n },
          { callerVa: 0x3000n, argMap: { arg0: 'arg0' }, callsiteVa: 0x3010n },
        ],
      },
      '0x2000': { va: 0x2000n, summary: {}, callers: [] },
      '0x3000': { va: 0x3000n, summary: {}, callers: [] },
    },
  };
  const res = runCrossFuncSlice(program, { funcVa: 0x1000n, port: 'ret' }, {
    direction: 'backward',
    budget: { maxVisitedNodes: 2, maxEdges: 100, maxDepth: 4, maxBranchFactor: 8, maxIntraSsaNodes: 64, timeoutMs: 5000 },
  });
  assert.equal(res.stopReason, 'node_budget');
  const nodeIds = new Set(res.nodes.map((n) => n.id));
  for (const e of res.edges) {
    assert.ok(nodeIds.has(e.from), `Dangling edge.from ${e.from} not in nodes`);
  }
});

// ---------------------------------------------------------------------------
// A03-08: buildWasmCallgraph mixed high 32-bit callFrom
// ---------------------------------------------------------------------------
test('A03-08: buildWasmCallgraph falls back to general merge when mid callFrom has different upper 32 bits', () => {
  const program = {
    functions: [0x1_0000_1000n, 0x1_0000_2000n],
    callFrom: new BigUint64Array([0x1_0000_1004n, 0x2_0000_1004n, 0x1_0000_1008n]),
    callTo: new BigUint64Array([0x1_0000_2000n, 0x1_0000_1000n, 0x1_0000_2000n]),
    callCount: 3,
    region: { vmAddr: 0x1_0000_1000n, size: 0x4000n },
    _regionBounds: [{ vmAddr: 0x1_0000_1000n, vmEnd: 0x1_0000_5000n }],
  };
  const res = runWasmStructuralAnalysis({ program, symbols: null });
  const cg = res?.callgraph ?? res;
  assert.ok(cg);
  const edgeSrc = cg.edgeSrc ?? [];
  const edgeDst = cg.edgeDst ?? [];
  for (let i = 0; i < edgeSrc.length; i++) {
    assert.notEqual(edgeSrc[i], edgeDst[i], 'False self-recursion edge from truncated upper 32 bits');
  }
});

// ---------------------------------------------------------------------------
// A07-23: hexsig-hub-loader accepts transparently decompressed raw pack
// ---------------------------------------------------------------------------
test('A07-23: loadHexSigPack accepts raw HSIG1 bytes when rawSha256 matches', async () => {
  const rawPack = encodeHsig1Pack({
    packId: 'test-pack',
    signatures: [{ name: 'test_fn', bytes: new Uint8Array([0x00, 0x00, 0x80, 0xd2, 0xc0, 0x03, 0x5f, 0xd6]) }],
  });
  const rawSha = createHash('sha256').update(rawPack).digest('hex');
  const packMeta = {
    packId: 'test-pack',
    file: 'test-pack.hsig1.gz',
    gzipSha256: '0'.repeat(64),
    rawSha256: rawSha,
  };
  const loaded = await loadHexSigPack(packMeta, { gzBytes: rawPack, verifySha256: true });
  assert.equal(loaded.meta.packId, 'test-pack');

  const tampered = new Uint8Array(rawPack);
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(
    () => loadHexSigPack(packMeta, { gzBytes: tampered, verifySha256: true }),
    /raw HSIG1 SHA-256 mismatch/,
  );
});

// ---------------------------------------------------------------------------
// A07-24: query-recovery plan() respects maxDeclaredSizeBytes
// ---------------------------------------------------------------------------
test('A07-24: createCxxQueryPlanner.plan filters by declaredSizeBytes', () => {
  const symbols = {
    funcs: [0x1000n, 0x2000n],
    addrs: [0x1000n, 0x2000n],
    names: ['_ZN6Player5getHpEv', '_ZN6Player9getHpHugeEv'],
    declaredFunctionEnd(addr) {
      if (addr === 0x1000n) return 0x1000n + 128n;
      if (addr === 0x2000n) return 0x2000n + 100000n;
      return null;
    },
  };
  const planner = createCxxQueryPlanner({
    symbols,
    classEvidence: {
      classes: [{
        className: 'Player',
        slots: [
          { address: 0x1000n },
          { address: 0x2000n },
        ],
      }],
    },
    isExecutable: () => true,
    planningPolicy: 'semantic-retrieval-v5',
  });
  const planned = planner.plan('Player hp', { maxDeclaredSizeBytes: 1024 });
  assert.equal(planned.length, 1);
  assert.equal(planned[0].address, 0x1000n);
});

// ---------------------------------------------------------------------------
// A07-26, A08-15, A08-16: custom-abi-spec.js
// ---------------------------------------------------------------------------
test('A07-26 & A08-15 & A08-16: custom-abi-spec usercall parsing and STACK return', () => {
  const arm64Adapter = {
    parseRegister(tok) {
      const m = /^([xw])(\d+)$/.exec(tok);
      if (!m) return null;
      const regId = Number(m[2]);
      return { bank: 'gpr', regId, byteWidth: m[1] === 'x' ? 8 : 4, isFpOrLr: regId === 29 || regId === 30 };
    },
  };
  // A08-15: function pointer parameter containing parens and commas
  const r1 = parseUsercallSignature('int __usercall f@<x0>(void (*cb)(int, int)@<x1>, int n@<w2>)', arm64Adapter);
  assert.equal(r1.ok, true, r1.reason);
  assert.equal(r1.spec.argCount, 2);
  assert.equal(r1.spec.argNames[0], 'cb');
  assert.equal(r1.spec.argNames[1], 'n');
  assert.equal(r1.spec.argTypes[1], 'int');

  // A08-16: unnamed parameters
  const r2 = parseUsercallSignature('void __usercall g(int32_t@<w0>, const char *@<x1>)', arm64Adapter);
  assert.equal(r2.ok, true, r2.reason);
  assert.deepEqual(r2.spec.argTypes, ['int32_t', 'const char *']);
  assert.deepEqual(r2.spec.argNames, ['a0', 'a1']);

  // A07-26: STACK return must not become void (0)
  const applied = projectCustomAbiToSig16(
    {
      argCount: 0,
      argLocs: [],
      retCount: 1,
      retLoc: { locKind: ABI_LOC_KIND.STACK, spOffset: 0, byteWidth: 8, regId: 0, regIdHi: 0, locFlags: 0 },
    },
    { gpArgMask: 0, fpArgMask: 0, retInfo: 0 },
    0,
  );
  assert.equal(applied.ok, true);
  assert.notEqual(applied.sig16.retInfo & 0x0f, 0);
});

// ---------------------------------------------------------------------------
// A08-17: func-chunk-table.js mergeAdjacentRanges primary promotion
// ---------------------------------------------------------------------------
test('A08-17: mergeAdjacentRanges promotes cold+primary to primary kind', () => {
  const tbl = new FuncChunkTable();
  tbl.attachChunk(0x1010n, { startVa: 0x1000n, endVa: 0x1010n, chunkKind: FUNC_CHUNK_KIND.COLD, isPrimary: false });
  tbl.attachChunk(0x1010n, { startVa: 0x1010n, endVa: 0x1050n, chunkKind: FUNC_CHUNK_KIND.PRIMARY, isPrimary: true });
  const res = tbl.mergeAdjacentRanges(0x1010n);
  assert.equal(res.mergedCount, 1);
  assert.equal(res.chunks.length, 1);
  assert.equal(res.chunks[0].isPrimary, true);
  assert.equal(res.chunks[0].chunkKind, FUNC_CHUNK_KIND.PRIMARY);
  assert.equal(res.chunks[0].kind, 'primary');
});

// ---------------------------------------------------------------------------
// A07-27: manual-segment-map.js rejects uint32/int32 overflow
// ---------------------------------------------------------------------------
test('A07-27: ManualSegmentMap rejects byteLen > 0xFFFFFFFF and out-of-range offsetBaseRel', () => {
  const m = new ManualSegmentMap();
  const r1 = m.add({ startVa: 0x1000n, byteLen: 0x1_0000_0000, kind: MANUAL_SEG_KIND.DATA });
  assert.equal(r1.ok, false);
  const r2 = m.add({ startVa: 0x1000n, byteLen: 0x100, kind: MANUAL_SEG_KIND.DATA, offsetBaseRel: 0x80000000 });
  assert.equal(r2.ok, false);
});

// ---------------------------------------------------------------------------
// A08-02..A08-06: c11-header-parser.js + til-binary-compiler.js round-trip
// ---------------------------------------------------------------------------
test('A08-02..A08-06: c11-header-parser typedef/union/ABI/packed/ObjC + TIL1 round-trip', () => {
  // A08-02 & A08-03: typedef bits + struct kind + union layout + TIL1 round-trip
  const parsed = parseC11Header(`
    typedef uint32_t my_u32;
    struct Foo { int x; };
    typedef struct Foo FooAlias;
    union U { int a; double b; };
    void use_types(my_u32 v, FooAlias *p, union U u);
  `);
  const ir = compileParsedHeaderToIr(parsed);
  const myU32Type = ir.types.find((t) => t.name === 'my_u32');
  assert.ok(myU32Type && myU32Type.bits === 32, `Expected my_u32 bits=32, got ${myU32Type?.bits}`);
  const fooAliasType = ir.types.find((t) => t.name === 'FooAlias');
  assert.ok(fooAliasType && fooAliasType.kind === HEX_KIND.STRUCT);

  const unionLayout = ir.structLayouts.find((s) => s.name === 'U');
  assert.ok(unionLayout, 'Union U must be present in structLayouts');
  assert.equal(unionLayout.totalSize, 8);
  assert.equal(unionLayout.members.length, 2);
  assert.equal(unionLayout.members[0].offset, 0);
  assert.equal(unionLayout.members[1].offset, 0);

  // Round-trip through til-binary-compiler.js
  const tilBytes = compileTil1(ir);
  const decoded = parseTil1Buffer(tilBytes);
  assert.ok(decoded && decoded.structLayouts);
  const rtUnion = decoded.structLayouts.find((l) => l.tid === unionLayout.tid);
  assert.ok(rtUnion && rtUnion.totalSize === 8 && rtUnion.members.length === 2);

  // A08-04: ILP32 & LLP64 ABI sizing
  const ilp32 = parseC11Header('struct S { long a; size_t b; };', { abi: { ptrSize: 4, ptrAlign: 4, longSize: 4, longAlign: 4 } });
  assert.equal(ilp32.structs.get('S').size, 8);
  const llp64 = parseC11Header('struct S { long a; size_t b; };', { abi: { ptrSize: 8, ptrAlign: 8, longSize: 4, longAlign: 4 } });
  assert.equal(llp64.structs.get('S').size, 16);
  assert.equal(llp64.structs.get('S').members[0].size, 4);
  assert.equal(llp64.structs.get('S').members[1].offset, 8);

  // A08-05: prefix __attribute__((packed))
  const packed = parseC11Header('struct __attribute__((packed)) P { char a; int b; };');
  assert.equal(packed.structs.get('P').size, 5);
  assert.equal(packed.structs.get('P').members[1].offset, 1);

  // A08-06: ObjC selector bare ':'
  const objc = parseC11Header('@interface Bar : NSObject\n- (void)foo:(int)a :(int)b;\n@end');
  assert.equal(objc.objcClasses.length, 1);
  assert.equal(objc.objcClasses[0].methods[0].selector, 'foo::');
  assert.equal(objc.objcClasses[0].methods[0].params.length, 2);
});

// ---------------------------------------------------------------------------
// A08-10: object-evidence.js _ZTv/_ZTc thunks & secondary vtables[1]
// ---------------------------------------------------------------------------
test('A08-10: object-evidence detects _ZTv/_ZTc thunks and fails closed on secondary vtables[1]', () => {
  const ztv = analyzeFunctionSymbol('_ZTv0_n24_N3Foo3barEv');
  assert.equal(ztv.isThunk, true);
  const ztc = analyzeFunctionSymbol('_ZTc0_0_N3Foo3barEv');
  assert.equal(ztc.isThunk, true);

  const report = extractCppObjectEvidence({
    functionId: 'fn_0x1000',
    functionAddress: 0x1000n,
    symbolName: '_ZN3Foo3barEv',
    vtables: [
      { vtableAddress: 0x5000n, className: 'Foo', offsetToTop: 0n, slots: [{ index: 0, address: 0x1000n }] },
      { vtableAddress: 0x5080n, className: 'Foo', offsetToTop: -16n, slots: [{ index: 0, address: 0x1000n }] },
    ],
  });
  assert.equal(report.status, 'fail-closed-secondary-vtable');
});

// ---------------------------------------------------------------------------
// A08-21: wasm-input-builder.js comma-separated Mach-O section name
// ---------------------------------------------------------------------------
test('A08-21: wasm-input-builder includes comma-separated __DATA_CONST,__const section', async () => {
  const buf = new Uint8Array(128);
  const regions = [
    { name: '__TEXT,__text', vmAddr: 0x1000n, fileOffset: 0, size: 64, exec: true },
    { name: '__DATA_CONST,__const', vmAddr: 0x10000n, fileOffset: 64, size: 64, exec: false },
  ];
  const app = {
    store: new Map([['architecture', 'arm64'], ['regions', regions]]),
    backend: { file: new Blob([buf]) },
    currentSlice: () => ({
      offset: 0,
      size: 128,
      info: { architecture: 'arm64', textVM: 0x1000n },
    }),
  };
  const input = await buildWasmAnalysisInputs(app);
  assert.ok(input && input.dataSections && input.dataSections.some((s) => s.name.includes('__const')));
});

// ---------------------------------------------------------------------------
// A08-07: dwarf.js .zdebug_* and SHF_COMPRESSED decompression
// ---------------------------------------------------------------------------
test('A08-07: DwarfDebugInfoProvider decompresses .zdebug_info (ZLIB) and SHF_COMPRESSED sections', () => {
  // Minimal DWARF4 CU: unit_length=9 (ver=4, abbrev=0, addr=8, abbrevCode=1 (DW_TAG_compile_unit, no children), 0)
  const rawInfo = new Uint8Array([
    8, 0, 0, 0,
    4, 0,
    0, 0, 0, 0,
    8,
    1,
  ]);
  // abbrev code 1, DW_TAG_compile_unit (0x11), DW_CHILDREN_no (0), attr=0, form=0, end=0
  const rawAbbrev = new Uint8Array([1, 0x11, 0, 0, 0, 0]);
  const compressed = zlibSync(rawInfo);

  const zdebug = new Uint8Array(12 + compressed.length);
  zdebug.set([0x5a, 0x4c, 0x49, 0x42], 0);
  new DataView(zdebug.buffer).setBigUint64(4, BigInt(rawInfo.length), false);
  zdebug.set(compressed, 12);

  const prov = new DwarfDebugInfoProvider();
  const r1 = prov.probe({ endian: 'little', debugSections: { '.zdebug_info': zdebug, '.debug_abbrev': rawAbbrev } });
  assert.equal(r1.diagnostics.includes('no .debug_info section'), false);
  assert.equal(r1.counts.units, 1);

  const chdr = new Uint8Array(24 + compressed.length);
  const dv = new DataView(chdr.buffer);
  dv.setUint32(0, 1, true);
  dv.setUint32(4, 0, true);
  dv.setBigUint64(8, BigInt(rawInfo.length), true);
  dv.setBigUint64(16, 1n, true);
  chdr.set(compressed, 24);

  const r2 = prov.probe({ endian: 'little', debugSections: { '.debug_info': { bytes: chdr, flags: 0x800 }, '.debug_abbrev': rawAbbrev } });
  assert.equal(r2.diagnostics.includes('no .debug_info section'), false);
  assert.equal(r2.counts.units, 1);
});

// ---------------------------------------------------------------------------
// A09-01: KnowledgeDB does not reuse IDB transaction across await
// ---------------------------------------------------------------------------
test('A09-01: KnowledgeDB #candidateRecords works with auto-committing IDB transactions', async () => {
  const fakeDb = {
    transaction(storeName) {
      let active = true;
      queueMicrotask(() => { active = false; });
      const makeReq = (val) => {
        if (!active) throw new Error('TransactionInactiveError');
        const req = { result: val, error: null, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      };
      const store = {
        indexNames: { contains: () => true },
        index: () => ({ getAll: () => makeReq([]) }),
        openCursor: () => makeReq(null),
      };
      return {
        objectStore: () => store,
        oncomplete: null,
        onerror: null,
        onabort: null,
      };
    },
  };
  const kb = new KnowledgeDB({ dbName: 'test-kb-a09-01' });
  kb.memory = null;
  kb._dbOpenPromise = Promise.resolve(fakeDb);
  const res = await kb.findMatches(
    { bytes: new Uint8Array([0x00, 0x00, 0x80, 0xd2, 0xc0, 0x03, 0x5f, 0xd6]), start: 0x1000n },
    { limit: 5 },
  );
  assert.ok(Array.isArray(res) || (res && Array.isArray(res.matches)));
});

// ---------------------------------------------------------------------------
// A09-10: translation-unit.js deduplication, C23 __HEX_ANY_ARGS, struct ordering
// ---------------------------------------------------------------------------
test('A09-10: buildCTranslationUnit deduplicates functions and emits __HEX_ANY_ARGS guard for fallbacks', () => {
  const tu = buildCTranslationUnit([
    {
      address: 0x1000n,
      name: 'dup_fn',
      signature: 'int dup_fn(int a)',
      pseudocode: 'int dup_fn(int a) {\n  return ext_helper(a, 1);\n}',
    },
    {
      address: 0x2000n,
      name: 'dup_fn',
      signature: 'int dup_fn(int a)',
      pseudocode: 'int dup_fn(int a) {\n  return a + 2;\n}',
    },
  ]);
  const names = tu.functions.map((f) => f.name);
  assert.equal(new Set(names).size, 2, 'Duplicate function names must be disambiguated');
  assert.ok(tu.source.includes('__HEX_ANY_ARGS'), 'Fallback helper must use __HEX_ANY_ARGS for C23 compatibility');
  assert.ok(tu.source.includes('#ifndef __HEX_ANY_ARGS'), '__HEX_ANY_ARGS guard macro must be emitted');
});

// ---------------------------------------------------------------------------
// A09-18: experiments.js rejects clampMin > clampMax
// ---------------------------------------------------------------------------
test('A09-18: compileExperiment rejects clampMin > clampMax', () => {
  assert.throws(
    () => compileExperiment({
      id: 'hyp-clamp-invalid',
      functionAddress: 0x1000n,
      operation: 'sub',
      clampMin: 100,
      clampMax: 10,
    }),
    /clampMin must be less than or equal to clampMax/,
  );
});

// ---------------------------------------------------------------------------
// A01-05: options.callPrototype isolation (enclosing argumentLocations + unnamed callsites)
// ---------------------------------------------------------------------------
test('A01-05: semanticAbiAdapter scopes options.callPrototype and fails closed on unnamed callsites', () => {
  const adapter = semanticAbiAdapter(AAPCS64_ABI, {
    callPrototype: {
      name: 'target_fn',
      args: [{ type: 'int', bits: 32, bytes: 4 }],
      returnType: 'int',
      returnBits: 32,
      returnsValue: true,
    },
  });
  // 1. Must NOT leak callee callPrototype into enclosing argumentLocations()
  const enclosingArgs = adapter.argumentLocations();
  assert.ok(enclosingArgs.every((loc) => loc.exact === false || loc.possible === true),
    'options.callPrototype must not leak exact argumentLocations into enclosing function');

  // 2. Named matching callsite receives the scoped prototype (exact, not partial)
  const matchedCall = adapter.classifyCall({ call: { target: 0x2000n, name: 'target_fn' } });
  assert.equal(matchedCall.partial, false, 'Matching named callsite should use scoped options.callPrototype');

  // 3. Named non-matching callsite does NOT receive options.callPrototype (stays partial)
  const otherCall = adapter.classifyCall({ call: { target: 0x3000n, name: 'other_fn' } });
  assert.equal(otherCall.partial, true, 'Unrelated named callsite must not inherit options.callPrototype');

  // 4. Unnamed / indirect callsite fails closed (must NOT match proto.name)
  const unnamedCall = adapter.classifyCall({ call: { target: 0x4000n } });
  assert.equal(unnamedCall.partial, true, 'Unnamed/indirect callsite must fail closed when proto.name is specified');
});

// ---------------------------------------------------------------------------
// A08-07: companionDebugSections extracts .zdebug_* sections from ELF split-debug companion
// ---------------------------------------------------------------------------
test('A08-07: companionDebugSections preserves .zdebug_info from ELF64 split-debug companion', () => {
  // Build minimal valid ELF64 LE with 3 section headers: NULL, .shstrtab, .zdebug_info
  const shstrtab = new TextEncoder().encode('\0.shstrtab\0.zdebug_info\0');
  const zdebugPayload = new Uint8Array([0x5a, 0x4c, 0x49, 0x42, 0, 0, 0, 0, 0, 0, 0, 4, 0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  const shoff = 128;
  const shstrOff = 64;
  const zdebugOff = 96;
  const totalSize = shoff + 3 * 64;
  const elf = new Uint8Array(totalSize);
  const dv = new DataView(elf.buffer);
  // ELF header
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  dv.setUint16(16, 2, true);       // e_type = ET_EXEC
  dv.setUint16(18, 183, true);     // e_machine = EM_AARCH64
  dv.setUint32(20, 1, true);       // e_version
  dv.setBigUint64(40, BigInt(shoff), true); // e_shoff
  dv.setUint16(52, 64, true);      // e_ehsize
  dv.setUint16(58, 64, true);      // e_shentsize
  dv.setUint16(60, 3, true);       // e_shnum
  dv.setUint16(62, 1, true);       // e_shstrndx = 1
  // Section contents
  elf.set(shstrtab, shstrOff);
  elf.set(zdebugPayload, zdebugOff);
  // SHDR 1: .shstrtab (name off 1, type SHT_STRTAB=3)
  const sh1 = shoff + 64;
  dv.setUint32(sh1 + 0, 1, true);
  dv.setUint32(sh1 + 4, 3, true);
  dv.setBigUint64(sh1 + 24, BigInt(shstrOff), true);
  dv.setBigUint64(sh1 + 32, BigInt(shstrtab.length), true);
  // SHDR 2: .zdebug_info (name off 11, type SHT_PROGBITS=1)
  const sh2 = shoff + 128;
  dv.setUint32(sh2 + 0, 11, true);
  dv.setUint32(sh2 + 4, 1, true);
  dv.setBigUint64(sh2 + 24, BigInt(zdebugOff), true);
  dv.setBigUint64(sh2 + 32, BigInt(zdebugPayload.length), true);

  const sections = companionDebugSections(elf);
  assert.ok(sections && sections['.zdebug_info'] instanceof Uint8Array);
  assert.equal(sections['.zdebug_info'].length, zdebugPayload.length);
});

// ---------------------------------------------------------------------------
// A09-10: synthesized struct value-field topological ordering
// ---------------------------------------------------------------------------
test('A09-10: buildCTranslationUnit topologically orders value-embedded synthesized structs', () => {
  const tu = buildCTranslationUnit([
    {
      address: 0x1000n,
      name: 'use_structs',
      signature: 'void use_structs(AlphaStruct *a)',
      pseudocode: [
        'typedef struct { ZetaStruct inner; } AlphaStruct;',
        'typedef struct { uint32_t val; } ZetaStruct;',
        'void use_structs(AlphaStruct *a)',
        '{',
        '  (void)a;',
        '}',
      ].join('\n'),
    },
  ]);
  const zetaIdx = tu.source.indexOf('struct ZetaStruct {');
  const alphaIdx = tu.source.indexOf('struct AlphaStruct {');
  assert.ok(zetaIdx >= 0 && alphaIdx >= 0, 'Both synthesized struct definitions must be emitted');
  assert.ok(zetaIdx < alphaIdx, 'Dependency ZetaStruct must be defined before embedding AlphaStruct');
});

test('REG-EXTR manual RMW scan rejects base writes and preserves reserved encodings', () => {
  for (const [writes, words] of [
    [true, [0x9ac22001, 0xd53bd041, 0x1a800001, 0x13807c01, 0x58000001, 0xdac01801, 0x1ac04001, 0x12000001, 0x33000001, 0x1ac06001, 0x11c00001]],
    [false, [0x3a800001, 0x13808001, 0xd51bd041, 0x9c000001, 0x5ac02401, 0x9ac04001, 0x12007c01, 0x13200001, 0x73000001]],
  ]) {
    for (const w of words) {
      const bytes = new Uint8Array(16);
      const view = new DataView(bytes.buffer);
      [0xb9400023, 0x11000463, w, 0xb9000023].forEach((v, i) => view.setUint32(i * 4, v, true));
      assert.equal(decodeRegUsage(w).gpWrite, writes ? 2 : 0, w.toString(16));
      assert.equal(scanArm64RmwCore(bytes).summary.total, writes ? 0 : 1, w.toString(16));
    }
  }
});
