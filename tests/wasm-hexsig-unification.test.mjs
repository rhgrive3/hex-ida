import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import {
  HEX_SIG_ARCH_ARM64,
  HEX_SIG_FLAG_CROSS_TOOLCHAIN,
  HEX_SIG_FLAG_STRIP_LANDING_PADS,
  HEX_SIG_FLAG_SHORT_STUB_GUARD,
  HEX_SIG_FLAG_HASH_PREFILTER,
  HEX_SIG_MATCH_PROLOGUE,
  HEX_SIG_MATCH_AMBIGUOUS,
  HEX_STRUCT_PASS_STRING,
  HEX_STRUCT_PASS_SYSCALL,
  HEX_STRUCT_PASS_SEQ20,
  HEX_STRUCT_PASS_CALLGRAPH,
  HEX_STRUCT_CAND_HAS_REC,
  HEX_STRUCT_GROUP_NONE,
  HEX_STRUCT_GROUP_PASS,
  HEX_STRUCT_GROUP_AMBIGUOUS,
  ensureHexSigWasmReady,
  hexsigStripArm64LandingPads,
  hexsigNormalizeArm64Ex,
  hexsigMountPack,
  hexsigMatchBatch,
  hexsigExtractArm64StructFeaturesBatch,
  hexsigScoreStructBatch,
} from '../js/core/hex-engine-bridge.js';
import { normalizeArm64Prologue } from '../js/targets/architecture/arm64/hexsig-norm.js';
import { buildHexSigMatchQuery } from '../js/analysis/signature/hexsig-auto-scanner.js';
import { encodeHsig1Pack, decodeHsig1Pack } from '../js/analysis/signature/hex-sig-pack.js';
import { HEXSIG_ARCH_ARM64, HEXSIG_ENTRY_FLAGS } from '../js/analysis/signature/hex-sig-extractor.js';
import { gunzipWithLimit, gunzipBounded } from '../js/analysis/signature/hexsig-hub-loader.js';
import {
  mergeMultiPackMatchResults,
  mergeMultiPackCandidates,
  loadLocalArm64Packs,
  loadGlibcStructDb,
  clearHexSigRunnerCache,
  computeArm64TailCrc16,
  runLocalHexSigScan,
} from '../js/analysis/signature/hexsig-wasm-runner.js';
import { extractArm64CodeFeatures, classifyArm64Insn } from '../tools/hexsig/build-glibc-arm64-struct.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function wordsToBytes(words) {
  const out = new Uint8Array(words.length * 4);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < words.length; i++) dv.setUint32(i * 4, words[i] >>> 0, true);
  return out;
}

test('ARM64 address writeback and continuous HEX-SIG tail normalization agree across engines', async () => {
  assert.equal(await ensureHexSigWasmReady(), true);
  for (const [name, adrp, middle, first, second, same] of [
    ["STR pre-index", 0x90000014, 0xf8008e93, 0xf9400681, 0xf9400a81, false],
    ["STR post-index", 0x90000014, 0xf8008693, 0xf9400681, 0xf9400a81, false],
    ["LDR pre-index", 0x90000014, 0xf8408e93, 0xf9400681, 0xf9400a81, false],
    ["LDR post-index", 0x90000014, 0xf8408693, 0xf9400681, 0xf9400a81, false],
    ["SIMD STR pre-index", 0x90000014, 0x3c810e93, 0xf9400681, 0xf9400a81, false],
    ["SIMD LDR post-index", 0x90000014, 0x3cc10693, 0xf9400681, 0xf9400a81, false],
    ["STUR without writeback", 0x90000014, 0xf8008293, 0xf9400681, 0xf9400a81, true],
    ["STR register offset", 0x90000014, 0xf8226a93, 0xf9400681, 0xf9400a81, true],
    ["STR writeback to unrelated base", 0x90000014, 0xf8008eb3, 0xf9400681, 0xf9400a81, true],
    ["BL caller-saved", 0x90000000, 0x94000000, 0xf9400401, 0xf9400801, false],
    ["BLR caller-saved", 0x90000000, 0xd63f0040, 0xf9400401, 0xf9400801, false],
    ["LDP overwrites Rt2", 0x90000014, 0xa94053f3, 0xf9400681, 0xf9400a81, false],
    ["STP preserves Rt2", 0x90000014, 0xa90053f3, 0xf9400681, 0xf9400a81, true],
    ["SIMD STR preserves GPR", 0x90000014, 0x3d8007f4, 0xf9400681, 0xf9400a81, true],
    ["SIMD LDR preserves GPR", 0x90000014, 0x3dc007f4, 0xf9400681, 0xf9400a81, true],
    ["PRFM preserves GPR", 0x90000000, 0xf9800be0, 0xf9400401, 0xf9400801, true],
  ]) {
    const a = wordsToBytes([adrp, middle, first]);
    const b = wordsToBytes([adrp, middle, second]);
    const mask = same ? 0xffc003ff : 0xffffffff;
    const legacy = normalizeArm64Prologue(a);
    assert.equal(new DataView(legacy.mask.buffer, legacy.mask.byteOffset).getUint32(8, true), mask, name + ': JS mask');
    const qa = buildHexSigMatchQuery(a, HEXSIG_ARCH_ARM64);
    const qb = buildHexSigMatchQuery(b, HEXSIG_ARCH_ARM64);
    assert.equal(qa.patternHash64 === qb.patternHash64, same, name + ': scanner hash');
    assert.equal(qa.crc16 === qb.crc16, same, name + ': scanner CRC');
    for (const flags of [0, HEX_SIG_FLAG_CROSS_TOOLCHAIN]) {
      const na = hexsigNormalizeArm64Ex(a, flags);
      const nb = hexsigNormalizeArm64Ex(b, flags);
      assert.ok(na && nb, name);
      assert.equal(new DataView(na.mask.buffer, na.mask.byteOffset).getUint32(8, true), mask, name + ': WASM mask');
      assert.equal(new DataView(na.norm.buffer, na.norm.byteOffset).getUint32(8, true) ===
        new DataView(nb.norm.buffer, nb.norm.byteOffset).getUint32(8, true), same, name + ': WASM pattern');
    }
    assert.equal(computeArm64TailCrc16(a, 0, a.length) === computeArm64TailCrc16(b, 0, b.length),
      same, name + ': builder CRC');
  }
});

test('Real WASM: landing-pad strip, cross-toolchain ADRP/ADD normalization, and 2-phase multi-pack AMBIGUOUS merge', async () => {
  assert.equal(await ensureHexSigWasmReady(), true);

  const bodyWords = [
    0x90000001, // adrp x1, #0
    0xa9be7bfd, // stp x29, x30, [sp, #-32]! (must preserve x1 in cross-toolchain)
    0x91004021, // add x1, x1, #0x10
    0x94000000, // bl #0
    0xf100001f, // cmp x0, #0
    0xa8c27bfd, // ldp x29, x30, [sp], #32
    0xd65f03c0, // ret
    0xd503201f, // nop
  ];
  const bodyBytes = wordsToBytes(bodyWords);
  const withPads = wordsToBytes([0xd503245f, 0xd503233f, ...bodyWords]);
  assert.equal(hexsigStripArm64LandingPads(withPads, 2), 8);

  const norm = hexsigNormalizeArm64Ex(bodyBytes, HEX_SIG_FLAG_CROSS_TOOLCHAIN);
  assert.ok(norm);
  const maskDv = new DataView(norm.mask.buffer, norm.mask.byteOffset, 32);
  assert.equal(maskDv.getUint32(8, true), 0xff8003ff, 'ADD imm after ADRP+STP must mask sh+imm12');

  // Build two packs with colliding 32B prologue under different symbol names -> cross-pack AMBIGUOUS
  const mkPack = (symName) => {
    const raw = encodeHsig1Pack({
      archMask: HEXSIG_ARCH_ARM64,
      entries: [{
        symbolName: symName,
        arch: HEXSIG_ARCH_ARM64,
        prologueLen: 32,
        minFuncLen: 32,
        pattern: norm.norm,
        mask: norm.mask,
        prologueHash64: norm.hash64,
        flags: HEXSIG_ENTRY_FLAGS.HAS_WILDCARDS,
        libId: 0,
        baseConfidence: 920,
      }],
    });
    return { packId: symName, rawBytes: raw, decoded: decodeHsig1Pack(raw) };
  };

  const p1 = mkPack('sym_pack_one');
  const p2 = mkPack('sym_pack_two');
  const flags = HEX_SIG_FLAG_CROSS_TOOLCHAIN | HEX_SIG_FLAG_STRIP_LANDING_PADS | HEX_SIG_FLAG_SHORT_STUB_GUARD | HEX_SIG_FLAG_HASH_PREFILTER;

  assert.equal(hexsigMountPack(p1.rawBytes), true);
  const r1 = hexsigMatchBatch(withPads, [{ codeOff: 0, codeLen: withPads.length, funcSize: withPads.length }], HEX_SIG_ARCH_ARM64, flags, 0);
  assert.equal(r1.length, 1);
  assert.equal(r1[0].status, HEX_SIG_MATCH_PROLOGUE);

  assert.equal(hexsigMountPack(p2.rawBytes), true);
  const r2 = hexsigMatchBatch(withPads, [{ codeOff: 0, codeLen: withPads.length, funcSize: withPads.length }], HEX_SIG_ARCH_ARM64, flags, 0);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].status, HEX_SIG_MATCH_PROLOGUE);

  const merged = mergeMultiPackMatchResults([
    { pack: p1, results: r1 },
    { pack: p2, results: r2 },
  ]);
  assert.equal(merged[0].ambiguous, true, 'conflicting symbol names across packs at equal longest prologueLen must become AMBIGUOUS');
  assert.equal(merged[0].name, null);
});

test('Real WASM: structural feature extraction parity with build-glibc-arm64-struct.mjs + integer scoring/margin gates', async () => {
  assert.equal(await ensureHexSigWasmReady(), true);

  const insns = [
    0xd503245f, // bti c (ignored)
    0xb0000000, // adrp x0, +0x1000
    0x91008000, // add x0, x0, #0x20 -> 0x401020
    0xd2801588, // mov x8, #172 (getpid)
    0xd4000001, // svc #0
    0xd2824681, // mov x1, #0x1234 (distinctive const)
    0xd65f03c0, // ret
  ];
  const bytes = wordsToBytes(insns);
  const jsFeat = extractArm64CodeFeatures(bytes);
  const [wasmFeat] = hexsigExtractArm64StructFeaturesBatch(
    bytes,
    [{ funcVa: 0x400000n, codeOff: 0, codeLen: bytes.length }],
    0x401000n,
    0x402000n,
  );

  assert.equal(wasmFeat.effectiveInsns, jsFeat.effectiveInsns);
  assert.deepEqual(Array.from(wasmFeat.hist), jsFeat.hist);
  assert.deepEqual(wasmFeat.syscalls, jsFeat.syscalls);
  assert.deepEqual(wasmFeat.consts, jsFeat.consts);
  assert.equal(wasmFeat.seq20, jsFeat.seq20);
  assert.deepEqual(wasmFeat.rodataVas, [0x401020n]);

  // Integer scoring gates:
  // 1) Pass 1A short string (< 8 bytes) rejected when sizeSim < 650
  const s1a = hexsigScoreStructBatch(wasmFeat.hist, 10, [{
    candHist: wasmFeat.hist, candN: 20, passMode: HEX_STRUCT_PASS_STRING, strLen: 6, candFlags: HEX_STRUCT_CAND_HAS_REC,
  }], 120);
  assert.equal(s1a.group.status, HEX_STRUCT_GROUP_NONE);

  // 2) Pass 1B tiny pure syscall wrapper (!rec, candN <= 4) accepted
  const s1b = hexsigScoreStructBatch(new Uint32Array(16), 3, [{
    candHist: new Uint32Array(16), candN: 3, passMode: HEX_STRUCT_PASS_SYSCALL, candFlags: 0,
  }], 0);
  assert.equal(s1b.group.status, HEX_STRUCT_GROUP_PASS);

  // 3) Pass 2 hub-only 2-edge (minNeighborDeg > 16) rejected; non-hub accepted; close runner-up -> AMBIGUOUS
  const s2Hub = hexsigScoreStructBatch(wasmFeat.hist, 20, [{
    candHist: wasmFeat.hist, candN: 20, sharedCallees: 2, sharedCallers: 0, unionEdges: 2,
    minNeighborDeg: 40, passMode: HEX_STRUCT_PASS_CALLGRAPH, candFlags: HEX_STRUCT_CAND_HAS_REC,
  }], 120);
  assert.equal(s2Hub.group.status, HEX_STRUCT_GROUP_NONE);

  const s2Amb = hexsigScoreStructBatch(wasmFeat.hist, 20, [
    { candHist: wasmFeat.hist, candN: 20, sharedCallees: 2, unionEdges: 2, minNeighborDeg: 4, passMode: HEX_STRUCT_PASS_CALLGRAPH, candFlags: HEX_STRUCT_CAND_HAS_REC },
    { candHist: wasmFeat.hist, candN: 20, sharedCallees: 2, unionEdges: 2, minNeighborDeg: 4, passMode: HEX_STRUCT_PASS_CALLGRAPH, candFlags: HEX_STRUCT_CAND_HAS_REC },
  ], 120);
  assert.equal(s2Amb.group.status, HEX_STRUCT_GROUP_AMBIGUOUS);
});

test('gunzipWithLimit decompresses 593 KiB glibc-arm64-struct.json.gz while gunzipBounded still enforces 224 KiB Slot-4 cap', () => {
  const gz = new Uint8Array(fs.readFileSync(path.join(REPO_ROOT, 'js/analysis/signature/packs/glibc-arm64-struct.json.gz')));
  assert.throws(() => gunzipBounded(gz, 2 * 1024 * 1024, 512 * 1024), RangeError);
  const raw = gunzipWithLimit(gz, 2 * 1024 * 1024, 512 * 1024);
  assert.ok(raw.length > 500_000, `expected > 500 KiB raw struct DB, got ${raw.length}`);
  const db = JSON.parse(new TextDecoder().decode(raw));
  assert.ok(Object.keys(db.funcs || {}).length > 2000);
});

test('Browser path (Buffer undefined + mock fetch) loads glibc-manifest.json, HSIG1 packs, and struct DB cleanly', async () => {
  const packsDir = path.join(REPO_ROOT, 'js/analysis/signature/packs');
  const manifest = JSON.parse(fs.readFileSync(path.join(packsDir, 'manifest.json'), 'utf8'));
  const files = new Map([
    ['https://example.invalid/hexsig-hub/glibc-manifest.json', new TextEncoder().encode(JSON.stringify(manifest))],
    ['https://example.invalid/hexsig-hub/glibc-arm64-struct.json.gz', new Uint8Array(fs.readFileSync(path.join(packsDir, 'glibc-arm64-struct.json.gz')))],
  ]);
  for (const pm of manifest.packs) {
    files.set(`https://example.invalid/hexsig-hub/${pm.file}`, new Uint8Array(fs.readFileSync(path.join(packsDir, pm.file))));
  }

  const mockFetch = async (url) => {
    const data = files.get(String(url));
    if (!data) return { ok: false, status: 404 };
    return { ok: true, status: 200, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
  };

  const origBuffer = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    clearHexSigRunnerCache();
    const { packs, entries } = await loadLocalArm64Packs({ fetchImpl: mockFetch, baseUrl: 'https://example.invalid/hexsig-hub' });
    assert.equal(packs.length, manifest.packs.length);
    assert.ok(entries.length >= 2300);
    const db = await loadGlibcStructDb({ fetchImpl: mockFetch, baseUrl: 'https://example.invalid/hexsig-hub' });
    assert.ok(db && Object.keys(db.funcs).length > 2000);
  } finally {
    globalThis.Buffer = origBuffer;
    clearHexSigRunnerCache();
  }
});

test('Browser path handles transparently decompressed JSON with rawSha256 and rejects unsafe ../ manifest filenames', async () => {
  const packsDir = path.join(REPO_ROOT, 'js/analysis/signature/packs');
  const gzBytes = new Uint8Array(fs.readFileSync(path.join(packsDir, 'glibc-arm64-struct.json.gz')));
  const rawJsonBytes = new Uint8Array((await import('node:zlib')).gunzipSync(gzBytes));
  const rawSha = (await import('node:crypto')).createHash('sha256').update(rawJsonBytes).digest('hex');

  const manifestWithRaw = {
    structDb: { file: 'glibc-arm64-struct.json.gz', rawSha256: rawSha, rawBytes: rawJsonBytes.length },
  };
  const mockFetchRaw = async (url) => {
    const u = String(url);
    if (u.endsWith('/glibc-manifest.json')) {
      const b = new TextEncoder().encode(JSON.stringify(manifestWithRaw));
      return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
    }
    if (u.endsWith('/glibc-arm64-struct.json.gz')) {
      // Simulate proxy/CDN transparently serving decompressed JSON
      return { ok: true, status: 200, arrayBuffer: async () => rawJsonBytes.buffer.slice(rawJsonBytes.byteOffset, rawJsonBytes.byteOffset + rawJsonBytes.byteLength) };
    }
    return { ok: false, status: 404 };
  };

  const unsafeManifest = {
    packs: [{ file: '../evil.hsig1.gz', arch: 'arm64' }],
    structDb: { file: '../evil.json.gz' },
  };
  const mockFetchUnsafe = async (url) => {
    if (String(url).endsWith('/glibc-manifest.json')) {
      const b = new TextEncoder().encode(JSON.stringify(unsafeManifest));
      return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
    }
    return { ok: false, status: 404 };
  };

  const origBuffer = globalThis.Buffer;
  try {
    globalThis.Buffer = undefined;
    clearHexSigRunnerCache();
    const db = await loadGlibcStructDb({ fetchImpl: mockFetchRaw, baseUrl: 'https://example.invalid/hexsig-hub' });
    assert.ok(db && Object.keys(db.funcs).length > 2000, 'transparent gunzip with matching rawSha256 must succeed');

    clearHexSigRunnerCache();
    const badPacks = await loadLocalArm64Packs({ fetchImpl: mockFetchUnsafe, baseUrl: 'https://example.invalid/hexsig-hub' });
    assert.equal(badPacks.packs.length, 0, 'unsafe ../ pack filename must be rejected');
    const badDb = await loadGlibcStructDb({ fetchImpl: mockFetchUnsafe, baseUrl: 'https://example.invalid/hexsig-hub' });
    assert.equal(badDb, null, 'unsafe ../ structDb filename must be rejected');
  } finally {
    globalThis.Buffer = origBuffer;
    clearHexSigRunnerCache();
  }
});

test('runLocalHexSigScan respects backend.gen epoch and re-runs cleanly when switching binaries', async () => {
  await ensureHexSigWasmReady();
  const makeApp = (gen) => {
    const names = new Map();
    return {
      backend: { gen, readAt: async () => ({ found: true, bytes: new Uint8Array(64) }) },
      store: { get: () => [{ vmAddr: 0x10000n, size: 0x1000n, exec: true }] },
      symbols: {
        funcs: [0x10000n],
        nameAt: (va) => names.get(va) ?? `sub_${va.toString(16)}`,
        addNames: (list) => { for (const x of list) names.set(x.addr, x.name); },
      },
      program: { calleesOf: () => [] },
    };
  };
  const app = makeApp(1);
  const r1 = await runLocalHexSigScan(app, { enableStruct: false });
  assert.ok(r1.packs >= 2);
  assert.equal(app._hexsigPacksAppliedEpoch, 1);

  const r2 = await runLocalHexSigScan(app, { enableStruct: false });
  assert.equal(r2.packs, 0, 'same epoch must skip redundant rescan');

  app.backend.gen = 2;
  const r3 = await runLocalHexSigScan(app, { enableStruct: false });
  assert.equal(r3.packs, r1.packs, 'new backend.gen epoch must trigger fresh scan');
  assert.equal(app._hexsigPacksAppliedEpoch, 2);
});

test('prologue-only HSIG1 matches are preserved when app.program is null or textRegions is empty', async () => {
  await ensureHexSigWasmReady();
  const { packs } = await loadLocalArm64Packs();
  const db = await loadGlibcStructDb();
  // Find a real prologue-only entry (no tail CRC) whose symbol is also in struct DB
  let sampleEntry = null;
  for (const pack of packs) {
    for (const e of pack.decoded.entries) {
      if ((e.flags & 2) === 0 && e.tailLen === 0 && e.prologueLen === 32 && db?.funcs?.[e.symbolName] && db.funcs[e.symbolName].n <= 8) {
        sampleEntry = e;
        break;
      }
    }
    if (sampleEntry) break;
  }
  assert.ok(sampleEntry, 'must find a prologue-only HSIG1 entry present in struct DB');

  // Construct code buffer matching sampleEntry prologue and padded to roughly db.funcs[name].n insns
  const rec = db.funcs[sampleEntry.symbolName];
  const fnBytesLen = Math.max(32, rec.n * 4);
  const fnBytes = new Uint8Array(fnBytesLen);
  fnBytes.set(sampleEntry.pattern.subarray(0, 32), 0);

  // Case 1: app.program === null with executable region -> runs Pass 0 (HEX_STRUCT_PASS_HSIG_VERIFY) without dropping
  const names1 = new Map();
  const appNoProgram = {
    backend: { gen: 101, readAt: async (_va, len) => ({ found: true, bytes: fnBytes.subarray(0, Math.min(len, fnBytes.length)) }) },
    store: { get: () => [{ vmAddr: 0x400000n, size: BigInt(fnBytesLen), exec: true, section: '.text' }] },
    symbols: {
      funcs: [0x400000n],
      functionAt: () => ({ start: 0x400000n, end: 0x400000n + BigInt(fnBytesLen) }),
      nameAt: (va) => names1.get(va) ?? `sub_${va.toString(16)}`,
      addNames: (list) => { for (const x of list) names1.set(x.addr, x.name); },
    },
    program: null,
  };
  const r1 = await runLocalHexSigScan(appNoProgram, { enableStruct: true });
  assert.ok(r1.packs >= 1);
  assert.equal(names1.get(0x400000n), sampleEntry.symbolName, 'prologue-only HSIG1 match must pass HEX_STRUCT_PASS_HSIG_VERIFY and be applied when app.program is null');
  assert.equal(r1.structMatched, 1);

  // Case 2: textRegions === [] -> prologue-only HSIG1 match applied directly without being dropped
  const names2 = new Map();
  const appNoRegions = {
    backend: { gen: 102, readAt: async (_va, len) => ({ found: true, bytes: fnBytes.subarray(0, Math.min(len, fnBytes.length)) }) },
    store: { get: () => [] },
    symbols: {
      funcs: [0x400000n],
      functionAt: () => ({ start: 0x400000n, end: 0x400000n + BigInt(fnBytesLen) }),
      nameAt: (va) => names2.get(va) ?? `sub_${va.toString(16)}`,
      addNames: (list) => { for (const x of list) names2.set(x.addr, x.name); },
    },
    program: null,
  };
  const r2 = await runLocalHexSigScan(appNoRegions, { enableStruct: true });
  assert.equal(names2.get(0x400000n), sampleEntry.symbolName, 'prologue-only HSIG1 match must not be dropped when textRegions is empty');
  assert.equal(r2.matched, 1);
});

test('mergeMultiPackCandidates deduplicates same symbol and ranks across shards', () => {
  const mkPack = (syms) => ({
    decoded: { entries: syms.map((symbolName) => ({ symbolName })) },
  });
  const p1 = mkPack(['alpha', 'beta']);
  const p2 = mkPack(['alpha', 'gamma']);
  const merged = mergeMultiPackCandidates([
    { pack: p1, candidates: [[
      { entryIndex: 0, prologueLen: 32, matchKind: 2, confidence: 880 },
      { entryIndex: 1, prologueLen: 24, matchKind: 2, confidence: 860 },
    ]] },
    { pack: p2, candidates: [[
      { entryIndex: 0, prologueLen: 32, matchKind: 1, confidence: 980 },
      { entryIndex: 1, prologueLen: 32, matchKind: 4, confidence: 850 },
    ]] },
  ], 8);
  assert.equal(merged[0].length, 3);
  assert.equal(merged[0][0].name, 'alpha');
  assert.equal(merged[0][0].tailMatched, true);
  assert.equal(merged[0][1].name, 'gamma');
  assert.equal(merged[0][1].versionMasked, true);
  assert.equal(merged[0][2].name, 'beta');
});

test('classifyArm64Insn classifies BL, BLR, BR, RET with unsigned bitmasks', () => {
  assert.equal(classifyArm64Insn(0x94000010), 2); // BL
  assert.equal(classifyArm64Insn(0xd63f0020), 5); // BLR
  assert.equal(classifyArm64Insn(0xd61f0040), 5); // BR
  assert.equal(classifyArm64Insn(0xd65f03c0), 0); // RET
  assert.equal(classifyArm64Insn(0xd65f0060), 0); // RET x3
});

test('CG contradiction gate rejects prologue-only HSIG1 false positive when callees contradict DB', async () => {
  await ensureHexSigWasmReady();
  const { packs } = await loadLocalArm64Packs();
  const db = await loadGlibcStructDb();
  // Find a prologue-only entry in pack whose DB record has >=1 callee and non-empty hist
  let targetEntry = null;
  for (const pack of packs) {
    for (const e of pack.decoded.entries) {
      const rec = db?.funcs?.[e.symbolName];
      if ((e.flags & 2) === 0 && e.tailLen === 0 && e.prologueLen === 32 && rec && Array.isArray(rec.c) && rec.c.length >= 1 && rec.n >= 8 && rec.n <= 24) {
        targetEntry = e;
        break;
      }
    }
    if (targetEntry) break;
  }
  assert.ok(targetEntry, 'must find suitable HSIG1 entry with DB callees');
  const rec = db.funcs[targetEntry.symbolName];
  // Pick a non-hub known name that is NOT in rec.c
  const wrongCalleeName = Object.keys(db.funcs).find((n) => n !== targetEntry.symbolName && !rec.c.includes(n) && n.length > 6 && !/^(memcpy|memset|strlen|strcmp|malloc|free)$/.test(n));
  assert.ok(wrongCalleeName);

  const fnBytes = new Uint8Array(Math.max(32, rec.n * 4));
  fnBytes.set(targetEntry.pattern.subarray(0, 32), 0);

  const names = new Map([[0x500000n, wrongCalleeName]]);
  const app = {
    backend: { gen: 777, readAt: async (_va, len) => ({ found: true, bytes: fnBytes.subarray(0, Math.min(len, fnBytes.length)) }) },
    store: { get: () => [{ vmAddr: 0x400000n, size: 0x200000n, exec: true, section: '.text' }] },
    symbols: {
      funcs: [0x400000n, 0x500000n],
      functionAt: (va) => ({ start: va, end: va + BigInt(fnBytes.length) }),
      nameAt: (va) => names.get(va) ?? `sub_${va.toString(16)}`,
      addNames: (list) => { for (const x of list) names.set(x.addr, x.name); },
    },
    program: {
      calleesOf: (va) => (va === 0x400000n ? [0x500000n] : []),
    },
  };
  await runLocalHexSigScan(app, { enableStruct: true });
  assert.notEqual(names.get(0x400000n), targetEntry.symbolName, 'contradicting callee must block false-positive prologue match');
});


test('zero-length flagged signature tail has prologue-only semantics in JS and WASM', async () => {
  const { HexSigIndex } = await import('../js/analysis/signature/hex-sig-index.js');
  const code = wordsToBytes([0xd2800020,0xd65f03c0]);
  const query = buildHexSigMatchQuery(code, HEXSIG_ARCH_ARM64);
  const raw = encodeHsig1Pack({entries:[{...query,symbolName:'empty_tail',prologueLen:query.length,minFuncLen:query.length,tailLen:0,tailOffset:0,tailCrc16:(query.crc16 ^ 1),flags:HEXSIG_ENTRY_FLAGS.HAS_TAIL_CRC,baseConfidence:900}]});
  const decoded=decodeHsig1Pack(raw);
  assert.equal(decoded.entries[0].tailLen,0);
  const index=new HexSigIndex(decoded.entries);
  assert.equal(index.match(query).symbolName,'empty_tail');
  assert.equal(index.match(query).exactPatternMatch,true);
  assert.equal(await ensureHexSigWasmReady(),true);
  const hit=index.matchWasm(code,HEXSIG_ARCH_ARM64);
  assert.equal(hit.symbolName,'empty_tail');
});


test('legacy HSIG v1 and current v2 tail checksums retain their own matching semantics', async () => {
  const { HexSigIndex } = await import('../js/analysis/signature/hex-sig-index.js');
  const code = wordsToBytes([...Array(16).fill(0xd503201f), 0x90000000, 0xf8408401, 0xf9400802]);
  const { computeSignatureWindowCRC } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { hexsigMountPack } = await import('../js/core/bridge-hexsig.js');
  const query = buildHexSigMatchQuery(code, HEXSIG_ARCH_ARM64);
  assert.notEqual(computeSignatureWindowCRC(code, HEXSIG_ARCH_ARM64, 1, 64, 12), computeSignatureWindowCRC(code, HEXSIG_ARCH_ARM64, 2, 64, 12));
  assert.equal(await ensureHexSigWasmReady(), true);
  for (const version of [1, 2]) {
    const variant = version === 1 ? query.legacyV1 : query;
    const entry = {...variant, normalizerVersion: version, arch: HEXSIG_ARCH_ARM64,
      symbolName: `tail_v${version}`, prologueLen: 32, minFuncLen: code.length,
      mask: new Uint8Array(32).fill(255), tailOffset:64, tailLen:12,
      crc16:computeSignatureWindowCRC(code, HEXSIG_ARCH_ARM64, version, 64, 12),
      tailCrc16:computeSignatureWindowCRC(code, HEXSIG_ARCH_ARM64, version, 64, 12),
      flags: HEXSIG_ENTRY_FLAGS.HAS_TAIL_CRC, baseConfidence: 900};
    const packed = encodeHsig1Pack({entries: [entry]});
    assert.equal(hexsigMountPack(packed), true);
    const decoded = decodeHsig1Pack(packed);
    assert.equal(decoded.entries[0].normalizerVersion, version);
    const index = new HexSigIndex(decoded.entries);
    assert.equal(index.match(query).exactPatternMatch, true);
    assert.equal(index.matchWasm(code, HEXSIG_ARCH_ARM64)?.symbolName, entry.symbolName);
    const changed = code.slice();
    changed[72] ^= 0x20;
    assert.equal(index.match(buildHexSigMatchQuery(changed, HEXSIG_ARCH_ARM64)).exactPatternMatch, false);
  }
});

test('signature producer and matcher use the same architecture, mode and version', async () => {
  const { extractHexSig, computeSignatureWindowCRC, HEXSIG_ARCH_X86_64 } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { x8664HexSigNormalizer } = await import('../js/targets/architecture/x86_64/hexsig-norm.js');
  const { arm64HexSigNormalizer } = await import('../js/targets/architecture/arm64/hexsig-norm.js');
  const { HexSigIndex } = await import('../js/analysis/signature/hex-sig-index.js');
  const x64 = Uint8Array.from([...Array(32+30).fill(0x90), 0x48,0xb8,1,2,3,4,5,6,7,8,0xc3]);
  assert.notEqual(computeSignatureWindowCRC(x64,HEXSIG_ARCH_X86_64,1,32,41),computeSignatureWindowCRC(x64,HEXSIG_ARCH_X86_64,2,32,41));
  const xs = extractHexSig(x64,x8664HexSigNormalizer,{normalizerVersion:2,tailOffset:32,tailLen:41});
  assert.equal(xs.crc16,computeSignatureWindowCRC(x64,HEXSIG_ARCH_X86_64,2,32,41));
  const xentry={...xs,symbolName:'continuous_x64',baseConfidence:900,minFuncLen:x64.length};
  const xindex=new HexSigIndex(decodeHsig1Pack(encodeHsig1Pack({entries:[xentry]})).entries);
  assert.equal(xindex.match(buildHexSigMatchQuery(x64,HEXSIG_ARCH_X86_64)).exactPatternMatch,true);
  assert.equal(await ensureHexSigWasmReady(),true);
  assert.equal(xindex.matchWasm(x64,HEXSIG_ARCH_X86_64)?.symbolName,'continuous_x64');
  const arm = wordsToBytes([...Array(8).fill(0xd503201f),0x10000014,0xf9400681]);
  for (const version of [1,2]) {
    const legacy=computeSignatureWindowCRC(arm,HEXSIG_ARCH_ARM64,version,32,8,'legacy');
    const cross=computeSignatureWindowCRC(arm,HEXSIG_ARCH_ARM64,version,32,8,'cross-toolchain');
    assert.notEqual(legacy,cross);
    assert.equal(cross,computeArm64TailCrc16(arm,32,8,version));
    const sig=extractHexSig(arm,arm64HexSigNormalizer,{normalizerVersion:version,normalizationMode:'cross-toolchain',tailOffset:32,tailLen:8});
    assert.equal(sig.crc16,cross);
    const entry={...sig,symbolName:'cross_mode',baseConfidence:900,minFuncLen:arm.length};
    const index=new HexSigIndex(decodeHsig1Pack(encodeHsig1Pack({entries:[entry]})).entries);
    const query=buildHexSigMatchQuery(arm,HEXSIG_ARCH_ARM64,null,null,'cross-toolchain');
    assert.equal(index.match(query).exactPatternMatch,true);
    assert.equal(await ensureHexSigWasmReady(),true);
    assert.equal(index.matchWasm(arm,HEXSIG_ARCH_ARM64,{normalizationMode:'cross-toolchain'})?.symbolName,'cross_mode');
  }
});

test('default public scanner and JS/WASM fallback preserve pack normalizationMode across v1/v2 x legacy/cross-toolchain x ARM64/x64', async () => {
  const {
    extractHexSig,
    scoreHexSigPair,
    HEXSIG_ARCH_X86_64,
    HEXSIG_ENTRY_FLAGS,
  } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { x8664HexSigNormalizer } = await import('../js/targets/architecture/x86_64/hexsig-norm.js');
  const { arm64HexSigNormalizer } = await import('../js/targets/architecture/arm64/hexsig-norm.js');
  const { HexSigIndex } = await import('../js/analysis/signature/hex-sig-index.js');
  const { createHexSigAutoScanner } = await import('../js/analysis/signature/hexsig-auto-scanner.js');

  // 1) Empty symbol name rejected by both encode and decode (C++ parity)
  assert.throws(() => encodeHsig1Pack({
    entries: [{ symbolName: '', arch: HEXSIG_ARCH_ARM64, prologueLen: 4, pattern: wordsToBytes([0xd65f03c0]), mask: wordsToBytes([0xffffffff]) }],
  }), /empty/i);

  // 2) scoreHexSigPair does not false-positive when l1Simhash64 === 0n and MinHash is disjoint
  const disjointScore = scoreHexSigPair(
    { l1Simhash64: 0n, l1Minhash: new Uint32Array([1, 2, 3, 4]) },
    { l1Simhash64: 0n, l1Minhash: new Uint32Array([5, 6, 7, 8]) },
  );
  assert.equal(disjointScore.simBits, 0);
  assert.equal(disjointScore.sL1, 0);

  // 3) ARM64 v1/v2 x legacy/cross-toolchain round-trip through default createHexSigAutoScanner (no explicit mode)
  const armBase = wordsToBytes([
    0xa9bf7bfd, 0x910003fd, 0xaa0003e1, 0x91000400,
    0x91000800, 0x91000c00, 0xa8c17bfd, 0xd65f03c0,
    0x10000014, 0xf9400681, 0xd503201f, 0xd65f03c0,
  ]);
  const armMutatedTail = wordsToBytes([
    0xa9bf7bfd, 0x910003fd, 0xaa0003e1, 0x91000400,
    0x91000800, 0x91000c00, 0xa8c17bfd, 0xd65f03c0,
    0x10000014, 0xf9400a81, 0xd503201f, 0xd65f03c0,
  ]);

  for (const version of [1, 2]) {
    for (const mode of ['legacy', 'cross-toolchain']) {
      const sig = extractHexSig(armBase, arm64HexSigNormalizer, {
        normalizerVersion: version,
        normalizationMode: mode,
        tailOffset: 32,
        tailLen: 16,
      });
      const blob = encodeHsig1Pack({
        entries: [{
          ...sig,
          symbolName: `arm_v${version}_${mode}`,
          baseConfidence: 900,
          minFuncLen: armBase.length,
        }],
        version,
      });
      const decoded = decodeHsig1Pack(blob);
      assert.equal(decoded.normalizationMode, mode);
      assert.equal(decoded.entries[0].normalizationMode, mode);
      assert.equal(
        (decoded.entries[0].flags & HEXSIG_ENTRY_FLAGS.CROSS_TOOLCHAIN) !== 0,
        mode === 'cross-toolchain',
      );

      // Run through default public scanner (preferWasm: false -> JS fallback) WITHOUT passing normalizationMode
      const idx = new HexSigIndex(decoded.entries);
      const scanner = createHexSigAutoScanner({ hexSigIndex: idx, matchOpts: { preferWasm: false } });
      const out = await scanner.run({
        binaryMeta: { arch: 'arm64' },
        functions: [
          { vaHex: '0x1000', name: 'sub_1000', size: armBase.length },
          { vaHex: '0x2000', name: 'sub_2000', size: armMutatedTail.length },
        ],
        readFunctionBytes: async (vaHex) => (vaHex === '0x1000' ? armBase : armMutatedTail),
      });
      // Exact bytes always match in both modes; mutated LDR imm12 after ADR matches in legacy (masked) and is rejected in cross-toolchain
      assert.equal(out.results.some((r) => r.vaHex === '0x1000' && r.newName === `arm_v${version}_${mode}`), true);
      assert.equal(
        out.results.some((r) => r.vaHex === '0x2000'),
        mode === 'legacy',
      );
    }
  }

  // 4) x86-64: extractHexSig(v2) matches v1 x86-64 pack; short-fn buildHexSigMatchQuery CRC16 matches extractHexSig; mixed v1+v2 index works
  const x64Short = Uint8Array.from([0x55, 0x48, 0x89, 0xe5, 0xe8, 0x12, 0x34, 0x56, 0x78, 0x5d, 0xc3, 0x90]);
  const x64SigV1 = extractHexSig(x64Short, x8664HexSigNormalizer, { normalizerVersion: 1 });
  const x64SigV2 = extractHexSig(x64Short, x8664HexSigNormalizer, { normalizerVersion: 2 });
  const x64ScanQ = buildHexSigMatchQuery(x64Short, HEXSIG_ARCH_X86_64);
  assert.equal(x64ScanQ.crc16, x64SigV2.crc16, 'short x64 buildHexSigMatchQuery CRC16 must match normalized extractHexSig CRC16');

  const x64PackV1 = decodeHsig1Pack(encodeHsig1Pack({
    entries: [{ ...x64SigV1, symbolName: 'x64_v1_short', baseConfidence: 900, minFuncLen: x64Short.length }],
    version: 1,
  }));
  const x64IdxV1 = new HexSigIndex(x64PackV1.entries);
  assert.equal(x64IdxV1.match(x64SigV2).matched, true, 'x86-64 v2 extractHexSig query must match v1 x86-64 pack');

  // Mixed v1 + v2 index must not throw in JS or WASM partition path
  const mixedIdx = new HexSigIndex([
    ...x64PackV1.entries,
    {
      ...extractHexSig(armBase, arm64HexSigNormalizer, { normalizerVersion: 2, normalizationMode: 'cross-toolchain', tailOffset: 32, tailLen: 16 }),
      symbolName: 'arm_v2_cross',
      baseConfidence: 900,
      minFuncLen: armBase.length,
    },
  ]);
  assert.equal(mixedIdx.match(x64ScanQ, { preferWasm: false }).symbolName, 'x64_v1_short');
  assert.equal(mixedIdx.match(buildHexSigMatchQuery(armBase, HEXSIG_ARCH_ARM64), { preferWasm: false }).symbolName, 'arm_v2_cross');
});

test('HexSigIndex.matchWasm aggregates cross-partition runnerUpConf and candidateCount to match JS tie-breaking', async () => {
  const { extractHexSig } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { arm64HexSigNormalizer } = await import('../js/targets/architecture/arm64/hexsig-norm.js');
  const { HexSigIndex, HEXSIG_VERDICT } = await import('../js/analysis/signature/hex-sig-index.js');

  const armShort = wordsToBytes([0x10000014, 0xf9400681, 0xd503201f, 0xd65f03c0]);
  const armLong = wordsToBytes([
    0x10000014, 0xf9400681, 0xd503201f, 0xd65f03c0,
    0x91000400, 0x91000800, 0x91000c00, 0xd65f03c0,
  ]);

  const makeMockExports = (partitionResults) => {
    const memory = new WebAssembly.Memory({ initial: 8 });
    let bump = 1024;
    let callIdx = 0;
    const writeResult = (outPtr, r) => {
      const dv = new DataView(memory.buffer, outPtr, 32);
      dv.setBigUint64(0x00, 1n, true);
      dv.setUint32(0x08, r.entryIndex ?? 0, true);
      dv.setUint32(0x0c, 0, true);
      dv.setUint16(0x10, 4, true);
      dv.setUint16(0x12, 0xffff, true);
      dv.setUint16(0x14, r.confidence, true);
      dv.setUint16(0x16, r.runnerUpConf ?? 0, true);
      dv.setUint16(0x18, 128, true);
      dv.setUint16(0x1a, 0, true);
      dv.setUint8(0x1c, r.status ?? 2);
      dv.setUint8(0x1d, 0);
      dv.setUint16(0x1e, r.candidateCount ?? 1, true);
    };
    const matchFn = (_codePtr, _codeLen, _arch, outPtr) => {
      writeResult(outPtr, partitionResults[callIdx++] || { status: 0, confidence: 0, candidateCount: 0 });
      return 0;
    };
    return {
      memory,
      hex_engine_scratch_reset: () => { bump = 1024; },
      hex_engine_scratch_alloc: (size, align = 8) => {
        bump = (bump + align - 1) & ~(align - 1);
        const ptr = bump;
        bump += size;
        return ptr;
      },
      hex_hexsig_mount: () => 0,
      hex_hexsig_match_fn: matchFn,
      hex_hexsig_match_fn_ex: (_c, _cl, _fl, _a, _m, _f, outPtr) => matchFn(_c, _cl, _a, outPtr),
    };
  };

  const eV1 = {
    ...extractHexSig(armShort, arm64HexSigNormalizer, { normalizerVersion: 1 }),
    symbolName: 'dup_v1',
    normalizerVersion: 1,
    baseConfidence: 900,
    minFuncLen: armShort.length,
  };
  const eV2 = {
    ...extractHexSig(armShort, arm64HexSigNormalizer, { normalizerVersion: 2 }),
    symbolName: 'dup_v2',
    normalizerVersion: 2,
    baseConfidence: 900,
    minFuncLen: armShort.length,
  };
  const mixedIdx = new HexSigIndex([eV1, eV2]);

  // Case 1: Tie across v1 and v2 partitions -> NEED_CG_TIEBREAK (matches JS path)
  const jsTie = mixedIdx.match(buildHexSigMatchQuery(armShort, HEXSIG_ARCH_ARM64), { preferWasm: false });
  const wasmTie = mixedIdx.matchWasm(armShort, HEXSIG_ARCH_ARM64, {
    wasmExports: makeMockExports([
      { status: 2, confidence: 900, runnerUpConf: 0, candidateCount: 1 },
      { status: 2, confidence: 900, runnerUpConf: 0, candidateCount: 1 },
    ]),
  });
  assert.equal(jsTie.verdict, HEXSIG_VERDICT.NEED_CG_TIEBREAK);
  assert.equal(wasmTie.verdict, HEXSIG_VERDICT.NEED_CG_TIEBREAK);
  assert.equal(wasmTie.matched, false);
  assert.equal(wasmTie.score1, 900);
  assert.equal(wasmTie.score2, 900);
  assert.equal(wasmTie.margin, 0);
  assert.equal(wasmTie.wasmResult.candidateCount, 2);

  // Case 2: Second partition beats first with narrow margin (<80) -> old best becomes crossRunnerUp -> NEED_CG_TIEBREAK
  const wasmNarrow = mixedIdx.matchWasm(armShort, HEXSIG_ARCH_ARM64, {
    wasmExports: makeMockExports([
      { status: 2, confidence: 870, runnerUpConf: 0, candidateCount: 1 },
      { status: 2, confidence: 920, runnerUpConf: 0, candidateCount: 2 },
    ]),
  });
  assert.equal(wasmNarrow.verdict, HEXSIG_VERDICT.NEED_CG_TIEBREAK);
  assert.equal(wasmNarrow.matched, false);
  assert.equal(wasmNarrow.score1, 920);
  assert.equal(wasmNarrow.score2, 870);
  assert.equal(wasmNarrow.margin, 50);
  assert.equal(wasmNarrow.wasmResult.candidateCount, 3);

  // Case 3: Second partition beats first with wide margin (>=80) -> AUTO_NAME with crossRunnerUp recorded
  const wasmWide = mixedIdx.matchWasm(armShort, HEXSIG_ARCH_ARM64, {
    wasmExports: makeMockExports([
      { status: 2, confidence: 800, runnerUpConf: 0, candidateCount: 1 },
      { status: 2, confidence: 920, runnerUpConf: 0, candidateCount: 1 },
    ]),
  });
  assert.equal(wasmWide.verdict, HEXSIG_VERDICT.AUTO_NAME);
  assert.equal(wasmWide.matched, true);
  assert.equal(wasmWide.score1, 920);
  assert.equal(wasmWide.score2, 800);
  assert.equal(wasmWide.margin, 120);

  // Case 4: Longer prologue in second partition resets crossRunnerUp from shorter partition
  const eV2Long = {
    ...extractHexSig(armLong, arm64HexSigNormalizer, { normalizerVersion: 2 }),
    symbolName: 'longer_v2',
    normalizerVersion: 2,
    baseConfidence: 900,
    minFuncLen: armLong.length,
  };
  const mixedLenIdx = new HexSigIndex([eV1, eV2Long]);
  const wasmLonger = mixedLenIdx.matchWasm(armLong, HEXSIG_ARCH_ARM64, {
    wasmExports: makeMockExports([
      { status: 2, confidence: 900, runnerUpConf: 0, candidateCount: 1 },
      { status: 2, confidence: 900, runnerUpConf: 0, candidateCount: 1 },
    ]),
  });
  assert.equal(wasmLonger.verdict, HEXSIG_VERDICT.AUTO_NAME);
  assert.equal(wasmLonger.symbolName, 'longer_v2');
  assert.equal(wasmLonger.score2, 0);
  assert.equal(wasmLonger.margin, 900);
});

test('assertNormalizationMode fails closed across extractHexSig, buildHexSigMatchQuery, and encodeHsig1Pack', async () => {
  const {
    assertNormalizationMode,
    extractHexSig,
  } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { arm64HexSigNormalizer } = await import('../js/targets/architecture/arm64/hexsig-norm.js');

  assert.equal(assertNormalizationMode(undefined), 'legacy');
  assert.equal(assertNormalizationMode('legacy'), 'legacy');
  assert.equal(assertNormalizationMode('cross-toolchain'), 'cross-toolchain');
  for (const bad of ['bogus', null, '', 123, 'LEGACY']) {
    assert.throws(() => assertNormalizationMode(bad), RangeError);
  }

  const arm = wordsToBytes([
    0xa9bf7bfd, 0x910003fd, 0xaa0003e1, 0x91000400,
    0x91000800, 0x91000c00, 0xa8c17bfd, 0xd65f03c0,
    0x10000014, 0xf9400681, 0xd503201f, 0xd65f03c0,
  ]);
  const validSig = extractHexSig(arm, arm64HexSigNormalizer, { normalizerVersion: 2, tailOffset: 32, tailLen: 16 });
  const baseEntry = { ...validSig, symbolName: 'fn_ok', baseConfidence: 900, minFuncLen: arm.length };

  for (const bad of ['bogus', null, '']) {
    assert.throws(
      () => extractHexSig(arm, arm64HexSigNormalizer, { normalizerVersion: 2, normalizationMode: bad, tailOffset: 32, tailLen: 16 }),
      RangeError,
      `extractHexSig must reject normalizationMode=${String(bad)}`,
    );
    assert.throws(
      () => buildHexSigMatchQuery(arm, HEXSIG_ARCH_ARM64, null, null, bad),
      RangeError,
      `buildHexSigMatchQuery must reject normalizationMode=${String(bad)}`,
    );
    assert.throws(
      () => encodeHsig1Pack({ entries: [baseEntry], version: 2, normalizationMode: bad }),
      RangeError,
      `encodeHsig1Pack(packMode) must reject normalizationMode=${String(bad)}`,
    );
    assert.throws(
      () => encodeHsig1Pack({ entries: [{ ...baseEntry, normalizationMode: bad }], version: 2 }),
      RangeError,
      `encodeHsig1Pack(entry.normalizationMode) must reject normalizationMode=${String(bad)}`,
    );
  }
});
