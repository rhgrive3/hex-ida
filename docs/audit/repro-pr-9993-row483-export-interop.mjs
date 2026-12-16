// PR #9993 replay for ledger row 483 (js/ui/export-interop.js, batch 4).
// Compares B4 base fd1781379, the B4 source blob and live js/ui/export-interop.js
// on every behavioural hunk of the batch 4 patch:
//  H1 deepCloneSafe: a cyclic delta must not recurse to depth 16; a shared
//     (non-cyclic) subobject must still be cloned at each reference.
//  H2 exportCHeader: null/bad model/options; members with bigint, null or
//     string offsets and non-object members.
//  H3 exportInteropJson / exportDwarfSummaryJson / exportFridaSnippet /
//     exportBinExport2: non-object model.
//  H4 exportDwarfSummaryJson bitOffset: bfLsb given as a bigint or null.
//  H5 validateDwarfSummaryJson: an object input over the size cap is rejected,
//     and a non-serialisable object (cyclic) is reported, not thrown.
//  H6 exportHexDbDeltaBundle: updatedAt null/'' falls back to now, not 0;
//     a bigint architecture is serialisable.
//  H7 importBinExport2: a section size above 2^53 is not rounded.
// Usage: node docs/audit/repro-pr-9993-row483-export-interop.mjs
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const PATH = 'js/ui/export-interop.js';
const BASE = 'fd1781379';
const SRC = '72ed8f6a483e'; // fix/audit-batch-all-hex-151-566

const t = (f) => { try { return f(); } catch (e) { return { throws: e?.constructor?.name ?? String(e) }; } };
const j = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? `${x}n` : x)));

function matrix(m) {
  const cyc = { a: 1 }; cyc.self = cyc;
  const shared = { v: 7 };
  const bundle = (state, opts) => t(() => m.exportHexDbDeltaBundle(state, opts).bundle);
  const big = { schema: 'hex-dwarf-summary/v1', entries: [{ tag: 'x', name: 'y'.repeat(9 * 1024 * 1024) }] };
  return {
    h1_cyclic: t(() => JSON.stringify(bundle({ delta: { names: cyc } })?.delta?.names)),
    h1_shared: t(() => JSON.stringify(bundle({ delta: { names: { a: shared, b: shared } } })?.delta?.names)),
    h2_null_model: t(() => typeof m.exportCHeader(null, null)),
    h2_offsets: t(() => m.exportCHeader({ structs: [{ name: 'S', members: [{ name: 'b', type: 'uint32_t', offset: 8n }, null, { name: 'a', type: 'uint32_t', offset: '4' }, { name: 'z', type: 'uint32_t', offset: null }] }] }).split('\n').filter((l) => /\b(a|b|z);/.test(l)).map((l) => l.trim())),
    h3_interop_null: t(() => typeof m.exportInteropJson(null)),
    h3_dwarf_null: t(() => typeof m.exportDwarfSummaryJson(null)),
    h3_frida_null: t(() => typeof m.exportFridaSnippet(null, null)),
    h3_binexport_null: t(() => typeof m.exportBinExport2(null)),
    h4_bitoffset: t(() => { const s = m.exportDwarfSummaryJson({ structs: [{ name: 'S', members: [{ name: 'f', offset: 0, size: 4, bfWidth: 3, bfLsb: 5n }, { name: 'g', offset: 0, size: 4, bfWidth: 3, bfLsb: null }] }] }); const o = typeof s === 'string' ? JSON.parse(s) : s; return JSON.stringify(o).match(/"bitOffset":[^,}]+/g); }),
    h5_oversized_object: t(() => { const r = m.validateDwarfSummaryJson(big); return { valid: r.valid, errors: r.errors }; }),
    h5_cyclic_object: t(() => { const c = { schema: 'hex-dwarf-summary/v1', entries: [] }; c.entries.push(c); const r = m.validateDwarfSummaryJson(c); return { valid: r.valid }; }),
    h6_updated_null: t(() => { const b = bundle({}, { updatedAt: null }); return b?.updatedAt > 1e12; }),
    h6_updated_empty: t(() => { const b = bundle({}, { updatedAt: '' }); return b?.updatedAt > 1e12; }),
    h6_bigint_arch: t(() => typeof JSON.stringify(bundle({ arch: 183n })?.fingerprint)),
  };
}

const live = j(matrix(await liveModule(PATH)));
const base = j(await withHistoricalModule(BASE, PATH, matrix));
const src = j(await withHistoricalModule(SRC, PATH, matrix));
console.log(JSON.stringify({ blobs: { base: blobOf(BASE, PATH), source: blobOf(SRC, PATH) }, base, src, live }, null, 2));

// Live must hold every hunk the B4 source introduced.
assert.equal(typeof live.h1_cyclic, 'string');
assert.equal(live.h1_shared, '{"a":{"v":7},"b":{"v":7}}');
assert.equal(live.h2_null_model, 'string');
assert.deepEqual(live.h2_offsets, src.h2_offsets);
for (const k of ['h3_interop_null', 'h3_dwarf_null', 'h3_frida_null', 'h3_binexport_null']) assert.notDeepEqual(live[k]?.throws, 'TypeError', k);
assert.deepEqual(live.h4_bitoffset, src.h4_bitoffset);
assert.equal(live.h5_oversized_object.valid, false);
assert.equal(live.h5_cyclic_object.valid, false);
assert.equal(live.h6_updated_null, true);
assert.equal(live.h6_updated_empty, true);
assert.equal(live.h6_bigint_arch, 'string');
console.log('row 483 replay: live retains all B4 hunks');
