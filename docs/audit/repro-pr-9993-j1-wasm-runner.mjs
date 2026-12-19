// PR #9993 lane J1 replay: ledger row 136 (B8) for js/analysis/signature/hexsig-wasm-runner.js.
//
// Executed hunks: computeArm64TailCrc16 rejects non-integer windows and
// normalizes the tail continuously (ADRP register state carried across the
// 32-byte boundary); GENERIC_NAME_RE treats fun_/unnamed_ as generic and no
// longer treats j_ thunks as generic. GENERIC_NAME_RE is private and is reached
// by appending one export line to the unmodified module text. The symbols.funcs
// de-duplication and hsMatchedAddrs skips inside runLocalHexSigScan are
// verified statically only (present verbatim at the live head).
//
// Usage: node docs/audit/repro-pr-9993-j1-wasm-runner.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/signature/hexsig-wasm-runner.js';
const APPEND = 'export { GENERIC_NAME_RE as __probeGenericNameRe };';
const bridge = await loadLive('js/core/bridge-hexsig.js');
assert.equal(await bridge.ensureHexSigWasmReady(), true);
const W = (l) => new Uint8Array(new Uint32Array(l).buffer);
const NOP = 0xd503201f;
// 7 nops, adrp x1,page at +28, add x1,x1,#imm at +32 (next 32-byte block), nops.
const tail = (page, imm) => W([NOP, NOP, NOP, NOP, NOP, NOP, NOP, 0x90000001 | (page << 5), 0x91000021 | (imm << 10), NOP, NOP, NOP, NOP, NOP, NOP, NOP]);
const cases = {
  'fractional-offset-null': (m) => m.computeArm64TailCrc16(tail(1, 4), 0.5, 32) === null,
  'fractional-length-null': (m) => m.computeArm64TailCrc16(tail(1, 4), 0, 31.5) === null,
  'cross-boundary-adrp-add-invariant': (m) => {
    const x = m.computeArm64TailCrc16(tail(1, 0x10), 0, 64);
    return x !== null && x === m.computeArm64TailCrc16(tail(0x333, 0x7f0), 0, 64);
  },
  'opcode-change-detected': (m) => { const c = tail(1, 0x10); c[48] ^= 1; return m.computeArm64TailCrc16(c, 0, 64) !== m.computeArm64TailCrc16(tail(1, 0x10), 0, 64); },
  'generic-names': (m) => ['sub_1000', 'fun_00401000', 'FUN_1a2b', 'unnamed_function_3', 'loc_10'].every((n) => m.__probeGenericNameRe.test(n)),
  'thunk-not-generic': (m) => !m.__probeGenericNameRe.test('j_malloc_10') && !m.__probeGenericNameRe.test('memcpy'),
};
const run = (m) => Object.entries(cases).map(([n, f]) => { try { return [n, f(m) === true]; } catch (e) { return [n, false, String(e)]; } });
const pass = (rs) => rs.filter(([, ok]) => ok).length;
const live = run(await loadHistorical(null, PATH, { append: APPEND }));
const base = run(await loadHistorical(BATCH[8].base, PATH, { append: APPEND }));
const original = run(await loadHistorical(BATCH[8].source, PATH, { append: APPEND }));
console.log(JSON.stringify({
  path: PATH, liveBlob: liveBlob(PATH), baseBlob: gitBlob(BATCH[8].base, PATH), originalBlob: gitBlob(BATCH[8].source, PATH),
  cases: live.length, live: pass(live), base: pass(base), original: pass(original),
  liveFailures: live.filter(([, ok]) => !ok), baseFailures: base.filter(([, ok]) => !ok).map(([n]) => n),
  originalFailures: original.filter(([, ok]) => !ok).map(([n]) => n),
}, null, 1));
assert.equal(pass(live), live.length);
assert.ok(pass(base) < base.length);
