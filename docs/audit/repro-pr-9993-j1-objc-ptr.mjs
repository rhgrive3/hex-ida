// PR #9993 lane J1 replay: ledger row 197 (B8) for js/analysis/wasm-objc-swift-scanner.js.
//
// B8 added the arm64e chained-pointer decode (inFlags bit 3) to the JS
// Objective-C pointer-list fallback: auth rebases are imageBase + low 32 bits,
// binds are skipped, and plain rebases use a 43-bit target with a zero high8.
// Executes live/base/source JS fallbacks and, for parity information, the
// committed engine through the live module.
//
// Usage: node docs/audit/repro-pr-9993-j1-objc-ptr.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/wasm-objc-swift-scanner.js';
const slots = (list) => { const b = new Uint8Array(list.length * 8); const v = new DataView(b.buffer); list.forEach((x, i) => v.setBigUint64(i * 8, x, true)); return b; };
const BASE = 0x100000000n;
const cases = [
  // [name, raw, opts, expected entries [{targetVa, flags}]]
  ['auth-rebase', (1n << 63n) | (0x55n << 32n) | 0x1000n, { imageBase: BASE, inFlags: 8 | 1 }, [[BASE + 0x1000n, 3]]],
  ['auth-rebase-no-strip', (1n << 63n) | 0x2000n, { imageBase: BASE, inFlags: 8 }, [[BASE + 0x2000n, 3]]],
  ['auth-rebase-no-image-base', (1n << 63n) | 0x2000n, { imageBase: 0n, inFlags: 8 | 1 }, []],
  ['bind-skipped', (1n << 62n) | 0x10n, { imageBase: BASE, inFlags: 8 | 2 | 1 }, []],
  ['auth-bind-skipped', (3n << 62n) | 0x10n, { imageBase: BASE, inFlags: 8 | 1 }, []],
  ['rebase-43bit-offset', 0x1000000000n, { imageBase: 0x8000000000n, inFlags: 8 | 2 | 1 }, [[0x9000000000n, 2]]],
  ['rebase-vmaddr', 0x100004000n, { imageBase: BASE, inFlags: 8 | 4 | 1 }, [[0x100004000n, 4]]],
  ['rebase-high8-nonzero-not-chained', (0x12n << 43n) | 0x4000n, { imageBase: BASE, inFlags: 8 | 2 | 1 }, [[(0x12n << 43n) | 0x4000n, 0]]],
  // Controls: without bit 3 the legacy decode is unchanged.
  ['legacy-offset', 0x4000n, { imageBase: BASE, inFlags: 2 | 1 }, [[BASE + 0x4000n, 2]]],
  ['legacy-high-bit-skipped', (1n << 63n) | 0x4000n, { imageBase: BASE, inFlags: 2 | 1 }, []],
];
const run = (m, engine) => cases.map(([name, raw, opts, want]) => {
  try {
    const r = m.scanObjcPtrList(slots([raw]), { ...opts, engine });
    const got = r.entries.map((e) => [e.targetVa, e.flags]);
    return [name, JSON.stringify(got, (_k, x) => typeof x === 'bigint' ? x.toString(16) : x) === JSON.stringify(want, (_k, x) => typeof x === 'bigint' ? x.toString(16) : x), r.engine];
  } catch (e) { return [name, false, String(e)]; }
});
const pass = (rs) => rs.filter(([, ok]) => ok).length;
const liveMod = await loadLive(PATH);
const live = run(liveMod, 'js');
const base = run(await loadHistorical(BATCH[8].base, PATH), 'js');
const original = run(await loadHistorical(BATCH[8].source, PATH), 'js');
const { initHexEngineWasmAsync } = await loadLive('js/core/hex-engine-wasm.js');
await initHexEngineWasmAsync();
const wasm = run(liveMod, undefined);
console.log(JSON.stringify({
  path: PATH, liveBlob: liveBlob(PATH), baseBlob: gitBlob(BATCH[8].base, PATH), originalBlob: gitBlob(BATCH[8].source, PATH),
  cases: live.length, liveJs: pass(live), baseJs: pass(base), originalJs: pass(original),
  committedEngine: { pass: pass(wasm), engines: [...new Set(wasm.map(([, , e]) => e))], failures: wasm.filter(([, ok]) => !ok).map(([n]) => n) },
  liveFailures: live.filter(([, ok]) => !ok).map(([n]) => n), baseFailures: base.filter(([, ok]) => !ok).map(([n]) => n),
}, null, 1));
assert.equal(pass(live), live.length);
assert.ok(pass(base) < base.length);
