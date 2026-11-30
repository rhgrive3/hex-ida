import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyTinyFunction } from '../js/analysis/tiny-func-classifier.js';
import { explainDecompiledLine } from '../js/decompiler/line-notes.js';

function arm64Bytes(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

test('R22-T03-1: classifyTinyFunction rejects unallocated 32-bit MOVZ/MOVN/MOVK hw>=2 and ORR N=1', () => {
  // Unallocated 32-bit MOVZ W0, #0, LSL #32 (0x52C00000); RET
  assert.equal(
    classifyTinyFunction({ bytes: arm64Bytes([0x52c00000, 0xd65f03c0]), size: 8, arch: 'arm64' }).kind,
    'tiny',
  );
  // Unallocated 32-bit MOVN W0, #0, LSL #32 (0x12C00000); RET
  assert.equal(
    classifyTinyFunction({ bytes: arm64Bytes([0x12c00000, 0xd65f03c0]), size: 8, arch: 'arm64' }).kind,
    'tiny',
  );
  // Valid MOVZ W0, #0 + Unallocated 32-bit MOVK W0, #0, LSL #32 (0x72C00000); RET
  assert.equal(
    classifyTinyFunction({ bytes: arm64Bytes([0x52800000, 0x72c00000, 0xd65f03c0]), size: 12, arch: 'arm64' }).kind,
    'tiny',
  );
  // Unallocated 32-bit ORR W0, WZR, imm with N=1 (0x324003E0); RET
  assert.equal(
    classifyTinyFunction({ bytes: arm64Bytes([0x324003e0, 0xd65f03c0]), size: 8, arch: 'arm64' }).kind,
    'tiny',
  );

  // Valid controls must remain const-ret
  assert.equal(
    classifyTinyFunction({ bytes: arm64Bytes([0x52a00020, 0xd65f03c0]), size: 8, arch: 'arm64' }).kind,
    'const-ret',
  );
  assert.equal(
    classifyTinyFunction({ bytes: arm64Bytes([0xd2c00020, 0xd65f03c0]), size: 8, arch: 'arm64' }).kind,
    'const-ret',
  );
  assert.equal(
    classifyTinyFunction({ bytes: arm64Bytes([0x320003e0, 0xd65f03c0]), size: 8, arch: 'arm64' }).kind,
    'const-ret',
  );
});

test('R22-T07-1: explainDecompiledLine runs in linear time on long semicolon chains without return (no ReDoS)', () => {
  const adversarial = `if (x) { ${'a = 1; '.repeat(500)}b = 2; }`;
  const t0 = performance.now();
  const res = explainDecompiledLine(adversarial);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Expected linear-time execution (<50ms), took ${elapsedMs.toFixed(2)}ms`);
  assert.equal(res?.en, 'when x is not 0: run it');

  // Matching behavior preserved
  assert.equal(explainDecompiledLine('if (x) { a = 1; return 0; }')?.en, 'when x is not 0: return 0 and leave');
  assert.equal(explainDecompiledLine('if (x) return 1;')?.en, 'when x is not 0: return 1 and leave');
});
