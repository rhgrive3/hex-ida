// PR #9993 lane J1 replay: ledger rows 193 (B4), 194 (B5), 195 (B7), 196 (B8)
// for js/analysis/wasm-jumptable-scanner.js.
//
// Instruction words were assembled with llvm-mc 18 (-triple=aarch64) from the
// listed source lines. Each pattern is scanned at textVa 0x100000 by the JS
// engine of the live module and of every batch base/source blob. Expected
// results follow from AArch64 semantics (ADRP page arithmetic, B.HI => imm+1
// entries, B.HS => imm entries, index liveness and NZCV liveness).
// The live scanner is the B5 source plus PIC-base reuse and a cmp-register
// constraint; it must also keep results invariant under chunking and reject
// non-canonical textVa values.
//
// Usage: node docs/audit/repro-pr-9993-j1-jumptable.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/wasm-jumptable-scanner.js';
const P = {
  A: [ // LLVM relative word table
    0x7100141f, // cmp w0, #5
    0x54000208, // b.hi #0x40
    0x90000089, // adrp x9, #0x10000
    0x91048129, // add x9, x9, #0x120
    0xb8a05928, // ldrsw x8, [x9, w0, uxtw #2]
    0x8b080128, // add x8, x9, x8
    0xd61f0100, // br x8
  ],
  B: [ // GCC byte table with adr base
    0x7100241f, // cmp w0, #9
    0x54000208, // b.hi #0x40
    0x90000101, // adrp x1, #0x20000
    0x91010021, // add x1, x1, #0x40
    0x38604822, // ldrb w2, [x1, w0, uxtw]
    0x10000083, // adr x3, #0x10
    0x8b228863, // add x3, x3, w2, sxtb #2
    0xd61f0060, // br x3
  ],
  C: [ // computed, no load
    0x71000c1f, // cmp w0, #3
    0x54000202, // b.hs #0x40
    0x10000109, // adr x9, #0x20
    0x8b000928, // add x8, x9, x0, lsl #2
    0xd61f0100, // br x8
  ],
  D: [ // index clobbered between cmp and load
    0x7100141f, // cmp w0, #5
    0x54000208, // b.hi #0x40
    0x52800020, // mov w0, #1
    0x90000089, // adrp x9, #0x10000
    0x91048129, // add x9, x9, #0x120
    0xb8a05928, // ldrsw x8, [x9, w0, uxtw #2]
    0x8b080128, // add x8, x9, x8
    0xd61f0100, // br x8
  ],
  E: [ // bounds only
    0x7100141f, // cmp w0, #5
    0x54000208, // b.hi #0x40
    0xd61f0100, // br x8
  ],
  F: [ // call before br target defined
    0x90000089, // adrp x9, #0x10000
    0x91048129, // add x9, x9, #0x120
    0xb8a05928, // ldrsw x8, [x9, w0, uxtw #2]
    0x94000040, // bl #0x100
    0x8b080128, // add x8, x9, x8
    0xd61f0100, // br x8
  ],
  G: [ // index copied via mov after cmp
    0x71001c3f, // cmp w1, #7
    0x54000208, // b.hi #0x40
    0x2a0103e0, // mov w0, w1
    0x90000089, // adrp x9, #0x10000
    0x91048129, // add x9, x9, #0x120
    0xb8a05928, // ldrsw x8, [x9, w0, uxtw #2]
    0x8b080128, // add x8, x9, x8
    0xd61f0100, // br x8
  ],
  H: [ // flags clobbered between cmp and b.hi
    0x7100141f, // cmp w0, #5
    0x31000483, // adds w3, w4, #1
    0x54000208, // b.hi #0x40
    0x90000089, // adrp x9, #0x10000
    0x91048129, // add x9, x9, #0x120
    0xb8a05928, // ldrsw x8, [x9, w0, uxtw #2]
    0x8b080128, // add x8, x9, x8
    0xd61f0100, // br x8
  ],
};
const NOP = 0xd503201f;
const bytesOf = (w) => new Uint8Array(new Uint32Array(w).buffer);
const one = (m, k, opts = {}) => m.scanArm64JumpTables(bytesOf(P[k]), { textVa: 0x100000n, engine: 'js', ...opts }).tables;
const t = (tables) => (tables.length === 1 ? tables[0] : null);
const cases = {
  'A-llvm-word-table': (m) => { const x = t(one(m, 'A')); return !!x && x.brOff === 24 && x.tableVa === 0x110120n && x.elemWidth === 4 && x.hasBounds && x.entryCount === 6 && x.indexReg === 0; },
  'B-gcc-byte-table': (m) => { const x = t(one(m, 'B')); return !!x && x.tableVa === 0x120040n && x.elemWidth === 1 && x.entryCount === 10; },
  'C-computed-no-load': (m) => { const x = t(one(m, 'C')); return !!x && x.hasTableVa && x.tableVa === 0x100028n && x.elemWidth === 4 && x.entryCount === 3; },
  'D-index-clobbered-no-bounds': (m) => { const x = t(one(m, 'D')); return !!x && x.hasBounds === false && x.entryCount === 0 && x.tableVa === 0x110120n; },
  'E-bounds-only-not-table': (m) => one(m, 'E').length === 0,
  'F-call-breaks-lookback': (m) => one(m, 'F').length === 0,
  'G-index-copy-tracked': (m) => { const x = t(one(m, 'G')); return !!x && x.hasBounds && x.entryCount === 8 && x.indexReg === 1 && x.tableVa === 0x110120n; },
  'H-flags-clobbered-no-bounds': (m) => { const x = t(one(m, 'H')); return !!x && x.hasBounds === false && x.tableVa === 0x110120n; },
  'textVa-noncanonical-rejected': (m) => ['zz', 1.5, Number.MAX_SAFE_INTEGER + 2, {}, ''].every((textVa) => {
    try { return m.scanArm64JumpTables(bytesOf(P.A), { textVa, engine: 'js' }).tables.length === 0; } catch { return false; }
  }),
  'textVa-canonical-forms-agree': (m) => [0x100000n, 0x100000, '0x100000', ' 1048576 '].every((textVa) => {
    const x = t(m.scanArm64JumpTables(bytesOf(P.A), { textVa, engine: 'js' }).tables); return !!x && x.tableVa === 0x110120n;
  }),
};
// All patterns in one buffer separated by NOP padding; chunking must not change results.
const all = [];
const starts = {};
for (const k of Object.keys(P)) { for (let i = 0; i < 40; i++) all.push(NOP); starts[k] = all.length * 4; all.push(...P[k]); }
const ser = (r) => JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString(16) : v));
cases['chunking-invariant'] = (m) => {
  const ref = m.scanArm64JumpTables(bytesOf(all), { textVa: 0x100000n, engine: 'js' }).tables;
  if (ref.length !== 6) return false;
  return [132, 256, 1000, '', 2 ** 32 + 100].every((chunkSize) => ser(m.scanArm64JumpTables(bytesOf(all), { textVa: 0x100000n, engine: 'js', chunkSize }).tables) === ser(ref));
};

const run = (m) => Object.entries(cases).map(([n, f]) => { try { return [n, f(m) === true]; } catch (e) { return [n, false, String(e)]; } });
const pass = (rs) => rs.filter(([, ok]) => ok).length;
const liveMod = await loadLive(PATH);
const live = run(liveMod);
const summary = { path: PATH, liveBlob: liveBlob(PATH), cases: live.length, live: pass(live), liveFailures: live.filter(([, ok]) => !ok), batches: {} };
let failed = pass(live) !== live.length;
for (const b of [4, 5, 7, 8]) {
  const base = run(await loadHistorical(BATCH[b].base, PATH));
  const src = run(await loadHistorical(BATCH[b].source, PATH));
  summary.batches[b] = { baseBlob: gitBlob(BATCH[b].base, PATH), originalBlob: gitBlob(BATCH[b].source, PATH),
    base: pass(base), original: pass(src), baseFailures: base.filter(([, ok]) => !ok).map(([n]) => n), originalFailures: src.filter(([, ok]) => !ok).map(([n]) => n) };
  if (pass(base) === base.length) failed = true;
}
// Parity information: committed engine through the live module (not asserted).
const { initHexEngineWasmAsync } = await loadLive('js/core/hex-engine-wasm.js');
await initHexEngineWasmAsync();
summary.committedEngineParity = Object.keys(P).map((k) => {
  const w = liveMod.scanArm64JumpTables(bytesOf(P[k]), { textVa: 0x100000n });
  return [k, w.engine, ser(w.tables) === ser(one(liveMod, k))];
});
console.log(JSON.stringify(summary, null, 1));
assert.equal(failed, false);
