// PR #9993 lane J1 replay: ledger rows 132 (B6) and 133 (B8) for
// js/analysis/signature/hexsig-auto-scanner.js.
//
// B6: buildHexSigMatchQuery must hash a relocation-normalized prologue (parity
// with .hsig1 packs) for ARM64 and x86-64 instead of raw bytes.
// B8: the CRC16 tail window is normalized too, and the anchor fallback's
// masked prefix comparison normalizes the code bytes before comparing them
// with a stored (normalized) pattern.
// The live code implements both through the versioned
// normalizePrologueBytesForHash/computeSignatureWindowCRC in hex-sig-extractor.js.
// The private countMaskedPrefixMatches is reached by appending one export line
// to the otherwise unmodified module text (live and historical alike).
//
// Usage: node docs/audit/repro-pr-9993-j1-hexsig-query.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/signature/hexsig-auto-scanner.js';
const APPEND = 'export { countMaskedPrefixMatches as __probeCountMaskedPrefixMatches };';
const W = (l) => new Uint8Array(new Uint32Array(l).buffer);
const arm = (page, bl) => W([0x90000001 | (page << 5), 0x91004021, 0x94000000 | bl, 0xa9bf7bfd, 0x910003fd, 0xd2800000,
  0xd2800021, 0xd2800042, 0x94000000 | (bl + 7), 0xd503201f, 0xd503201f, 0xd65f03c0]);
const x86 = (rel) => { const b = new Uint8Array(48); b.set([0x55, 0x48, 0x89, 0xe5, 0xe8, rel & 255, (rel >> 8) & 255, 0, 0, 0x48, 0x8b, 0x05, rel & 255, 1, 0, 0]); b.fill(0x90, 16); b[40] = 0xe8; b[41] = rel & 255; b[47] = 0xc3; return b; };

const groups = {
  6: (m) => [
    ['arm64-pattern-hash-relocation-invariant', m.buildHexSigMatchQuery(arm(1, 0x40), 'arm64').patternHash64 === m.buildHexSigMatchQuery(arm(0x777, 0x1234), 'arm64').patternHash64],
    ['x86-pattern-hash-relocation-invariant', m.buildHexSigMatchQuery(x86(0x10), 'x86_64').patternHash64 === m.buildHexSigMatchQuery(x86(0x99), 'x86_64').patternHash64],
    // Negative control: a real opcode change still changes the hash.
    ['arm64-opcode-change-detected', (() => { const c = arm(1, 0x40); c[16] ^= 0x01; return m.buildHexSigMatchQuery(c, 'arm64').patternHash64 !== m.buildHexSigMatchQuery(arm(1, 0x40), 'arm64').patternHash64; })()],
  ],
  8: (m) => {
    const probe = m.__probeCountMaskedPrefixMatches;
    const legacyPattern = normalizePrologueBytesForHash(arm(1, 0x40), 1, 1, 32, 'legacy');
    const entry = { arch: 1, prologueLen: 32, pattern: legacyPattern, mask: new Uint8Array(32).fill(0xff), normalizerVersion: 1 };
    const moved = probe(arm(0x777, 0x1234), entry);
    const changed = (() => { const c = arm(0x777, 0x1234); c[16] ^= 0x01; return probe(c, entry); })();
    return [
      ['arm64-tail-crc-relocation-invariant', m.buildHexSigMatchQuery(arm(1, 0x40), 'arm64').crc16 === m.buildHexSigMatchQuery(arm(0x777, 0x1234), 'arm64').crc16],
      ['prefix-match-normalizes-code', moved.fullMatch === true && moved.matchedBytes === 32],
      ['prefix-match-opcode-change-detected', changed.fullMatch === false && changed.matchedBytes === 16],
    ];
  },
};
const { normalizePrologueBytesForHash } = await loadLive('js/analysis/signature/hex-sig-extractor.js');
const run = (m, b) => { try { return groups[b](m); } catch (e) { return [['threw', false, String(e)]]; } };
const pass = (rs) => rs.filter(([, ok]) => ok).length;
const live = await loadHistorical(null, PATH, { append: APPEND });
const summary = { path: PATH, liveBlob: liveBlob(PATH), batches: {} };
let failed = false;
for (const b of [6, 8]) {
  const base = await loadHistorical(BATCH[b].base, PATH, { append: APPEND });
  const src = await loadHistorical(BATCH[b].source, PATH, { append: APPEND });
  const [l, x, s] = [run(live, b), run(base, b), run(src, b)];
  summary.batches[b] = { baseBlob: gitBlob(BATCH[b].base, PATH), originalBlob: gitBlob(BATCH[b].source, PATH), cases: l.length,
    live: pass(l), base: pass(x), original: pass(s), liveFailures: l.filter(([, ok]) => !ok), baseFailures: x.filter(([, ok]) => !ok), originalFailures: s.filter(([, ok]) => !ok) };
  if (pass(l) !== l.length || pass(x) === x.length) failed = true;
}
console.log(JSON.stringify(summary, null, 1));
assert.equal(failed, false);
