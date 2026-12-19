// PR #9993 lane J1 replay: ledger rows 126 (B4), 127 (B6) and 128 (B8) for
// js/analysis/signature/hex-sig-index.js. All three batches fork from the same
// base blob 67eae9c3e. The replay drives HexSigIndex.match (JS engine path,
// no WASM pack) with real index entries and compares live, base and each
// batch source.
//
//   B4/B6/B8  masked pattern requires the full entry prologue (a short query
//             prefix no longer "matches" a 32-byte entry); minFuncLen gate.
//   B4        the longest verified pattern wins; a duplicate of the best
//             symbol is not counted as runner-up.
//   B6/B8     an entry with a nonempty tail window requires a matching query
//             CRC (missing or wrong CRC gives no pattern bonus); pattern-only
//             queries reach hash-less entries through the derived pattern index.
//
// Usage: node docs/audit/repro-pr-9993-j1-sig-index.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/signature/hex-sig-index.js';
const ARM64 = 1;
const pat = (seed, n = 32) => Uint8Array.from({ length: n }, (_, i) => (seed * 31 + i * 7 + 1) & 0xff);
const full = (n = 32) => new Uint8Array(n).fill(0xff);
const entry = (name, p, extra = {}) => ({
  arch: ARM64, symbolName: name, libId: 0, normalizerVersion: 1,
  pattern: p, mask: full(p.length), prologueLen: p.length, fingerprint: {}, ...extra,
});
const LIBS = [{ libId: 0, name: 'libfoo' }];

function run(m) {
  const safe = (fn) => { try { return fn(); } catch (e) { return `throw:${e.constructor.name}:${e.message}`; } };
  const P = pat(3);
  const idx = (entries) => new m.HexSigIndex(entries, LIBS);
  const q = (extra) => ({ arch: ARM64, fingerprint: {}, ...extra });
  return {
    // B4/B6/B8: an 8-byte query must not match a 32-byte prologue entry.
    'short-query-prefix-rejected': safe(() => {
      const r = idx([entry('_long', P)]).match(q({ pattern: P.slice(0, 8), length: 8 }));
      return r.exactPatternMatch === false && r.verdict !== m.HEXSIG_VERDICT.AUTO_NAME;
    }),
    // B4/B6/B8: minFuncLen excludes an entry for a smaller function.
    'min-func-len-gate': safe(() => {
      const r = idx([entry('_big', P, { minFuncLen: 100 })]).match(q({ pattern: P, length: 32, funcSize: 40 }));
      return r.entryIndex === -1 && r.matched === false;
    }),
    // B4: the longer verified prologue wins over an earlier shorter one.
    'longest-pattern-wins': safe(() => {
      const r = idx([entry('_short16', P.slice(0, 16)), entry('_long32', P)]).match(q({ pattern: P, length: 32 }));
      return r.symbolName === '_long32' && r.verdict === m.HEXSIG_VERDICT.AUTO_NAME;
    }),
    // B4: an identical duplicate of the best symbol is not a runner-up.
    'same-symbol-not-runner-up': safe(() => {
      const r = idx([entry('_dup', P), entry('_dup', P)]).match(q({ pattern: P, length: 32 }));
      return r.symbolName === '_dup' && r.verdict === m.HEXSIG_VERDICT.AUTO_NAME;
    }),
    // B6/B8: a tail window without a query CRC cannot be an exact match.
    'tail-crc-missing-not-exact': safe(() => {
      const r = idx([entry('_tail', P, { tailOffset: 32, tailLen: 8, crc16: 0x1234 })]).match(q({ pattern: P, length: 32 }));
      return r.exactPatternMatch === false && r.verdict !== m.HEXSIG_VERDICT.AUTO_NAME;
    }),
    // B6/B8: a wrong query CRC gets no partial pattern bonus.
    'tail-crc-mismatch-no-bonus': safe(() => {
      const r = idx([entry('_tail', P, { tailOffset: 32, tailLen: 8, crc16: 0x1234 })])
        .match(q({ pattern: P, length: 32, crc16: 0x4321, tailOffset: 32, tailLen: 8 }));
      return r.score1 < 500 && r.exactPatternMatch === false;
    }),
    // Controls: an exact full-length match (with and without a correct tail
    // CRC) still auto-names, and a different pattern is still rejected.
    'control-exact-match': safe(() => {
      const r = idx([entry('_exact', P)]).match(q({ pattern: P, length: 32 }));
      return r.symbolName === '_exact' && r.verdict === m.HEXSIG_VERDICT.AUTO_NAME && r.exactPatternMatch === true;
    }),
    'control-exact-tail-crc': safe(() => {
      const r = idx([entry('_tail', P, { tailOffset: 32, tailLen: 8, crc16: 0x1234 })])
        .match(q({ pattern: P, length: 32, crc16: 0x1234, tailOffset: 32, tailLen: 8 }));
      return r.symbolName === '_tail' && r.exactPatternMatch === true;
    }),
    'control-different-pattern': safe(() => {
      const r = idx([entry('_other', pat(9))]).match(q({ pattern: P, length: 32 }));
      return r.matched === false;
    }),
  };
}

const ROWS = { 126: 4, 127: 6, 128: 8 };
const live = run(await loadLive(PATH));
const baseRev = BATCH[4].base;
const base = run(await loadHistorical(baseRev, PATH));
const sources = {};
for (const [row, b] of Object.entries(ROWS)) sources[row] = run(await loadHistorical(BATCH[b].source, PATH));
const matrix = Object.keys(live).map((k) => ({
  case: k, live: live[k], base: base[k], ...Object.fromEntries(Object.entries(sources).map(([r, s]) => [`row${r}src`, s[k]])),
}));
console.log(JSON.stringify({
  path: PATH,
  baseBlob: { 4: gitBlob(BATCH[4].base, PATH), 6: gitBlob(BATCH[6].base, PATH), 8: gitBlob(BATCH[8].base, PATH) },
  originalBlob: Object.fromEntries(Object.entries(ROWS).map(([r, b]) => [r, gitBlob(BATCH[b].source, PATH)])),
  testedBlob: liveBlob(PATH),
  matrix,
}, null, 2));

for (const row of matrix) assert.equal(row.live, true, `live failed ${row.case}`);
for (const row of matrix) {
  if (row.case.startsWith('control-')) assert.equal(row.base, true, `control must pass on base: ${row.case}`);
  else assert.notEqual(row.base, true, `positive case must fail on base: ${row.case}`);
}
console.log('repro-pr-9993-j1-sig-index: OK');
