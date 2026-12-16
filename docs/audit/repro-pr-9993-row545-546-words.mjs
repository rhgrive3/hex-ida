// PR #9993 replay for ledger rows 545 (batch 4) and 546 (batch 6), js/words.js
// (JS fallback classifier). Encodings come from llvm-mc-18 -show-encoding.
// The batch base and source blobs and live js/words.js are loaded in an
// isolated vm context, and the hunks of each batch run:
//  B4: LDAPR/LDAPUR/STLUR -> ATOMIC with a memory record; LDRAA/LDRAB -> LOAD
//      with offset/pre mode; signed loads carry signed/signExtendTo;
//      UDF #0 -> TRAP; PACGA/PACIA/AUTIB -> SYS.
//  B6: RETAA/RETAB -> RET (isRet); PAC words -> SYS via the internal
//      isPacWord (not exported, so it is observed through classifyWord);
//      looksLikeEnd for BR and BRK.
// The B4/B6 looksLikeEnd(ERETAA) = true hunk is not taken. ERET* stays a
// non-end-candidate to match the classifier
// (tests/issue-4180-words-pac-branch-terminators.test.mjs:101).
// Usage: node docs/audit/repro-pr-9993-row545-546-words.mjs
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
function wordsAt(rev) {
  const src = rev ? execFileSync('git', ['-C', ROOT, 'show', `${rev}:js/words.js`], { encoding: 'utf8' }) : fs.readFileSync(path.join(ROOT, 'js/words.js'), 'utf8');
  const ctx = vm.createContext({ console, BigInt, Math, Number, Object, Array, Map, Set, Uint8Array, Uint32Array, Int32Array, DataView, ArrayBuffer, Error, TypeError, RangeError, JSON, String, Boolean, Symbol, Promise });
  ctx.globalThis = ctx; ctx.self = ctx;
  vm.runInContext(src, ctx);
  return ctx.Words;
}
const REVS = { b4base: 'fd1781379', b4src: '72ed8f6a483e', b6base: 'c0c2d426c', b6src: '2544ec0872fd', live: null };
const W = {
  ldapr: 0xb8bfc020, ldapur: 0x99404020, stlur: 0x991f8062, ldraa: 0xf8202420, ldrab_pre: 0xf8fffc20,
  ldrsw: 0xb9800420, ldrsb: 0x39c00020, udf0: 0x00000000, pacga: 0x9ac23020, pacia: 0xdac10020, autib: 0xdac11462,
  retaa: 0xd65f0bff, retab: 0xd65f0fff, br: 0xd61f0200, brk: 0xd4200020, eretaa: 0xd69f0bff,
};
function matrix(Wd) {
  const K = Object.fromEntries(Object.entries(Wd.KIND).map(([a, b]) => [b, a]));
  const kind = (w) => K[Wd.classifyWord(w)];
  const mem = (w) => { const m = Wd.decodeWord(w, 0x1000n).memory; return m ? { mode: m.mode ?? null, atomic: !!m.atomic, signed: m.signed ?? null, sx: m.signExtendTo ?? null } : null; };
  return {
    ldapr: [kind(W.ldapr), mem(W.ldapr)], ldapur: [kind(W.ldapur), mem(W.ldapur)], stlur: [kind(W.stlur), mem(W.stlur)],
    ldraa: [kind(W.ldraa), mem(W.ldraa)], ldrab_pre: [kind(W.ldrab_pre), mem(W.ldrab_pre)],
    ldrsw: mem(W.ldrsw), ldrsb: mem(W.ldrsb), udf0: kind(W.udf0),
    pac: [kind(W.pacga), kind(W.pacia), kind(W.autib)],
    isRet: [Wd.isRet?.(W.retaa) ?? null, Wd.isRet?.(W.retab) ?? null, kind(W.retaa)],
    isPacWord: typeof Wd.isPacWord === 'function' ? [Wd.isPacWord(W.pacia), Wd.isPacWord(W.autib)] : null,
    end: [Wd.looksLikeEnd(W.br), Wd.looksLikeEnd(W.brk), Wd.looksLikeEnd(W.eretaa)],
  };
}
const out = Object.fromEntries(Object.entries(REVS).map(([k, r]) => [k, matrix(wordsAt(r))]));
console.log(JSON.stringify(out, null, 1));
const L = out.live;
for (const k of ['ldapr', 'ldapur']) { assert.equal(L[k][0], 'ATOMIC', k); assert.equal(L[k][1]?.atomic, true, k); }
assert.equal(L.stlur[0], 'ATOMIC'); assert.equal(L.stlur[1]?.atomic, true);
assert.equal(L.ldraa[0], 'LOAD'); assert.equal(L.ldraa[1]?.mode, 'offset');
assert.equal(L.ldrab_pre[0], 'LOAD'); assert.equal(L.ldrab_pre[1]?.mode, 'pre');
// signExtendTo is a byte width: ldrsw x0 -> 8, ldrsb w0 -> 4.
assert.equal(L.ldrsw.signed, true); assert.equal(L.ldrsw.sx, 8);
assert.equal(L.ldrsb.signed, true); assert.equal(L.ldrsb.sx, 4);
assert.equal(L.udf0, 'TRAP');
assert.deepEqual(L.pac, ['SYS', 'SYS', 'SYS']);
assert.deepEqual(L.isRet, [true, true, 'RET']);
assert.deepEqual(L.end, [true, true, false], 'BR/BRK end, ERETAA not (#4180 contract)');
console.log('rows 545/546 replay: live retains the B4/B6 hunks except the ERET end candidate');
