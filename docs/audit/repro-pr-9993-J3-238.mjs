// PR #9993 lane J3 replay for ledger row 238 (js/binary/macho-fat.js, batch 8).
// B8 base 7fd4d3082 vs live validateFatSlice / validateFatContainer on crafted
// slice tables whose slice offsets overlap the FAT header or architecture table.
//  H1 validateFatSlice honours opts.tableEnd (callers pass 8 + nfat*entrySize)
//     and defaults to the 28-byte minimum.
//  H2 validateFatContainer rejects a slice starting inside 8 + nfat*20 (fat32)
//     or 8 + nfat*32 (fat64, current main extension).
// Inner header: MH_OBJECT (filetype 1) so page alignment does not mask the check.
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/macho-fat.js';
const CPU_X86_64 = 0x01000007, CPU_ARM64 = 0x0100000c;
const inner = (cpu) => ({ bits: 64, littleEndian: true, cpu, subtype: 3, filetype: 1 });
const slice = (cpu, offset, size = 0x40n) => ({ cpu, subtype: 3, offset, size, align: null });
const attempt = (fn) => { try { fn(); return 'accepted'; } catch (e) { return `rejected:${e.message}`; } };

function matrix(mod) {
  return {
    h1_slice_in_table: attempt(() => mod.validateFatSlice(slice(CPU_X86_64, 40n), inner(CPU_X86_64), 0x400, { tableEnd: 48n, strictPageAlignment: false })),
    h1_slice_in_header_default: attempt(() => mod.validateFatSlice(slice(CPU_X86_64, 8n), inner(CPU_X86_64), 0x400, { strictPageAlignment: false })),
    ctl_slice_after_table: attempt(() => mod.validateFatSlice(slice(CPU_X86_64, 48n), inner(CPU_X86_64), 0x400, { tableEnd: 48n, strictPageAlignment: false })),
    h2_container_overlap: attempt(() => mod.validateFatContainer([slice(CPU_X86_64, 40n, 0x40n), slice(CPU_ARM64, 0x100n, 0x40n)])),
    h2_container_overlap_fat64: attempt(() => mod.validateFatContainer([slice(CPU_X86_64, 64n, 0x40n), slice(CPU_ARM64, 0x100n, 0x40n)], { fat64: true })),
    ctl_container_ok: attempt(() => mod.validateFatContainer([slice(CPU_X86_64, 48n, 0x40n), slice(CPU_ARM64, 0x100n, 0x40n)])),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(28), 'base', base[k], '| head', head[k]);
for (const k of ['h1_slice_in_table', 'h1_slice_in_header_default', 'h2_container_overlap', 'h2_container_overlap_fat64']) assert.match(head[k], /^rejected:.*overlaps/i, k);
for (const k of ['ctl_slice_after_table', 'ctl_container_ok']) { assert.equal(head[k], 'accepted', k); assert.equal(base[k], 'accepted', k); }
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
