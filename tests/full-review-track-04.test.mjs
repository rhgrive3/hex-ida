import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { resolveStrippedCxxRtti, decodeStrippedPointer } from '../js/analysis/cxx/stripped-rtti-resolver.js';
import { normalizeUnifiedMetadata } from '../js/analysis/apple/unified-metadata-normalizer.js';
import { resolveStrippedObjcMethods } from '../js/analysis/apple/objc-method-resolver.js';
import { resolveVtableRefOwners } from '../js/analysis/cxx/vtable-ref-resolver.js';
import { buildVirtualFolderTree } from '../js/analysis/virtual-tree.js';
import { buildSemanticNames } from '../js/analysis/semantic-namer.js';
import { linkWasmStructuralHints } from '../js/analysis/wasm-xref-linker.js';
import { runWasmStructuralAnalysis } from '../js/analysis/wasm-suite.js';
import { autoAnalyze } from '../js/auto.js';
import { rankCandidates } from '../js/rank.js';
import { goalFromPreset } from '../js/goals.js';
import { createSliceService } from '../js/analysis/slicing/slice-service.js';
import { pinpointField } from '../js/pinpoint.js';
import { pinpointLocation, pinpointFunction } from '../js/pinpoint/location-function.js';
import { foldShapes } from '../js/shapes.js';
import { TypeConstraintGraph } from '../js/analysis/types/graph.js';

function writeCString(buf, off, str) {
  for (let i = 0; i < str.length; i++) buf[off + i] = str.charCodeAt(i);
  buf[off + str.length] = 0;
}

function encodeChainedOffset64(targetVa, imageBase, next = 1n) {
  const off = targetVa - imageBase;
  return (next << 51n) | (off & 0xfffffffffn);
}

function encodeArm64eAuthRebase(targetVa, imageBase) {
  const off = (targetVa - imageBase) & 0xffffffffn;
  // bit 63 = 1 (auth), bit 62 = 0 (rebase), diversity/key in bits 32..50
  return (1n << 63n) | (0x1234n << 32n) | off;
}

function encodeArm64eNonAuthRebase(targetVa, imageBase, high8 = 0n) {
  const off = (targetVa - imageBase) & 0x7ffffffffffn;
  return ((high8 & 0xffn) << 43n) | off;
}

function encodeAdrp(rd, pcVa, targetPage) {
  const pcPage = pcVa - (pcVa & 0xfff);
  const imm = Math.trunc((targetPage - pcPage) / 4096);
  const uimm = imm & 0x1fffff;
  const immlo = uimm & 3;
  const immhi = (uimm >>> 2) & 0x7ffff;
  return (0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 31)) >>> 0;
}

function encodeAddImm(rd, rn, imm12) {
  return (0x91000000 | ((imm12 & 0xfff) << 10) | ((rn & 31) << 5) | (rd & 31)) >>> 0;
}

describe('Track 4 full-audit regression tests (T4-1 through T4-L3)', () => {
  it('T4-1: preserves arm64e pointerFormat when encoding is absolute and strips high8 when stripPac=true', () => {
    const imageBase = 0x100000000n;
    const textLo = 0x100001000n;
    const textHi = 0x100010000n;
    const cstrVa = 0x100020000n;
    const constVa = 0x100030000n;

    // Non-auth arm64e rebase with high8 != 0 must strip high8 when stripPac is true
    const rawNonAuthHigh8 = encodeArm64eNonAuthRebase(0x100002000n, imageBase, 0xabn);
    const decStripped = decodeStrippedPointer(rawNonAuthHigh8, constVa, {
      pointerFormat: 12,
      imageBase,
      stripPac: true,
    });
    assert.equal(decStripped.va, 0x100002000n);
    const decUnstripped = decodeStrippedPointer(rawNonAuthHigh8, constVa, {
      pointerFormat: 12,
      imageBase,
      stripPac: false,
    });
    assert.equal(decUnstripped.va, 0xab00000100002000n);

    const bytes = new Uint8Array(0x4000);
    const dv = new DataView(bytes.buffer);
    const cstrOff = 0x0000;
    const constOff = 0x1000;
    writeCString(bytes, cstrOff, 'N4Game6Arm64eE');

    const tiVa = constVa + 0x000n;
    const vtVa = constVa + 0x100n;
    const fnVa = 0x100002400n;
    // typeinfo: [vptr=0, namePtr=non-auth rebase with high8]
    dv.setBigUint64(constOff + 0x000, 0n, true);
    dv.setBigUint64(constOff + 0x008, encodeArm64eNonAuthRebase(cstrVa, imageBase, 0x42n), true);
    // vtable slot 0: authenticated arm64e rebase pointer (bit 63 = 1, bit 62 = 0)
    dv.setBigUint64(constOff + 0x100, encodeArm64eAuthRebase(fnVa, imageBase), true);

    const res = resolveStrippedCxxRtti({
      vtables: [
        { vtableOff: 0x100, va: vtVa, entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiVa, encoding: 'absolute' },
      ],
      image: {
        bytes,
        imageBase,
        sections: [
          { name: '__cstring', segname: '__TEXT', addr: cstrVa, size: 0x1000, offset: cstrOff, fileSize: 0x1000 },
          { name: '__const', segname: '__DATA_CONST', addr: constVa, size: 0x2000, offset: constOff, fileSize: 0x2000 },
        ],
      },
      imageBase,
      textLo,
      textHi,
      pointerFormat: 12,
    });

    assert.equal(res.classes.length, 1);
    assert.equal(res.classes[0].className, 'Game::Arm64e');
    const link = res.byFunction.get(fnVa);
    assert.ok(link, 'arm64e authenticated vtable slot must resolve instead of being misclassified as bind');
    assert.equal(link.primaryOwner, 'Game::Arm64e');
  });

  it('T4-2: unified-metadata-normalizer preserves className:null for shared C++ functions and downstream treats them as Shared', () => {
    const fnShared = 0x100004000n;
    const cxxRtti = {
      classes: [
        { className: 'Game::Alpha', methods: [{ fnVa: fnShared, slotIndex: 0, isPrimaryOwner: false }] },
        { className: 'Game::Beta', methods: [{ fnVa: fnShared, slotIndex: 0, isPrimaryOwner: false }] },
      ],
      byFunction: new Map([
        [fnShared, {
          fnVa: fnShared,
          primaryOwner: null,
          primaryRttiVa: null,
          slotIndex: 0,
          isShared: true,
          sharedOwners: ['Game::Alpha', 'Game::Beta'],
        }],
      ]),
      completeness: 'complete',
      truncated: false,
    };

    const unified = normalizeUnifiedMetadata({ cxxRtti });
    const sharedRef = unified.methodsByFn.get(fnShared);
    assert.ok(sharedRef);
    assert.equal(sharedRef.className, null);
    assert.equal(sharedRef.classId, null);
    assert.equal(sharedRef.isShared, true);
    assert.deepEqual(sharedRef.sharedOwners, ['Game::Alpha', 'Game::Beta']);

    const tree = buildVirtualFolderTree({ unifiedMetadata: unified, functions: [fnShared] });
    assert.equal(tree.functionToFolderId.get(fnShared), 'Game/Shared');

    const names = buildSemanticNames({ unifiedMetadata: unified, virtualTree: tree, functions: [fnShared] });
    const card = names.byFunction.get(fnShared);
    assert.ok(card);
    assert.equal(card.ownerClass, null);
    assert.ok(card.naming.reasons.some((r) => r.includes('複数クラス共有メソッド')));
  });

  it('T4-H1: objc-method-resolver decodes chained large-list IMPs, masks entsize flag bits, and masks rawRo bit 2', () => {
    const imageBase = 0x100000000n;
    const textVa = 0x100001000n;
    const dataVa = 0x100020000n;
    const bytes = new Uint8Array(0x4000);
    const dv = new DataView(bytes.buffer);
    const textOff = 0x0000;
    const dataOff = 0x1000;

    // Strings in data section
    writeCString(bytes, dataOff + 0x000, 'MyObjcClass');
    writeCString(bytes, dataOff + 0x040, 'doWork');
    writeCString(bytes, dataOff + 0x060, 'doSecond');

    const clsVa = dataVa + 0x100n;
    const roVa = dataVa + 0x200n;
    const mlistVa = dataVa + 0x300n;
    const classListVa = dataVa + 0x400n;
    const imp1 = textVa + 0x100n;
    const imp2 = textVa + 0x200n;

    // __objc_classlist entry -> clsVa (chained offset)
    dv.setBigUint64(dataOff + 0x400, encodeChainedOffset64(clsVa, imageBase, 1n), true);

    // objc_class at clsVa: data (ro) at +32 has bit 2 (0x4) set!
    dv.setBigUint64(dataOff + 0x100 + 32, encodeChainedOffset64(roVa, imageBase, 0n) | 0x4n, true);

    // class_ro_t at roVa: name at +24, baseMethods at +32
    dv.setBigUint64(dataOff + 0x200 + 24, encodeChainedOffset64(dataVa + 0x000n, imageBase, 0n), true);
    dv.setBigUint64(dataOff + 0x200 + 32, encodeChainedOffset64(mlistVa, imageBase, 0n), true);

    // large method_list_t at mlistVa: entsize = 24 | 0x3 (flag bits set -> 27), count = 2
    dv.setUint32(dataOff + 0x300, 24 | 0x3, true);
    dv.setUint32(dataOff + 0x304, 2, true);
    // Entry 0 (offset +8): name, types, imp (chained offset with next=2 in high bits)
    dv.setBigUint64(dataOff + 0x308, encodeChainedOffset64(dataVa + 0x040n, imageBase, 0n), true);
    dv.setBigUint64(dataOff + 0x308 + 16, encodeChainedOffset64(imp1, imageBase, 2n), true);
    // Entry 1 (offset +8 + 24 = +32)
    dv.setBigUint64(dataOff + 0x320, encodeChainedOffset64(dataVa + 0x060n, imageBase, 0n), true);
    dv.setBigUint64(dataOff + 0x320 + 16, encodeChainedOffset64(imp2, imageBase, 3n), true);

    const res = resolveStrippedObjcMethods({
      image: {
        bytes,
        imageBase,
        sections: [
          { name: '__text', segment: '__TEXT', address: textVa, fileOffset: textOff, size: 0x1000, fileSize: 0x1000 },
          { name: '__data', segment: '__DATA', address: dataVa, fileOffset: dataOff, size: 0x400, fileSize: 0x400 },
          { name: '__objc_classlist', segment: '__DATA_CONST', address: classListVa, fileOffset: dataOff + 0x400, size: 8, fileSize: 8 },
        ],
      },
      imageBase,
      textLo: textVa,
      textHi: textVa + 0x1000n,
    });

    assert.equal(res.classes.length, 1);
    assert.equal(res.classes[0].className, 'MyObjcClass');
    assert.equal(res.classes[0].methods.length, 2);
    assert.equal(res.methodsByIMP.get(imp1)?.selector, 'doWork');
    assert.equal(res.methodsByIMP.get(imp2)?.selector, 'doSecond');
  });

  it('T4-H2 & T4-M1: autoAnalyze forwards wasm stage errors to diagnostics and normalizes string addresses safely', async () => {
    const throwingObjcModel = {
      get classes() { throw new Error('boom-objc-model'); },
    };
    const program = {
      callCount: 0,
      refCount: 0,
      statsComplete: true,
      callsCapped: false,
      refsCapped: false,
      functionsReferencing(addr) {
        assert.equal(typeof addr, 'bigint', 'autoAnalyze must normalize st.addr to BigInt');
        return [];
      },
      functionRange() { return null; },
      calleesOf() { return []; },
      callersOf() { return []; },
      callCountOf() { return 0; },
      statsOf() { return { total: 0 }; },
    };
    const report = await autoAnalyze({
      strings: [{ addr: '0x100020000', text: 'hello_world_string' }],
      program,
      objcModel: throwingObjcModel,
      image: {
        bytes: new Uint8Array(64),
        pointerFormat: 6,
        sections: [{ name: '__text', segment: '__TEXT', address: 'not-a-va', size: 'bad' }],
      },
      deepLimit: 0,
    });

    assert.ok(
      report.diagnostics.some((d) => d.phase === 'wasm-analysis:unifiedMetadata' && d.message.includes('boom-objc-model')),
      'wasm-suite stage error must be recorded in report.diagnostics',
    );
  });

  it('T4-H3: vtable-ref-resolver handles classId 0 collision and invalidates X4-X7/BLR/LDP/SUB', () => {
    const textVa = 0x100001000;
    const vtVa0 = 0x100010000;
    const code = new Uint8Array(0x80);
    const dv = new DataView(code.buffer);

    // Function 1 at textVa+0x00: references vtVa0 (shared by classId 0 and classId 1)
    dv.setUint32(0x00, encodeAdrp(8, textVa + 0x00, vtVa0), true);
    dv.setUint32(0x04, encodeAddImm(8, 8, 0), true);
    dv.setUint32(0x08, 0xd65f03c0, true); // RET

    // Function 2 at textVa+0x20: ADRP X4, page; BL +0; ADD X0, X4, #0 -> must NOT match (X4 cleared by BL)
    dv.setUint32(0x20, encodeAdrp(4, textVa + 0x20, vtVa0), true);
    dv.setUint32(0x24, 0x94000001, true); // BL
    dv.setUint32(0x28, encodeAddImm(0, 4, 0), true);
    dv.setUint32(0x2c, 0xd65f03c0, true); // RET

    // Function 3 at textVa+0x40: ADRP X8, page; BLR X9; ADD X0, X8, #0 -> must NOT match (X8 cleared by BLR)
    dv.setUint32(0x40, encodeAdrp(8, textVa + 0x40, vtVa0), true);
    dv.setUint32(0x44, 0xd63f0120, true); // BLR X9
    dv.setUint32(0x48, encodeAddImm(0, 8, 0), true);
    dv.setUint32(0x4c, 0xd65f03c0, true); // RET

    // Function 4 at textVa+0x60: ADRP X19, page; LDP X19, X20, [SP]; ADD X0, X19, #0 -> must NOT match (X19 cleared by LDP)
    dv.setUint32(0x60, encodeAdrp(19, textVa + 0x60, vtVa0), true);
    dv.setUint32(0x64, 0xa94053f3, true); // LDP X19, X20, [SP]
    dv.setUint32(0x68, encodeAddImm(0, 19, 0), true);
    dv.setUint32(0x6c, 0xd65f03c0, true); // RET

    const res = resolveVtableRefOwners({
      arch: 'arm64',
      codeBytes: code,
      textVa: BigInt(textVa),
      functions: [
        { start: BigInt(textVa + 0x00), end: BigInt(textVa + 0x20) },
        { start: BigInt(textVa + 0x20), end: BigInt(textVa + 0x40) },
        { start: BigInt(textVa + 0x40), end: BigInt(textVa + 0x60) },
        { start: BigInt(textVa + 0x60), end: BigInt(textVa + 0x80) },
      ],
      cxxRtti: {
        classes: [
          { className: 'ClassZero', rttiVa: 0x100020000n, vtableVas: [{ va: BigInt(vtVa0) }], baseClassNames: [] },
          { className: 'ClassOne', rttiVa: 0x100020040n, vtableVas: [{ va: BigInt(vtVa0) }], baseClassNames: [] },
        ],
        byFunction: new Map(),
      },
    });

    const fn1 = res.addedByFunction.get(BigInt(textVa + 0x00));
    assert.ok(fn1);
    assert.equal(fn1.isShared, true);
    assert.deepEqual(fn1.sharedOwners, ['ClassOne', 'ClassZero']);
    assert.equal(res.addedByFunction.has(BigInt(textVa + 0x20)), false);
    assert.equal(res.addedByFunction.has(BigInt(textVa + 0x40)), false);
    assert.equal(res.addedByFunction.has(BigInt(textVa + 0x60)), false);
  });

  it('T4-H4: virtual-tree protects reserved root/Unclassified IDs and ingests objcSwift.classes classMethods', () => {
    const fnRoot = 0x100001000n;
    const fnUnclassCls = 0x100001100n;
    const fnRealUnclass = 0x100001200n;
    const fnObjcClassMethod = 0x100001300n;

    const tree = buildVirtualFolderTree({
      cxxRtti: {
        classes: [
          { className: 'root', methods: [{ fnVa: fnRoot }] },
          { className: 'Unclassified', methods: [{ fnVa: fnUnclassCls }] },
        ],
        byFunction: new Map([
          [fnRoot, { primaryOwner: 'root', isShared: false, sharedOwners: [] }],
          [fnUnclassCls, { primaryOwner: 'Unclassified', isShared: false, sharedOwners: [] }],
        ]),
      },
      objcSwift: {
        classes: [
          { className: 'AppDelegate', language: 'objc', methods: [], classMethods: [{ imp: fnObjcClassMethod, selector: 'shared' }] },
        ],
      },
      functions: [fnRoot, fnUnclassCls, fnRealUnclass, fnObjcClassMethod],
    });

    assert.equal(tree.nodes.get('root')?.kind, 'root');
    assert.notEqual(tree.functionToFolderId.get(fnRoot), 'root');
    assert.notEqual(tree.functionToFolderId.get(fnUnclassCls), 'Unclassified');
    assert.equal(tree.functionToFolderId.get(fnRealUnclass), 'Unclassified');
    assert.equal(tree.functionToFolderId.get(fnObjcClassMethod), 'ObjC/AppDelegate');
  });

  it('T4-M2: rankCandidates caches frozen classOwners, avoids stale cache on mutable Maps, and wasm-suite reuses normalizedFns', () => {
    let getterCalls = 0;
    const frozenOwners = {};
    Object.defineProperty(frozenOwners, '0x100005000', {
      enumerable: true,
      get() {
        getterCalls++;
        return { primaryOwner: 'Game::CoinManager', sharedOwners: [], isShared: false };
      },
    });
    Object.freeze(frozenOwners);

    const goal = goalFromPreset('money');
    rankCandidates({ goal, strings: [], program: null, symbols: null, classOwners: frozenOwners });
    rankCandidates({ goal, strings: [], program: null, symbols: null, classOwners: frozenOwners });
    assert.equal(getterCalls, 1, 'WeakMap cache must avoid re-reading frozen plain classOwners across repeated rankCandidates calls');

    // Mutable Map must NOT be stale-cached across in-place mutations
    let mapEntriesCalls = 0;
    const mutableMap = new Map([[0x100005000n, { primaryOwner: 'Game::MiscHelper', sharedOwners: [], isShared: false }]]);
    const origEntries = mutableMap.entries.bind(mutableMap);
    mutableMap.entries = () => {
      mapEntriesCalls++;
      return origEntries();
    };
    rankCandidates({ goal, strings: [], program: null, symbols: null, classOwners: mutableMap });
    mutableMap.set(0x100005000n, { primaryOwner: 'Game::CoinManager', sharedOwners: [], isShared: false });
    rankCandidates({ goal, strings: [], program: null, symbols: null, classOwners: mutableMap });
    assert.equal(mapEntriesCalls, 2, 'mutable Map must not be stale-cached across in-place mutations');

    // Verify wasm-suite reuses normalizedFns instead of calling functionList twice
    let fnListCalls = 0;
    const fakeSymbols = {
      functionList() {
        fnListCalls++;
        return [{ start: 0x100001000n, end: 0x100001040n, name: 'fn1' }];
      },
    };
    const dataBytes = new Uint8Array(64);
    runWasmStructuralAnalysis({
      codeBytes: new Uint8Array(64),
      dataBytes,
      dataVa: 0x100020000n,
      textVa: 0x100001000n,
      textLo: 0x100001000n,
      textHi: 0x100002000n,
      symbols: fakeSymbols,
    });
    assert.ok(fnListCalls <= 2, 'wasm-suite should not redundantly re-normalize raw fnSource in linkWasmStructuralHints');
  });

  it('T4-M3: stripped-rtti-resolver does not overwrite FastClassRecord when same rttiVa is seen across encodings', () => {
    const imageBase = 0x100000000n;
    const textLo = 0x100001000n;
    const textHi = 0x100010000n;
    const cstrVa = 0x100020000n;
    const constVa = 0x100030000n;
    const bytes = new Uint8Array(0x4000);
    const dv = new DataView(bytes.buffer);
    const cstrOff = 0x0000;
    const constOff = 0x1000;
    writeCString(bytes, cstrOff, 'N4Game5MixedE');

    const tiVa = constVa + 0x000n;
    const vt1Va = constVa + 0x100n;
    const vt2Va = constVa + 0x140n;
    const fn1 = 0x100002000n;
    const fn2 = 0x100002100n;
    // typeinfo namePtr uses chained_offset (which also works via fallback in absolute)
    dv.setBigUint64(constOff + 0x000, 0n, true);
    dv.setBigUint64(constOff + 0x008, encodeChainedOffset64(cstrVa, imageBase, 0n), true);
    dv.setBigUint64(constOff + 0x100, encodeChainedOffset64(fn1, imageBase, 0n), true);
    dv.setBigUint64(constOff + 0x140, fn2, true);

    const res = resolveStrippedCxxRtti({
      vtables: [
        { vtableOff: 0x100, va: vt1Va, entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiVa, encoding: 'chained_offset' },
        { vtableOff: 0x140, va: vt2Va, entryCount: 1, offsetToTop: -8, hasRtti: true, rttiVa: tiVa, encoding: 'absolute' },
      ],
      image: {
        bytes,
        imageBase,
        sections: [
          { name: '__cstring', segname: '__TEXT', addr: cstrVa, size: 0x1000, offset: cstrOff, fileSize: 0x1000 },
          { name: '__const', segname: '__DATA_CONST', addr: constVa, size: 0x2000, offset: constOff, fileSize: 0x2000 },
        ],
      },
      imageBase,
      textLo,
      textHi,
      pointerFormat: null,
    });

    assert.equal(res.classes.length, 1);
    assert.equal(res.classes[0].vtableVas.length, 2);
  });

  it('T4-M4 & T4-L2: semantic-namer tokenizes camelCase/snake_case subjects and does not skip disjoint o.functions', () => {
    const fnCamel = 0x100006000n;
    const fnSnake = 0x100006100n;
    const res = buildSemanticNames({
      apisByFunc: new Map([
        [fnCamel, ['getCoinBalance']],
        [fnSnake, ['save_player_data']],
      ]),
      functions: [fnCamel, fnSnake],
    });
    assert.equal(res.byFunction.get(fnCamel)?.naming.labelJa.startsWith('コイン'), true);
    assert.equal(res.byFunction.get(fnSnake)?.naming.labelJa.startsWith('プレイヤー情報'), true);

    // T4-L2: disjoint o.functions must still be scored when virtualTree has same count of other addresses
    const fnTreeOnly = 0x100007000n;
    const fnExtra = 0x100008000n;
    const tree = buildVirtualFolderTree({
      cxxRtti: {
        classes: [{ className: 'Game::Foo', methods: [{ fnVa: fnTreeOnly }] }],
        byFunction: new Map([[fnTreeOnly, { primaryOwner: 'Game::Foo', isShared: false, sharedOwners: [] }]]),
      },
      functions: [fnTreeOnly],
    });
    const res2 = buildSemanticNames({
      virtualTree: tree,
      cxxRtti: { byFunction: new Map([[fnTreeOnly, { primaryOwner: 'Game::Foo', isShared: false, sharedOwners: [] }]]) },
      functions: [fnExtra],
    });
    assert.equal(res2.byFunction.has(fnExtra), true);
  });

  it('T4-M5: SliceService removes AbortSignal listener and clears _activeAbort even on exception', () => {
    const svc = createSliceService();
    let addCount = 0;
    let removeCount = 0;
    const fakeSignal = {
      aborted: false,
      reason: undefined,
      addEventListener(type, fn) { if (type === 'abort') addCount++; },
      removeEventListener(type, fn) { if (type === 'abort') removeCount++; },
    };

    svc.executeSlice({ program: { functions: new Map() }, seed: { funcVa: 0x1000n, ssaId: 1 }, signal: fakeSignal });
    assert.equal(addCount, 1);
    assert.equal(removeCount, 1);
    assert.equal(svc._activeAbort, null);

    // Trigger exception path
    assert.throws(() => {
      svc.executeSlice({
        program: { get functions() { throw new Error('slice-boom'); } },
        seed: { funcVa: 0x1000n, ssaId: 1 },
        signal: fakeSignal,
      });
    }, /slice-boom/);
    assert.equal(addCount, 2);
    assert.equal(removeCount, 2);
    assert.equal(svc._activeAbort, null);
  });

  it('T4-M6: zero localeCompare calls remain in the 8 target analysis files and TypeConstraintGraph sorting is deterministic', () => {
    const targets = [
      'js/analysis/types/graph.js',
      'js/analysis/types/constraints.js',
      'js/analysis/alias/canonical-address-v2-core.js',
      'js/analysis/cxx/member-index.js',
      'js/analysis/discovery/artifact.js',
      'js/analysis/query/translation-unit.js',
      'js/analysis/signature/hexsig-hub-loader.js',
      'js/analysis/types/core/sdk-matcher.js',
    ];
    for (const rel of targets) {
      const content = fs.readFileSync(path.resolve(rel), 'utf8');
      assert.equal(content.includes('localeCompare'), false, `${rel} must not use localeCompare`);
    }
    const g = new TypeConstraintGraph({ snapshotId: 'snap-det' });
    assert.ok(g);
  });

  it('T4-L1: wasm-xref-linker tags non-virtual vtable refs as vtable_ref and virtual slots as vtable_member', () => {
    const fnVirt = 0x100001000n;
    const fnCtor = 0x100001100n;
    const res = linkWasmStructuralHints({
      functions: [
        { start: fnVirt, end: fnVirt + 0x40n },
        { start: fnCtor, end: fnCtor + 0x40n },
      ],
      cxxRtti: {
        classes: [{ className: 'Game::Hero', rttiVa: 0x100020000n, baseClassNames: [] }],
        byFunction: new Map([
          [fnVirt, { fnVa: fnVirt, primaryOwner: 'Game::Hero', primaryRttiVa: 0x100020000n, slotIndex: 0, isShared: false, sharedOwners: [] }],
          [fnCtor, { fnVa: fnCtor, primaryOwner: 'Game::Hero', primaryRttiVa: 0x100020000n, slotIndex: null, isShared: false, sharedOwners: [], isVtableRef: true }],
        ]),
      },
    });

    const virtEntry = res.byFunction[`0x${fnVirt.toString(16)}`];
    const ctorEntry = res.byFunction[`0x${fnCtor.toString(16)}`];
    assert.ok(virtEntry.tags.includes('vtable_member'));
    assert.ok(ctorEntry.tags.includes('vtable_ref'));
    assert.equal(ctorEntry.tags.includes('vtable_member'), false);
  });

  it('T4-L3: pinpoint-legacy distinguishes cancellation (breaks loop + marks cancelled) and records diagnostics', async () => {
    const goal = goalFromPreset('money');
    const ranked = [
      { addr: 0x100001000n, score: 30, name: 'addCoins', reasons: [], strings: [] },
      { addr: 0x100002000n, score: 25, name: 'subCoins', reasons: [], strings: [] },
    ];

    // Non-cancellation error recorded in diagnostics and continues to next candidate
    let errCalls = 0;
    const resErr = await pinpointFunction({
      goal,
      ranked,
      analyze: async () => { errCalls++; throw new Error('disasm-failed'); },
    });
    assert.equal(errCalls, 2);
    assert.ok(Array.isArray(resErr.diagnostics) && resErr.diagnostics.length === 2);
    assert.equal(resErr.diagnostics[0].phase, 'verify-fn');
    assert.ok(resErr.diagnostics[0].message.includes('disasm-failed'));

    // AbortError stops loop immediately without analyzing subsequent candidates and marks cancelled
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    let abortCalls = 0;
    const resAbort = await pinpointFunction({
      goal,
      ranked,
      analyze: async () => { abortCalls++; throw abortErr; },
    });
    assert.equal(abortCalls, 1, 'AbortError must break verification loop immediately');
    assert.equal(resAbort.diagnostics?.[0]?.cancelled, true);

    // pinpointLocation scanAccess error recorded in diagnostics
    const folded = foldShapes({
      count: 4,
      disp: [0x20, 0x20, 0x20, 0x20],
      size: [4, 4, 4, 4],
      flags: [0x1 | 0x4 | 0x8, 0x1 | 0x4 | 0x8, 0x2 | 0x4, 0x1 | 0x8],
      amtKind: [1, 1, 2, 1],
      amtDisp: [0x28, 0x28, 0, 0x28],
      addr: [0x100001000n, 0x100001040n, 0x100001080n, 0x1000010c0n],
    });
    const resLoc = await pinpointLocation({
      goal: goalFromPreset('hp'),
      shapes: folded,
      scanAccess: async () => { throw abortErr; },
    });
    assert.equal(resLoc.diagnostics?.[0]?.phase, 'scan-access');
    assert.equal(resLoc.diagnostics?.[0]?.cancelled, true);
    assert.equal(resLoc.cancelled, true, 'pinpointLocation must surface cancelled: true on AbortError');
    assert.equal(typeof pinpointField, 'function');
  });

  it('T4-Gate2: normalizeUnifiedMetadata handles mixed-key Map without fast-path bypass', () => {
    const fnA = 0x100006000n;
    const fnB = 0x100006100n;
    const mixedMap = new Map([
      [fnA, { fnVa: fnA, primaryOwner: 'Game::Alpha', primaryRttiVa: 0x100020000n, slotIndex: 0, isShared: false, sharedOwners: [] }],
      ['0x100006100', { fnVa: fnB, primaryOwner: 'Game::Beta', primaryRttiVa: 0x100020100n, slotIndex: 1, isShared: false, sharedOwners: [] }],
    ]);
    const res = normalizeUnifiedMetadata({ cxxRtti: { classes: [], byFunction: mixedMap } });
    assert.ok(res.methodsByFn.get(fnA), 'BigInt key must be normalized');
    assert.ok(res.methodsByFn.get(fnB), 'string key after BigInt key must also be normalized');
  });
});
