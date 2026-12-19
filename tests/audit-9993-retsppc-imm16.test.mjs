// Regression PR9993-B8-98-JS (ledger row 98 follow-up; C++ fix in
// cpp/src/targets/arm64_decode.cpp, cpp/tests/test_pr9993_c2_contracts_native.cpp).
// RETAASPPC/RETABSPPC <label> encode M at bit 21 and imm16 in bits 20..5
// (llvm-mc-18 -mattr=+pauth-lr: 0x5500201f = retaasppc #-1024,
// 0x553fffff = retabsppc #-262140). The JS mask 0xffdfe01f required
// imm16[15:8] == 0, so these words were not returns: classifyWord did not
// report RET, and the stripped-noreturn probe in function-end-proof walked
// past the return into a later BRK and closed the caller's path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { proveFunctionEnd } from '../js/analysis/function-end-proof.js';
import { buildSemanticModel } from '../js/blocks.js';

await import('../js/words.js');
const W = globalThis.Words;

const RETSPPC = [
  [0x5500001f, 'retaasppc #0'],
  [0x5500003f, 'retaasppc #-4'],
  [0x5500201f, 'retaasppc #-1024'],
  [0x551fffff, 'retaasppc #-262140'],
  [0x5520001f, 'retabsppc #0'],
  [0x553fffff, 'retabsppc #-262140'],
];
// Neighbouring non-RET encodings: top bits differ or Rt-field != 11111.
const NOT_RETSPPC = [0x5540001f, 0x5500201e, 0x5480001f, 0x5600001f];

test('PR9993-B8-98-JS: every RETAASPPC/RETABSPPC imm16 classifies as RET', () => {
  for (const [w, text] of RETSPPC) {
    assert.equal(W.isRet(w), true, text);
    assert.equal(W.classifyWord(w), W.KIND.RET, text);
  }
  for (const w of NOT_RETSPPC) assert.equal(W.isRet(w), false, `0x${w.toString(16)}`);
});

function u32le(words) {
  const out = new Uint8Array(words.length * 4);
  words.forEach((w, i) => { out[i * 4] = w & 0xff; out[i * 4 + 1] = (w >>> 8) & 0xff; out[i * 4 + 2] = (w >>> 16) & 0xff; out[i * 4 + 3] = (w >>> 24) & 0xff; });
  return out;
}

test('PR9993-B8-98-JS: a callee returning via retaasppc #-1024 is not a stripped noreturn', () => {
  const callee = 0x2000n;
  const raw = [
    { row: 0, address: 0x1000n, mn: 'bl', ops: '#0x2000', callTarget: callee },
    { row: 1, address: 0x1004n, mn: 'mov', ops: 'x0, #1' },
    { row: 2, address: 0x1008n, mn: 'ret', ops: '' },
  ];
  const model = buildSemanticModel(raw, {
    startRow: 0, endRow: 2, name: 'caller', symbolFor: () => null,
    rowOfAddress: (a) => { const d = BigInt(a) - 0x1000n; return d >= 0n && d < 12n && d % 4n === 0n ? Number(d / 4n) : null; },
  });
  for (const r of model.instructions ?? []) if (r.address === 0x1000n) r.callTarget = callee;
  const range = (retWord) => ({
    ok: true, start: 0x1000n, end: 0x100cn, function: { start: 0x1000n, end: null },
    complete: false, reason: 'function-end-unproven', provenance: 'executable-region+analysis-window',
    // callee: return, then an unrelated trap that must not be reached.
    region: { vmAddr: callee, bytes: u32le([retWord, 0xd4200020]) },
  });
  // Control: an ordinary RET callee already returns, so the caller ends at its own ret.
  const control = proveFunctionEnd(model, range(0xd65f03c0));
  assert.equal(control.proven, true);
  assert.equal(control.provenEnd, 0x100cn);
  const proof = proveFunctionEnd(model, range(0x5500201f));
  assert.equal(proof.proven, true);
  assert.equal(proof.provenEnd, 0x100cn, 'the retaasppc callee returns; the caller must not end at the bl');
});
