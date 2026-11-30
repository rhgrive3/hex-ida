import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_INSNS,
  linkWasmStructuralHints,
} from '../js/analysis/wasm-xref-linker.js';
import { runWasmStructuralAnalysis } from '../js/analysis/wasm-suite.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';

function encAdrp(rd, pcVa, targetPageVa) {
  const deltaPages = Number((targetPageVa - (pcVa & ~0xFFFn)) >> 12n);
  const imm21 = deltaPages & 0x1FFFFF;
  const immlo = imm21 & 3;
  const immhi = (imm21 >>> 2) & 0x7FFFF;
  return (0x90000000 | (immlo << 29) | (immhi << 5) | (rd & 31)) >>> 0;
}

function encAddImm64(rd, rn, imm12, shift = 0) {
  return (0x91000000 | ((shift & 1) << 22) | ((imm12 & 0xFFF) << 10) | ((rn & 31) << 5) | (rd & 31)) >>> 0;
}

const NOP = 0xD503201F;

function packInsns(words) {
  const u8 = new Uint8Array(words.length * 4);
  const dv = new DataView(u8.buffer);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return u8;
}

test('1. DEFAULT_MAX_INSNS is >= 16_000_000 and default scan covers > 4M instructions without truncation', () => {
  assert.ok(DEFAULT_MAX_INSNS >= 16_000_000, `Expected DEFAULT_MAX_INSNS >= 16_000_000, got ${DEFAULT_MAX_INSNS}`);

  const insnCount = 4_000_002;
  const textVa = 0x100000000n;
  const targetPage = 0x104000000n;
  const tableVa = targetPage + 0x100n;

  const codeBytes = new Uint8Array(insnCount * 4);
  const dv = new DataView(codeBytes.buffer);
  // Place an ADRP + ADD pair past the old 4,000,000 instruction cap.
  const lateIdx = 4_000_000;
  const latePc = textVa + BigInt(lateIdx * 4);
  dv.setUint32(lateIdx * 4, encAdrp(8, latePc, targetPage), true);
  dv.setUint32((lateIdx + 1) * 4, encAddImm64(8, 8, 0x100), true);

  const res = linkWasmStructuralHints({
    codeBytes,
    textVa,
    functions: [{ start: latePc, end: latePc + 16n, name: 'lateConstRefFn' }],
    constTables: [{ va: tableVa, byteLen: 32, kind: 1, elementCount: 8, elemSize: 4, stride: 4 }],
  });

  assert.equal(res.skippedCodeScan, false);
  assert.equal(res.stats.scannedInsns, insnCount);
  assert.equal(res.stats.truncated, false);
  assert.equal(res.stats.constTableLinks, 1);
  assert.equal(res.stats.functionsLinked, 1);
});

test('2. Explicit maxInsns override stops scan early and reports truncated: true', () => {
  const textVa = 0x10000n;
  const pageA = 0x20000n;
  const pageB = 0x21000n;
  const tableA = pageA + 0x40n;
  const tableB = pageB + 0x80n;

  const codeBytes = packInsns([
    encAdrp(8, textVa + 0n, pageA),
    encAddImm64(8, 8, 0x40),
    NOP,
    NOP,
    encAdrp(9, textVa + 16n, pageB),
    encAddImm64(9, 9, 0x80),
  ]);

  const baseOpts = {
    codeBytes,
    textVa,
    functions: [
      { start: textVa, end: textVa + 16n, name: 'fnEarly' },
      { start: textVa + 16n, end: textVa + 32n, name: 'fnLate' },
    ],
    constTables: [
      { va: tableA, byteLen: 32, kind: 1 },
      { va: tableB, byteLen: 32, kind: 2 },
    ],
  };

  // Cap at 2 instructions: links only fnEarly and marks truncated: true.
  const resCap2 = linkWasmStructuralHints({ ...baseOpts, maxInsns: 2 });
  assert.equal(resCap2.skippedCodeScan, false);
  assert.equal(resCap2.stats.scannedInsns, 2);
  assert.equal(resCap2.stats.truncated, true);
  assert.equal(resCap2.stats.constTableLinks, 1);
  assert.ok(resCap2.byFunction['0x10000']);
  assert.equal(resCap2.byFunction['0x10010'], undefined);

  // Cap at 0 instructions: scans 0 and marks truncated: true (since buffer has 6 insns).
  const resCap0 = linkWasmStructuralHints({ ...baseOpts, maxInsns: 0 });
  assert.equal(resCap0.skippedCodeScan, false);
  assert.equal(resCap0.stats.scannedInsns, 0);
  assert.equal(resCap0.stats.truncated, true);
  assert.equal(resCap0.stats.constTableLinks, 0);

  // Fractional cap floors to integer.
  const resCapFrac = linkWasmStructuralHints({ ...baseOpts, maxInsns: 3.9 });
  assert.equal(resCapFrac.stats.scannedInsns, 3);
  assert.equal(resCapFrac.stats.truncated, true);
});

test('3. truncated is false when code fits within explicit or default cap (including exact boundary)', () => {
  const textVa = 0x10000n;
  const pageA = 0x20000n;
  const pageB = 0x21000n;
  const tableA = pageA + 0x40n;
  const tableB = pageB + 0x80n;

  const codeBytes = packInsns([
    encAdrp(8, textVa + 0n, pageA),
    encAddImm64(8, 8, 0x40),
    NOP,
    NOP,
    encAdrp(9, textVa + 16n, pageB),
    encAddImm64(9, 9, 0x80),
  ]);

  const baseOpts = {
    codeBytes,
    textVa,
    functions: [
      { start: textVa, end: textVa + 16n, name: 'fnEarly' },
      { start: textVa + 16n, end: textVa + 32n, name: 'fnLate' },
    ],
    constTables: [
      { va: tableA, byteLen: 32, kind: 1 },
      { va: tableB, byteLen: 32, kind: 2 },
    ],
  };

  for (const maxInsns of [6, 10, undefined]) {
    const res = linkWasmStructuralHints({ ...baseOpts, maxInsns });
    assert.equal(res.skippedCodeScan, false);
    assert.equal(res.stats.scannedInsns, 6);
    assert.equal(res.stats.truncated, false);
    assert.equal(res.stats.constTableLinks, 2);
  }
});

test('4. Invalid maxInsns values fall back to DEFAULT_MAX_INSNS and skipped scan reports truncated: false', () => {
  const textVa = 0x10000n;
  const pageA = 0x20000n;
  const tableA = pageA + 0x40n;
  const codeBytes = packInsns([
    encAdrp(8, textVa + 0n, pageA),
    encAddImm64(8, 8, 0x40),
  ]);

  const baseOpts = {
    codeBytes,
    textVa,
    functions: [{ start: textVa, end: textVa + 16n, name: 'fnA' }],
    constTables: [{ va: tableA, byteLen: 32, kind: 1 }],
  };

  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, '1']) {
    const res = linkWasmStructuralHints({ ...baseOpts, maxInsns: invalid });
    assert.equal(res.stats.scannedInsns, 2);
    assert.equal(res.stats.truncated, false);
    assert.equal(res.stats.constTableLinks, 1);
  }

  // Skipped code scan (non-ARM64) reports truncated: false and scannedInsns: 0.
  const resSkipped = linkWasmStructuralHints({ ...baseOpts, arch: 'x86_64', maxInsns: 1 });
  assert.equal(resSkipped.skippedCodeScan, true);
  assert.equal(resSkipped.stats.scannedInsns, 0);
  assert.equal(resSkipped.stats.truncated, false);
});

const RET = 0xD65F03C0;

function makeFloat32ConstTableBytes(count = 8) {
  const bytes = new Uint8Array(count * 4);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) {
    dv.setFloat32(i * 4, (i + 1) * 0.25, true);
  }
  return bytes;
}

test('5. runWasmStructuralAnalysis propagates xrefMaxInsns and surfaces out.xrefLinks.stats.truncated === true', () => {
  const textVa = 0x10000n;
  const pageA = 0x20000n;
  const pageB = 0x21000n;
  const tableA = pageA + 0x40n;
  const tableB = pageB + 0x80n;

  const codeBytes = packInsns([
    encAdrp(8, textVa + 0n, pageA),
    encAddImm64(8, 8, 0x40),
    NOP,
    NOP,
    encAdrp(9, textVa + 16n, pageB),
    encAddImm64(9, 9, 0x80),
    RET,
  ]);

  const baseOpts = {
    arch: 'arm64',
    codeBytes,
    textVa,
    dataSections: [
      { name: '__TEXT.__const_a', bytes: makeFloat32ConstTableBytes(8), va: tableA },
      { name: '__TEXT.__const_b', bytes: makeFloat32ConstTableBytes(8), va: tableB },
    ],
    functions: [
      { start: textVa, end: textVa + 16n, name: 'fnEarly' },
      { start: textVa + 16n, end: textVa + 24n, name: 'fnLate' },
      { start: textVa + 24n, end: textVa + 28n, name: 'fnRetStub' },
    ],
  };

  const outTrunc = runWasmStructuralAnalysis({ ...baseOpts, xrefMaxInsns: 2 });
  assert.ok(outTrunc.xrefLinks, 'Expected out.xrefLinks to be populated');
  assert.equal(outTrunc.xrefLinks.stats.scannedInsns, 2);
  assert.equal(outTrunc.xrefLinks.stats.truncated, true);
  assert.equal(outTrunc.xrefLinks.stats.constTableLinks, 1);
  assert.ok(outTrunc.xrefLinks.byFunction['0x10000']);
  assert.equal(outTrunc.xrefLinks.byFunction['0x10010'], undefined);

  // tinyFunctions is computed cleanly and exposed both on out and on virtualTree.
  assert.ok(outTrunc.tinyFunctions, 'Expected out.tinyFunctions to be populated');
  assert.equal(outTrunc.tinyFunctions.byAddress.get(textVa + 24n)?.kind, 'ret-only');
  assert.strictEqual(outTrunc.virtualTree?.tinyFunctions, outTrunc.tinyFunctions);

  // Without xrefMaxInsns override, all 7 instructions are scanned without truncation.
  const outFull = runWasmStructuralAnalysis(baseOpts);
  assert.ok(outFull.xrefLinks);
  assert.equal(outFull.xrefLinks.stats.scannedInsns, 7);
  assert.equal(outFull.xrefLinks.stats.truncated, false);
  assert.equal(outFull.xrefLinks.stats.constTableLinks, 2);
});

test('6. V6Workbench stores, exposes, and clears getTinyFunctions() on null and binary switch', () => {
  const wb = new V6Workbench({});
  assert.equal(wb.getTinyFunctions(), null);

  const textVa = 0x10000n;
  const codeBytes = packInsns([RET]);
  const wasmAnalysis = runWasmStructuralAnalysis({
    arch: 'arm64',
    codeBytes,
    textVa,
    functions: [{ start: textVa, end: textVa + 4n, name: 'sub_10000' }],
  });
  assert.ok(wasmAnalysis.tinyFunctions, 'Expected runWasmStructuralAnalysis to classify RET stub');

  const ingested = wb.ingestWasmAnalysis(wasmAnalysis);
  assert.equal(ingested.ok, true);
  assert.equal(ingested.counts.tinyFunctions, 1);
  assert.strictEqual(wb.getTinyFunctions(), wasmAnalysis.tinyFunctions);
  assert.equal(wb.getTinyFunctions().byAddress.get(textVa)?.kind, 'ret-only');

  // Clear on ingestWasmAnalysis(null)
  const cleared = wb.ingestWasmAnalysis(null);
  assert.equal(cleared.ok, false);
  assert.equal(cleared.counts.tinyFunctions, 0);
  assert.equal(wb.getTinyFunctions(), null);

  // Re-ingest and verify binary switch clears immediately
  wb.onBinaryReady({ sha256: 'binary-tiny-A' });
  wb.ingestWasmAnalysis(wasmAnalysis);
  assert.strictEqual(wb.getTinyFunctions(), wasmAnalysis.tinyFunctions);

  wb.onBinaryReady({ sha256: 'binary-tiny-B' });
  assert.equal(wb.getTinyFunctions(), null);
});
