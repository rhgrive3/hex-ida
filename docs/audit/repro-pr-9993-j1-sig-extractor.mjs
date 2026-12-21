// PR #9993 lane J1 replay: ledger row 125 (B8) for
// js/analysis/signature/hex-sig-extractor.js (scoreHexSigPair and
// computeNormalizedTailCrc16).
//
// B8 made scoreHexSigPair total over partial fingerprints:
//   - null/undefined fingerprints no longer throw;
//   - two all-zero simhashes no longer count as 64 identical bits;
//   - minhash lanes are compared only when both sides have >= 4 lanes
//     (missing lanes used to read as `undefined >>> 0 === 0` "hits");
//   - L2 structure is scored only when both sides carry L2 data (two empty
//     fingerprints used to get sL2 = 90 and the L2 layer bit);
//   - computeNormalizedTailCrc16 rejects non-safe-integer windows.
// It also skipped the op-profile term when either side lacked l1OpProfile32.
// That last hunk was removed again by aa144ee2e, because the pre-existing
// contract tests/wave3-hexsig-til-analyze.test.mjs (#9765, older than the PR)
// scores profile-less fingerprints with profPart 30. Restoring the B8 hunk
// makes that test fail (3 !== 1, line 150), and every production producer
// (extractHexSig, decodeFingerprint64, the builtin DB defaults) always sets
// l1OpProfile32. The replay therefore checks that live equals the pre-PR base
// on that input (contract_reconciled) instead of the B8 source.
//
// Usage: node docs/audit/repro-pr-9993-j1-sig-extractor.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';
import { arm64HexSigNormalizer } from '../../js/targets/architecture/arm64/hexsig-norm.js';

const PATH = 'js/analysis/signature/hex-sig-extractor.js';
const { base, source } = BATCH[8];
const SIM = 0x0123456789abcdefn;
const MH = [11, 22, 33, 44];

function run(m) {
  const safe = (fn) => { try { return fn(); } catch (e) { return `throw:${e.constructor.name}`; } };
  const code = new Uint8Array(64).map((_, i) => (i * 37 + 5) & 0xff);
  return {
    // Positive cases: B8 semantics that live must keep.
    'null-query-no-throw': safe(() => m.scoreHexSigPair(null, { l1Simhash64: SIM }).total) === 0,
    'zero-simhash-no-false-l1': safe(() => m.scoreHexSigPair({ l1Simhash64: 0n }, { l1Simhash64: 0n }).sL1) === 0,
    'short-minhash-no-phantom-hits': safe(() => m.scoreHexSigPair(
      { l1Simhash64: SIM, l1Minhash: [7], l1OpProfile32: 0 },
      { l1Simhash64: SIM, l1Minhash: [7], l1OpProfile32: 0 }).sL1) === 220 + 30,
    'no-l2-data-no-l2-score': safe(() => {
      const r = m.scoreHexSigPair({ l1Simhash64: SIM }, { l1Simhash64: SIM });
      return r.sL2 === 0 && (r.layerMask & 2) === 0;
    }) === true,
    'tail-crc-nan-offset-rejected': safe(() => m.computeNormalizedTailCrc16(code, arm64HexSigNormalizer, Number.NaN, 8)) === 0,
    'tail-crc-fractional-offset-rejected': safe(() => m.computeNormalizedTailCrc16(code, arm64HexSigNormalizer, 1.5, 8)) === 0,
    // Negative controls: complete fingerprints and integral windows unchanged.
    'control-full-fingerprint-score': safe(() => {
      const fp = { l1Simhash64: SIM, l1Minhash: MH, l1OpProfile32: 0x40206040, l2BbCount: 4, l2EdgeCount: 5, l2LoopCount: 1, l2WlHash64: 0x99n };
      const r = m.scoreHexSigPair(fp, fp);
      return `${r.total}/${r.sL1}/${r.sL2}/${r.layerMask}`;
    }) === '650/350/300/3',
    'control-tail-crc-integral-window': safe(() => m.computeNormalizedTailCrc16(code, arm64HexSigNormalizer, 0, 0)) === 0
      && safe(() => m.computeNormalizedTailCrc16(code, arm64HexSigNormalizer, 8, 8)) !== 0,
  };
}

// Contract reconciliation probe: both sides lack l1OpProfile32.
const profileLess = (m) => m.scoreHexSigPair({ l1Simhash64: SIM, l1Minhash: MH }, { l1Simhash64: SIM, l1Minhash: MH }).sL1;

const live = await loadLive(PATH);
const baseMod = await loadHistorical(base, PATH);
const srcMod = await loadHistorical(source, PATH);
const liveR = run(live);
const baseR = run(baseMod);
const srcR = run(srcMod);
const matrix = Object.keys(liveR).map((k) => ({ case: k, live: liveR[k], base: baseR[k], source: srcR[k] }));
const profile = { live: profileLess(live), base: profileLess(baseMod), source: profileLess(srcMod) };
console.log(JSON.stringify({
  path: PATH,
  baseBlob: gitBlob(base, PATH), originalBlob: gitBlob(source, PATH), testedBlob: liveBlob(PATH),
  matrix, profileLessSL1: profile,
}, null, 2));

for (const row of matrix) assert.equal(row.live, true, `live failed ${row.case}`);
const divergent = matrix.filter((r) => !r.case.startsWith('control-') && r.base !== true).map((r) => r.case);
assert.deepEqual(divergent, matrix.filter((r) => !r.case.startsWith('control-')).map((r) => r.case), 'every positive case must fail on base');
assert.ok(matrix.filter((r) => r.case.startsWith('control-')).every((r) => r.base === true), 'controls must pass on base');
assert.equal(profile.live, profile.base, 'profile-less scoring must equal the pre-PR contract');
assert.notEqual(profile.source, profile.base, 'B8 source diverged from the pre-PR contract on profile-less input');
console.log('repro-pr-9993-j1-sig-extractor: OK');
