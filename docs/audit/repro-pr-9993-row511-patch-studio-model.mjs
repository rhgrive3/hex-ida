// PR #9993 replay for ledger row 511 (js/ui/patch-studio-model.js, batch 4).
// B4 base fd1781379, the B4 source blob and live js/ui/patch-studio-model.js:
//  P1 patchQuickActions / buildPatchInput / planPatchPreview called with null
//     options must not throw on destructuring.
//  P2 hex mode rejects tokens that are not hex, instead of stripping
//     separators and gluing the rest ("1F 20 03 D5 zz" or "0x1F2 0x003D5").
//  P3 planPatchPreview with a byte count that is not a multiple of 4 reports
//     the real byte count and pads the trailing .inst with zero bytes. It
//     tolerates non-Uint8Array bytes and non-array originals.
// Usage: node docs/audit/repro-pr-9993-row511-patch-studio-model.mjs
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const PATH = 'js/ui/patch-studio-model.js';
const BASE = 'fd1781379';
const SRC = '72ed8f6a483e'; // fix/audit-batch-all-hex-151-566
const t = (f) => { try { return f(); } catch (e) { return { throws: e?.constructor?.name ?? String(e) }; } };
const brief = (r) => (r && typeof r === 'object' && 'ok' in r ? { ok: r.ok, n: r.bytes?.length ?? null } : r);

function matrix(m) {
  return {
    p1_quick_null: t(() => Array.isArray(m.patchQuickActions({ mnemonic: 'nop', operands: '' }, null))),
    p1_build_null: t(() => brief(m.buildPatchInput('asm', 'nop', 0x1000n, null))),
    p1_plan_null: t(() => Array.isArray(m.planPatchPreview(null)?.rows)),
    p2_hex_ok: t(() => brief(m.buildPatchInput('hex', '1F 20 03 D5', 0x1000n))),
    p2_hex_junk_token: t(() => brief(m.buildPatchInput('hex', '1F 20 03 D5 zz', 0x1000n))),
    p2_hex_mixed_0x: t(() => brief(m.buildPatchInput('hex', '0x1F2 0x003D5', 0x1000n))),
    p2_hex_inner_0x: t(() => brief(m.buildPatchInput('hex', '1F0x2003D5', 0x1000n))),
    p3_partial: t(() => { const p = m.planPatchPreview({ addr: 0x1000n, bytes: Uint8Array.of(0x1f, 0x20, 0x03, 0xd5, 0xaa, 0xbb), lines: [], originals: [] }); return { after: p.rows.map((r) => r.after), info: p.warnings.map((w) => w.text).find((x) => /Overwrites|上書き/.test(x)) ?? null }; }),
    p3_bad_types: t(() => m.planPatchPreview({ addr: 0x1000n, bytes: [1, 2, 3, 4], originals: 'x' }).rows.length),
  };
}

const live = matrix(await liveModule(PATH));
const base = await withHistoricalModule(BASE, PATH, matrix);
const src = await withHistoricalModule(SRC, PATH, matrix);
console.log(JSON.stringify({ blobs: { base: blobOf(BASE, PATH), source: blobOf(SRC, PATH) }, base, src, live }, null, 2));
assert.equal(live.p1_quick_null, true);
assert.deepEqual(live.p1_build_null, { ok: true, n: 4 });
assert.equal(live.p1_plan_null, true);
assert.deepEqual(live.p2_hex_ok, { ok: true, n: 4 });
for (const k of ['p2_hex_junk_token', 'p2_hex_mixed_0x', 'p2_hex_inner_0x']) assert.equal(live[k].ok, false, k);
assert.deepEqual(live.p3_partial.after, ['.inst 0xd503201f', '.inst 0x0000bbaa']);
assert.match(live.p3_partial.info, /6 bytes|6 バイト/);
assert.equal(typeof live.p3_bad_types, 'number');
console.log('row 511 replay: live retains all B4 hunks');
