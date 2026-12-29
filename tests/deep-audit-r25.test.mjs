import assert from 'node:assert/strict';
import test from 'node:test';

import '../js/words.js';
import '../js/address-provenance.js';
import { SparseByteBuffer } from '../js/binary/source-reader.js';
import { ByteView } from '../js/binary/reader.js';
import {
  normalizeExternalSymbol,
  knownCallPrototype,
  knownCallSignature,
} from '../js/decompiler/call-prototypes.js';
import {
  postprocessWasmGeneralC,
  wasmCreateArm64ProgramScanSession,
} from '../js/core/hex-engine-bridge.js';
import {
  initHexEngineWasmAsync,
  getHexEngineExports,
} from '../js/core/hex-engine-wasm.js';
import {
  swiftUnwrapArm64ThunkBatch,
  swiftResolveVtableLabelsBatch,
  SWIFT_THUNK_MODE_INIT,
} from '../js/core/bridge-swift.js';
import { exportHtmlReport } from '../js/ui/html-report-exporter.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';
import { buildSemanticModel } from '../js/blocks.js';
import { buildValues, render } from '../js/expr.js';

// ── WS-3: AddressProvenance + WASM entryKills parity ──────────────────────────
test('WS-3: AddressProvenance exposes branchEntryCount & entryKillsSnapshot, and WASM scan enforces entryKills', async () => {
  const { AddressProvenance, Words } = globalThis;
  assert.ok(AddressProvenance && typeof AddressProvenance.create === 'function');
  const prov = AddressProvenance.create({
    words: Words,
    entryKills: new Map([[0x1008n, new Set([8])]]),
  });
  assert.equal(prov.branchEntryCount, 0);
  const snap = prov.entryKillsSnapshot();
  assert.ok(snap instanceof Map && snap.get(0x1008n)?.has(8));

  await initHexEngineWasmAsync();
  const session = wasmCreateArm64ProgramScanSession({
    start: 0x1000n,
    end: 0x1010n,
    entryKills: snap,
  });
  assert.ok(session, 'WASM ARM64 scan session must initialize');
  try {
    // 0x1000: ADRP x8, #0x1000 (page 0x2000) = 0xB0000008
    // 0x1004: NOP = 0xD503201F
    // 0x1008: ADD x8, x8, #0x40 = 0x91010108 (entryKill on x8 at 0x1008!)
    // 0x100C: RET = 0xD65F03C0
    const words = new Uint32Array([0xB0000008, 0xD503201F, 0x91010108, 0xD65F03C0]);
    const refs = [];
    session.scanChunk(words, words.length, (sub) => {
      if (sub?.refs) refs.push(...sub.refs);
    });
    const refsTo2040 = refs.filter((r) => BigInt(r.target) === 0x2040n);
    assert.equal(refsTo2040.length, 0, 'killed x8 at entry 0x1008 must not resolve ADRP+ADD ref');
  } finally {
    session.dispose();
  }
});

// ── WS-4: SparseByteBuffer viewAt, _lastChunk invalidation, ByteView.findZero ─
test('WS-4: SparseByteBuffer viewAt handles BigInt offsets, LRU eviction clears _lastChunk, and ByteView.findZero spans chunks', () => {
  const buf = new SparseByteBuffer(64n, { maxCachedBytes: 32 });
  const c1 = new Uint8Array([0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
    0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x50]);
  buf.add(0n, c1);
  const v1 = buf.viewAt(4n, 4n);
  assert.equal(v1.view.getUint32(v1.offset, true), 0x48474645);
  assert.ok(buf._lastChunk !== null, '_lastChunk should be populated after viewAt');

  // Adding 2 more 16-byte chunks forces LRU eviction of chunk 1 (maxCachedBytes = 32)
  const c2 = new Uint8Array(16).fill(0x5a);
  c2[15] = 0; // NUL at offset 31
  buf.add(16n, c2);
  const c3 = new Uint8Array(16).fill(0x5b);
  buf.add(32n, c3);
  assert.equal(buf._lastChunk, null, '_lastChunk must be cleared after add/evictLRU');

  // Reading from evicted offset 0 must throw BINARY_SOURCE_RANGE_MISSING (not stale _lastChunk!)
  assert.throws(() => buf.viewAt(0n, 4n), (err) => err?.code === 'BINARY_SOURCE_RANGE_MISSING');

  // ByteView.findZero finds NUL in cached chunk 2 without allocating a full tail slice
  const bv = new ByteView(buf, { littleEndian: true });
  assert.equal(bv.findZero(16, 48), 31);
});

// ── WS-5: call-prototypes ObjC/Swift/GCD + ___stack_chk_fail + msgSend$0 + sret ─
test('WS-5: call-prototypes exposes ARC/Swift/GCD signatures, ___stack_chk_fail arity 0, and objc_copyWeak is void', () => {
  assert.equal(normalizeExternalSymbol('___stack_chk_fail'), 'stack_chk_fail');
  const chkProto = knownCallPrototype('___stack_chk_fail');
  assert.ok(chkProto && chkProto.arity === 0);

  const copyWeakSig = knownCallSignature('_objc_copyWeak');
  assert.ok(copyWeakSig, 'objc_copyWeak signature must exist');
  assert.equal(copyWeakSig.retType, 'void');
  assert.equal(copyWeakSig.arity, 2);

  const retainSig = knownCallSignature('_objc_retainAutoreleasedReturnValue');
  assert.ok(retainSig);
  assert.equal(retainSig.arity, 1);

  const swiftRelease = knownCallSignature('_swift_release');
  assert.ok(swiftRelease);
  assert.equal(swiftRelease.retType, 'void');
  assert.equal(swiftRelease.arity, 1);
});

test('WS-5: postprocessWasmGeneralC resolves 0-colon objc_msgSend$length as 1-arg x0, preserves sret x8, and handles void ARC calls', () => {
  const symMap = new Map([
    [0x100020000n, '_objc_msgSend$length'],
    [0x100020010n, '_objc_msgSend$bounds'],
    [0x100020020n, '_objc_release'],
  ]);
  const symbolFor = (addr) => symMap.get(BigInt(addr)) || null;

  // #10201: only a1..a8 parameter copies witness the receiver. An a0
  // initializer must not manufacture a proven receiver for $length.
  const cNormal = [
    'uint64_t f(uint64_t a0) {',
    '  uint64_t x0 = a0;',
    '  x0 = sub_100020000(/* arguments unknown */);',
    '  return x0;',
    '}',
  ].join('\n');
  const missing = postprocessWasmGeneralC(cNormal, { symbolFor });
  assert.equal(missing.hasUnprovenCallArgs, true);
  assert.match(missing.text, /sub_100020000\(\/\* arguments unknown \*\/\)/);
  assert.doesNotMatch(missing.text, /_objc_msgSend_length\(/);
  const outNormal = postprocessWasmGeneralC(cNormal.replaceAll('a0', 'a1'), { symbolFor });
  assert.match(outNormal.text, /extern uint64 _objc_msgSend_length\(uint64\);/);
  assert.match(outNormal.text, /_objc_msgSend_length\(x0\)/, '0-colon msgSend stub should get 1 arg (x0)');
  assert.equal(outNormal.hasUnprovenCallArgs, false);

  const cSret = [
    'uint64_t f(uint64_t a0, uint64_t a1) {',
    '  x8 = a1;',
    '  x0 = a0;',
    '  x0 = sub_100020010(/* arguments unknown */);',
    '  return x0;',
    '}',
  ].join('\n');
  const outSret = postprocessWasmGeneralC(cSret, { symbolFor });
  assert.match(outSret.text, /x8 = a1;/);
  assert.match(outSret.text, /x0 = _objc_msgSend_bounds\(x0\);/);
  assert.equal(outSret.hasUnprovenCallArgs, true, 'sret x8-preceded 0-colon msgSend must remain unproven (partial)');

  const cVoid = [
    'uint64_t f(uint64_t a0) {',
    '  uint64_t x0 = a0;',
    '  x0 = sub_100020020(/* arguments unknown */);',
    '  return 0;',
    '}',
  ].join('\n');
  const outVoid = postprocessWasmGeneralC(cVoid, { symbolFor });
  assert.match(outVoid.text, /objc_release\(x0\);/);
  assert.ok(!outVoid.text.includes('x0 = objc_release('), 'void ARC callee must not assign return value to x0');
});

// ── WS-6: HEX-SIG C++ fixes (T05-3 alignment guard in normalize_arm64/x64) ────
test('WS-6: WASM hex_hexsig_normalize_arm64/x64 reject unaligned out_hash64 pointers with HEX_ERR_INVALID_ARG', async () => {
  await initHexEngineWasmAsync();
  const ex = getHexEngineExports();
  assert.ok(ex, 'WASM exports must be available');
  ex.hex_engine_scratch_reset();
  const ptr = ex.hex_engine_scratch_alloc(128);
  assert.ok(ptr > 0);
  const u8 = new Uint8Array(ex.memory.buffer, ptr, 128);
  u8.fill(0);
  const dv = new DataView(ex.memory.buffer, ptr, 128);
  for (let i = 0; i < 4; i++) dv.setUint32(i * 4, 0xD503201F, true);
  const outNorm = ptr + 16;
  const unalignedHash = ptr + 49; // intentionally misaligned (not 8-byte aligned)
  const rcArm = ex.hex_hexsig_normalize_arm64(ptr, 16, outNorm, 32, unalignedHash);
  assert.equal(rcArm, 1, 'unaligned out_hash64 must return HEX_ERR_INVALID_ARG (1) on ARM64');
  const rcX64 = ex.hex_hexsig_normalize_x64(ptr, 16, outNorm, 32, unalignedHash);
  assert.equal(rcX64, 1, 'unaligned out_hash64 must return HEX_ERR_INVALID_ARG (1) on x64');
});

// ── WS-7: Swift WASM fixes (T06-1 128-bit STR Qt, T06-2 >2048 initOffset) ────
test('WS-7: Swift vtable batch preserves initOrdinal monotonically across 2048-item chunk boundary', async () => {
  // Swift MethodDescriptorFlags kind=1 (init) in low 4 bits
  const methods = [];
  for (let i = 0; i < 2055; i++) {
    methods.push({ flags: 1 });
  }
  const out = await swiftResolveVtableLabelsBatch(methods);
  assert.ok(out, 'WASM vtable batch should succeed');
  assert.equal(out.length, 2055);
  assert.equal(out[0].initOrdinal, 0);
  assert.equal(out[2047].initOrdinal, 2047);
  assert.equal(out[2048].initOrdinal, 2048, 'second batch must continue initOrdinal from 2048, not reset to 0');
  assert.equal(out[2054].initOrdinal, 2054);
});

test('WS-7: Swift thunk unwrap accepts 128-bit SIMD STR Qt store to allocated self (x0)', async () => {
  // 0x1000: BL +0x100 (alloc) -> 0x94000040
  // 0x1004: STR q0, [x0, #0x10] -> 0x3D800400 (128-bit SIMD unsigned-imm store, rn=0)
  // 0x1008: RET -> 0xD65F03C0
  const code = new Uint8Array(12);
  const dv = new DataView(code.buffer);
  dv.setUint32(0, 0x94000040, true);
  dv.setUint32(4, 0x3D800400, true);
  dv.setUint32(8, 0xD65F03C0, true);
  const out = await swiftUnwrapArm64ThunkBatch(
    code,
    [{ thunkVa: 0x1000n, codeOff: 0, codeLen: 12, mode: SWIFT_THUNK_MODE_INIT }],
    [],
    0,
  );
  assert.ok(out && out.length === 1);
  assert.equal(out[0].targetVa, null, 'inline alloc+STR Qt+RET init thunk returns null targetVa (rejected inline init, not misclassified as forwarder)');
});

// ── WS-8: HTML report exporter handles >125k rows without RangeError ──────────
test('WS-8: exportHtmlReport renders 130,000+ rows using join without call-stack RangeError', () => {
  const functions = [];
  for (let i = 0; i < 130000; i++) {
    functions.push({ address: 0x100000n + BigInt(i * 4), name: `fn_${i}`, size: 4 });
  }
  const res = exportHtmlReport(
    { fileInfo: { name: 'huge.bin', arch: 'arm64' }, functions },
    { maxBytes: 64 * 1024 * 1024 },
  );
  assert.equal(typeof res.html, 'string');
  assert.ok(res.html.includes('fn_0'));
  assert.ok(res.html.includes('fn_129999'));
});

// ── WS-9 & WS-10: idaStyleText end-to-end (Form B else + paren-depth-0) ──────
test('WS-9 & WS-10: idaStyleText preserves Form B else branch and nested if semantics', () => {
  const srcTernary = [
    'int64_t f(int64_t a0) {',
    '  int64_t x1 = 0;',
    '  if (a0 == 0) {',
    '    x1 = 10;',
    '  } else if (a0 == 1) {',
    '    x1 = 20;',
    '  } else {',
    '    x1 = 30;',
    '  }',
    '  return x1;',
    '}',
  ].join('\n');
  const outTernary = idaStyleText(srcTernary).code;
  assert.ok(outTernary.includes('30'), 'else branch value 30 must be preserved');
  assert.ok(outTernary.includes('20'), 'else-if branch value 20 must be preserved');
  assert.ok(outTernary.includes('10'), 'if branch value 10 must be preserved');

  // Guarded goto-style nested condition with top-level || inside &&
  const srcCond = [
    'int64_t g(int64_t a0, int64_t a1, int64_t a2) {',
    '  int64_t x0 = 0;',
    '  if (a0 || a1) {',
    '    if (a2) {',
    '      goto L_done;',
    '    }',
    '  }',
    '  x0 = 1;',
    'L_done:',
    '  return x0;',
    '}',
  ].join('\n');
  const outCond = idaStyleText(srcCond).code;
  assert.ok(!outCond.includes('a0 || a1 && a2'), 'must never emit unparenthesized a0 || a1 && a2');
});

// ── Cross-binary accuracy: expr.js natural-loop invariant constant preservation ─
test('Cross-binary expr: preserves hoisted magic 0x66666667 for / 10 in reducible loop; kills overwritten, caller-saved, and irreducible loop regs', () => {
  const buildModel = (rows) => {
    const base = 0x1000n;
    const raw = rows.map((r, row) => ({
      row,
      address: base + BigInt(row * 4),
      mn: r.mn,
      ops: r.ops ?? '',
    }));
    const rowByAddr = new Map(raw.map((r) => [r.address.toString(), r.row]));
    return buildSemanticModel(raw, {
      startRow: 0,
      endRow: raw.length - 1,
      rowOfAddress: (a) => rowByAddr.get(BigInt(a).toString()) ?? null,
      addrOfRow: (row) => raw[row]?.address ?? null,
      symbolFor: () => null,
      name: 'loop_const_test',
    });
  };

  // Reducible loop: x19 = 0x66666667 (hoisted & loop-invariant), x20 = 42 (overwritten in loop),
  // x9 = 99 (caller-saved & clobbered by bl in loop).
  const reducibleModel = buildModel([
    { mn: 'movz', ops: 'w19, #0x6667' },        // 0: 0x1000
    { mn: 'movk', ops: 'w19, #0x6666, lsl #16' }, // 1: 0x1004 -> x19 = 0x66666667
    { mn: 'movz', ops: 'w20, #0x2a' },          // 2: 0x1008 -> x20 = 42
    { mn: 'movz', ops: 'w9, #0x63' },           // 3: 0x100c -> x9 = 99
    { mn: 'smull', ops: 'x8, w0, w19' },        // 4: 0x1010 (loop header)
    { mn: 'asr', ops: 'x8, x8, #34' },          // 5: 0x1014
    { mn: 'add', ops: 'x8, x8, x8, lsr #63' },  // 6: 0x1018 -> w0 / 10
    { mn: 'add', ops: 'w20, w20, #1' },         // 7: 0x101c (writes x20 inside loop)
    { mn: 'bl', ops: '#0x2000' },               // 8: 0x1020 (clobbers caller-saved x0..x17)
    { mn: 'subs', ops: 'w0, w0, #1' },          // 9: 0x1024
    { mn: 'b.ne', ops: '#0x1010' },             // 10: 0x1028 (back-edge to row 4)
    { mn: 'ret', ops: '' },                     // 11: 0x102c
  ]);
  const vgRed = buildValues(reducibleModel);
  const magicAtHeader = vgRed.at(4, 'x19');
  assert.equal(magicAtHeader?.k, 'const', 'loop-invariant callee-saved const x19 must be preserved at loop header');
  assert.equal(magicAtHeader?.v, 0x66666667n);
  const divExpr = render(vgRed.defAt(6, 'x8'));
  assert.match(divExpr, /\/ 10\b/, `expected magic division / 10 inside loop, got: ${divExpr}`);
  assert.notEqual(vgRed.at(4, 'x20')?.k, 'const', 'loop-overwritten register x20 must NOT stay const at loop header');
  assert.notEqual(vgRed.at(4, 'x9')?.k, 'const', 'caller-saved register x9 clobbered by bl in loop must NOT stay const');

  // Irreducible loop: entry block 0 branches directly to row 5 (loop body), bypassing header row 3
  const irredModel = buildModel([
    { mn: 'movz', ops: 'w19, #0x6667' },          // 0: 0x1000
    { mn: 'movk', ops: 'w19, #0x6666, lsl #16' }, // 1: 0x1004
    { mn: 'cbnz', ops: 'w1, #0x1014' },           // 2: 0x1008 -> second loop entry at row 5
    { mn: 'add', ops: 'w0, w0, #1' },             // 3: 0x100c (header)
    { mn: 'nop', ops: '' },                       // 4: 0x1010
    { mn: 'subs', ops: 'w0, w0, #1' },            // 5: 0x1014 (second entry)
    { mn: 'b.ne', ops: '#0x100c' },               // 6: 0x1018 (back-edge to row 3)
    { mn: 'ret', ops: '' },                       // 7: 0x101c
  ]);
  const vgIrred = buildValues(irredModel);
  assert.notEqual(vgIrred.at(3, 'x19')?.k, 'const', 'irreducible loop must NOT preserve hoisted const at header');
});
