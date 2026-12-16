// PR #9993 lane J1 regressions for js/analysis scanner rows whose historical
// audit hunks were missing from the consolidated branch.
import assert from 'node:assert/strict';
import test from 'node:test';

import { inferArm64Abi } from '../js/analysis/wasm-abi-scanner.js';
import { getHexEngineExports, initHexEngineWasmAsync } from '../js/core/hex-engine-wasm.js';

const words = (list) => new Uint8Array(new Uint32Array(list).buffer);

// PR9993-B7-189: the v1 WASM ABI export (hex_infer_arm64_abi) silently caps a
// body at 4096 instructions. Input: 5000 instruction body (nop..., ret) through
// the real v1 export only. Expected: truncated === true and insnScanned 4096.
// The unmodified PR head reported truncated:false, i.e. a complete scan.
test('PR9993-B7-189: v1 WASM ABI fallback reports the 4096-instruction cap as truncated', async () => {
  await initHexEngineWasmAsync();
  const real = getHexEngineExports();
  assert.equal(typeof real?.hex_infer_arm64_abi, 'function', 'committed engine exports the v1 ABI scanner');
  const v1Only = {
    memory: real.memory,
    hex_infer_arm64_abi: real.hex_infer_arm64_abi,
    hex_engine_scratch_alloc: real.hex_engine_scratch_alloc,
    hex_engine_scratch_reset: real.hex_engine_scratch_reset,
  };
  const body = new Array(5000).fill(0xd503201f);
  body[body.length - 1] = 0xd65f03c0;
  const long = inferArm64Abi(words(body), { arch: 'arm64', wasmExports: v1Only });
  assert.equal(long.engine, 'wasm');
  assert.equal(long.insnScanned, 4096);
  assert.equal(long.truncated, true);

  // Negative control: exactly 4096 instructions is a complete scan.
  const exact = inferArm64Abi(words(body.slice(0, 4095).concat(0xd65f03c0)), { arch: 'arm64', wasmExports: v1Only });
  assert.equal(exact.engine, 'wasm');
  assert.equal(exact.insnScanned, 4096);
  assert.equal(exact.truncated, false);

  // The JS engine already agrees for both lengths.
  assert.equal(inferArm64Abi(words(body), { arch: 'arm64', engine: 'js' }).truncated, true);
  assert.equal(inferArm64Abi(words(body.slice(0, 4095).concat(0xd65f03c0)), { arch: 'arm64', engine: 'js' }).truncated, false);
});

// PR9993-B8-133: countMaskedPrefixMatches (anchor-assisted fallback) referenced
// HEXSIG_ENTRY_FLAGS without importing it, so every anchor candidate threw a
// ReferenceError and the scanner named nothing. Input: a stripped arm64e
// function (pacibsp/sub/stp prologue unlike the zlib entry) whose anchors are
// the three crc32 table constants, scanned against the builtin DB.
// Expected: one AUTO_NAME result 'crc32' (zlib). Unmodified PR head: 0 named.
test('PR9993-B8-133: anchor fallback names a stripped function from its constants', async () => {
  const { buildBuiltinHexSigDb } = await import('../js/analysis/signature/hexsig-db-data.js');
  const { HexSigIndex, HEXSIG_VERDICT } = await import('../js/analysis/signature/hex-sig-index.js');
  const { createHexSigAutoScanner } = await import('../js/analysis/signature/hexsig-auto-scanner.js');
  const db = buildBuiltinHexSigDb();
  const index = new HexSigIndex(db.entries, db.libs);
  const prologue = words([0xd503237f, 0xd10243ff, 0xa9074ff4, 0xa9087bfd, 0x910203fd, 0xd503201f, 0xaa1f03e0, 0xd65f03c0]);
  const scanner = createHexSigAutoScanner({ hexSigIndex: index, matchOpts: { preferWasm: false } });
  const run = (functions) => scanner.run({
    binaryMeta: { arch: 'arm64e', format: 'macho', platform: 'ios' },
    functions,
    readFunctionBytes: async () => prologue,
  });
  const out = await run([{ vaHex: '0x100100700', name: 'sub_100100700', size: 64, constants: [0xedb88320n, 0x77073096n, 0xee0e612cn] }]);
  assert.equal(out.named, 1);
  assert.equal(out.results[0].newName, 'crc32');
  assert.equal(out.results[0].libName, 'zlib');
  assert.equal(out.results[0].verdict, HEXSIG_VERDICT.AUTO_NAME);
  // Negative control: the same bytes without anchors are not named.
  const none = await run([{ vaHex: '0x100100800', name: 'sub_100100800', size: 64 }]);
  assert.equal(none.named, 0);
});

// PR9993-B8-135: gunzipWithLimit must decode every member of a multi-member
// gzip stream (RFC 1952 §2.2) and must not turn a 1-byte non-gzip payload into
// an empty pack. Input: gzip(100 random bytes) || gzip('hello' x 5000).
// Expected: 25,100 bytes equal to the concatenation. Unmodified PR head: 100
// bytes (second member silently dropped) and Uint8Array(0) for [0x41].
// A cut or corrupt member (checked against its CRC32/ISIZE trailer) throws.
test('PR9993-B8-135: hub gunzip keeps every gzip member and rejects 1-byte input', async () => {
  const { gzipSync } = await import('node:zlib');
  const { gunzipWithLimit } = await import('../js/analysis/signature/hexsig-hub-loader.js');
  const first = Uint8Array.from({ length: 100 }, (_, i) => (i * 37 + 11) & 0xff);
  const second = new TextEncoder().encode('hello'.repeat(5000));
  const multi = new Uint8Array([...gzipSync(first), ...gzipSync(second)]);
  const out = gunzipWithLimit(multi, 200000);
  assert.equal(out.length, first.length + second.length);
  assert.deepEqual(out.subarray(0, 100), first);
  assert.deepEqual(out.subarray(100), second);
  assert.throws(() => gunzipWithLimit(new Uint8Array([0x41]), 200000), /truncated or invalid gzip input/);
  assert.throws(() => gunzipWithLimit(new Uint8Array([0x1f]), 200000), /truncated gzip/);
  // Limits still apply across members, and a deflate stream cut mid-block fails closed.
  assert.throws(() => gunzipWithLimit(multi, 25000), RangeError);
  const single = gzipSync(Uint8Array.from({ length: 40000 }, (_, i) => (i * 7919) & 0xff));
  assert.equal(gunzipWithLimit(single, 200000).length, 40000);
  assert.throws(() => gunzipWithLimit(single.subarray(0, single.length >> 1), 200000));
  // The final=false flush alone returned 2,741 of 30,000 bytes for this
  // half-length member; member trailers (CRC32/ISIZE) are verified instead.
  const repetitive = gzipSync(Uint8Array.from({ length: 30000 }, (_, i) => (i * 2654435761) >>> 24));
  assert.equal(gunzipWithLimit(repetitive, 200000).length, 30000);
  assert.throws(() => gunzipWithLimit(repetitive.subarray(0, repetitive.length >> 1), 200000), /trailer|truncated/);
  assert.throws(() => gunzipWithLimit(repetitive.subarray(0, repetitive.length - 8), 200000), /trailer|truncated/);
  const corrupt = Uint8Array.from(repetitive);
  corrupt[corrupt.length - 6] ^= 1;
  assert.throws(() => gunzipWithLimit(corrupt, 200000), /trailer/);
  const cutSecond = new Uint8Array([...gzipSync(first), ...repetitive.subarray(0, repetitive.length - 3)]);
  assert.throws(() => gunzipWithLimit(cutSecond, 200000), /trailer|truncated/);
  // Controls: plain (non-gzip) payloads still pass through unchanged.
  assert.deepEqual(gunzipWithLimit(second.subarray(0, 100), 200000), second.subarray(0, 100));
});

// PR #9993 review 4944223281: a normalized prologue plus a single anchor
// must not resurrect a candidate rejected on its advertised tail checksum.
test('PR9993: anchor and prologue promotions honor each entry’s tail contract', async (t) => {
  const { HexSigIndex, HEXSIG_VERDICT } = await import('../js/analysis/signature/hex-sig-index.js');
  const { HEXSIG_ARCH_X86_64: arch, HEXSIG_ARCH_ARM64, HEXSIG_ENTRY_FLAGS, computeSignatureWindowCRC } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { buildHexSigMatchQuery, createHexSigAutoScanner } = await import('../js/analysis/signature/hexsig-auto-scanner.js');
  const bytes = new Uint8Array(64).fill(0x90);
  bytes.set([0xe8, 1, 2, 3, 4]);
  const q = buildHexSigMatchQuery(bytes, arch);
  const strings = ['shared marker'];
  const entry = { arch, symbolName: 'fixture', libId: 1, strings, pattern: q.pattern, patternHash64: q.patternHash64,
    prologueLen: q.length, mask: new Uint8Array(q.length).fill(255), normalizerVersion: q.normalizerVersion,
    tailOffset: q.tailOffset, tailLen: q.tailLen, crc16: q.crc16 };
  const changed = bytes.slice();
  changed[55] ^= 1;
  assert.notEqual(q.crc16, buildHexSigMatchQuery(changed, arch).crc16);
  const run = async (code, entries, forcedVerdict = null, anchors = strings) => {
    const index = new HexSigIndex(entries);
    if (forcedVerdict != null) index.match = () => ({
      engine: 'wasm', matched: true, entryIndex: 0, symbolName: entry.symbolName, score1: 950,
      margin: 950, verdict: forcedVerdict, wasmResult: { status: 1 },
    });
    const named = [];
    const result = await createHexSigAutoScanner({ hexSigIndex: index, matchOpts: { preferWasm: forcedVerdict != null } }).run({
      binaryMeta: { arch: entries[0].arch }, functions: [{ vaHex: '0x1000', name: 'sub_1000', size: code.length, strings: anchors }],
      readFunctionBytes: async () => code, onNamed: m => named.push(m.newName),
    });
    assert.deepEqual(result.errors, []);
    assert.equal(result.scanned, 1);
    assert.equal(result.named, named.length);
    return named;
  };
  await t.test('unchanged and normalized displacement match, changed tail does not', async () => {
    const relocated = bytes.slice();
    relocated[1] ^= 7;
    assert.deepEqual(await run(bytes, [entry]), ['fixture']);
    assert.deepEqual(await run(relocated, [entry]), ['fixture']);
    assert.deepEqual(await run(changed, [entry]), []);
  });
  await t.test('truncated window or missing checksum cannot be promoted', async () => {
    assert.deepEqual(await run(bytes.subarray(0, 63), [entry]), []);
    assert.deepEqual(await run(bytes, [{ ...entry, crc16: undefined }]), []);
  });
  await t.test('invalid competitor cannot mask a valid non-default tail window', async () => {
    const crc = computeSignatureWindowCRC(changed, arch, 1, 36, 12, 'legacy');
    const valid = { ...entry, symbolName: 'other', normalizerVersion: 1, tailOffset: 36, tailLen: 12,
      crc16: undefined, tailCrc16: crc };
    assert.deepEqual(await run(changed, [entry, valid]), ['other']);
    // A different normalized prologue prevents an exact-index match.
    // Two independent strings plus a partial prefix still support fallback.
    const anchors = [...strings, 'second distinct marker'];
    const fallback = { ...valid, strings: anchors, pattern: valid.pattern.slice() };
    fallback.pattern[18] ^= 1;
    const wrong = { ...fallback, symbolName: 'wrong', tailCrc16: crc ^ 1 };
    assert.notEqual(new HexSigIndex([fallback]).match(buildHexSigMatchQuery(changed, arch),
      { preferWasm: false }).verdict, HEXSIG_VERDICT.AUTO_NAME);
    assert.deepEqual(await run(changed, [wrong, fallback], null, anchors), ['other']);
    assert.deepEqual(await run(changed, [wrong], null, anchors), []);
    assert.deepEqual(await run(changed, [{ ...wrong, tailLen: 0 }], null, anchors), ['wrong']);
  });
  await t.test('ARM64 entry flags select the CRC normalizer, not the query default', async () => {
    const arm = words([0xd503237f, 0xd10243ff, 0xa9074ff4, 0xa9087bfd, 0x910203fd, 0xd503201f,
      0xaa1f03e0, 0xd503201f, 0x10000000, 0x91001c00, 0xd503201f, 0xd65f03c0]);
    const legacy = buildHexSigMatchQuery(arm, HEXSIG_ARCH_ARM64);
    const cross = buildHexSigMatchQuery(arm, HEXSIG_ARCH_ARM64, null, null, 'cross-toolchain');
    assert.notEqual(cross.crc16, legacy.crc16);
    const candidate = { ...entry, arch: HEXSIG_ARCH_ARM64, pattern: cross.pattern, patternHash64: cross.patternHash64,
      tailOffset: cross.tailOffset, tailLen: cross.tailLen, flags: HEXSIG_ENTRY_FLAGS.CROSS_TOOLCHAIN, crc16: cross.crc16 };
    assert.deepEqual(await run(arm, [candidate]), ['fixture']);
    assert.deepEqual(await run(arm, [{ ...candidate, crc16: legacy.crc16 }]), []);
  });
  await t.test('a prologue-only WASM result cannot bypass the same check', async () => {
    assert.deepEqual(await run(changed, [entry], HEXSIG_VERDICT.VENDOR_FOLD_ONLY), []);
    assert.deepEqual(await run(bytes, [entry], HEXSIG_VERDICT.VENDOR_FOLD_ONLY), ['fixture']);
  });
});
