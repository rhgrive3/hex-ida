// PR #9993 lane J3 replay for ledger row 235 (js/binary/macho-dyld.js, batch 8).
// B8 base 7fd4d3082 vs live parseChainedBindingSites / parseChainedImports on
// crafted LC_DYLD_CHAINED_FIXUPS payloads (fixture shape from
// tests/issue-4259-chained-bind-addend.mjs):
//  H1 binding sites are decoded fail-closed when imports are unavailable (null)
//  H2 payload shorter than the 28-byte header / unsupported version fails closed
//  H3 DYLD_CHAINED_PTR_64_OFFSET rebase whose imageBase+target overflows 64 bits
//     is reported as an invalid site instead of an opaque decode failure
//  (static) max_valid_pointer == 0 means no limit in chainedPointerSites /
//  resolveMachOPointer; the binding-site observation below does not diverge.
//  H4 chained import special ordinal < -3 (retained under the B6 reason name
//     'invalid-dylib-ordinal'; executed in repro-pr-9993-J3-234.mjs)
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/macho-dyld.js';

function payload({ version = 0, format = 2, raw = (1n << 63n), dcSize = 0x80 } = {}) {
  const bytes = new Uint8Array(0x300);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, version, true);
  view.setUint32(4, 28, true);
  view.setUint32(28, 1, true);
  view.setUint32(32, 8, true);
  view.setUint32(36, 24, true);
  view.setUint16(40, 0x1000, true);
  view.setUint16(42, format, true);
  view.setBigUint64(44, 0n, true);
  view.setUint32(52, 0, true);
  view.setUint16(56, 1, true);
  view.setUint16(58, 0, true);
  view.setBigUint64(0x100, raw, true);
  const r = { length: bytes.length, bytes, u16: (o) => view.getUint16(o, true), u32: (o) => view.getUint32(o, true), u64: (o) => view.getBigUint64(o, true) };
  return { r, dc: { offset: 0, size: dcSize } };
}
function run(mod, opts, { imports = [{ name: '_fn', sites: [] }], imageBase = 0x1000n } = {}) {
  const { r, dc } = payload(opts);
  const segment = { address: imageBase, size: 0x1000n, fileOffset: 0x100n, fileSize: 0x200n };
  const image = {
    imageBase, metadata: { chainedFixups: { complete: true, importsComplete: true } }, warnings: [], segments: [segment],
    addressToOffset(a) { return a >= imageBase && a < imageBase + 0x200n ? 0x100n + (a - imageBase) : null; },
  };
  try {
    const status = mod.parseChainedBindingSites(r, dc, image, imports, [segment]);
    return { sites: status.bindingSites ?? null, complete: status.bindingSitesComplete, reasons: (status.bindingSiteReasons || []).slice(0, 2).join(' | ') || null, importSites: Array.isArray(imports) ? imports[0].sites.length : null };
  } catch (e) { return { throws: `${e?.constructor?.name}: ${String(e?.message).slice(0, 60)}` }; }
}
// DYLD_CHAINED_PTR_64_OFFSET (6) rebase: bind=0, target (36 bits) = 0xfffffffff, imageBase near 2^64.
const rebase6 = 0xfffffffffn;
function matrix(mod) {
  return {
    h1_imports_null_bind: run(mod, {}, { imports: null }),
    h2_payload_too_short: run(mod, { dcSize: 20 }),
    h2_version_1: run(mod, { version: 1 }),
    h3_offset_rebase_overflow: run(mod, { format: 6, raw: rebase6 }, { imageBase: 0xfffffffff0000000n }),
    obs_ptr32_max_valid_zero: run(mod, { format: 3, raw: 0x1010n }),
    ctl_bind_ok: run(mod, {}),
    ctl_offset_rebase_ok: run(mod, { format: 6, raw: 0x10n }),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(28), '\n  base', JSON.stringify(base[k]), '\n  head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
assert.match(base.h1_imports_null_bind.throws, /TypeError/);
assert.equal(head.h1_imports_null_bind.complete, false);
assert.equal(head.h1_imports_null_bind.sites, 0);
assert.match(head.h2_payload_too_short.reasons, /payload is missing or truncated/);
assert.equal(base.h2_version_1.sites, 1);
assert.equal(head.h2_version_1.sites, 0);
assert.match(head.h2_version_1.reasons, /version 1 is not supported/);
assert.match(head.h3_offset_rebase_overflow.reasons, /overflows 64-bit address space/);
for (const k of ['ctl_bind_ok', 'ctl_offset_rebase_ok', 'obs_ptr32_max_valid_zero']) assert.deepEqual(base[k], head[k], k);
console.log('PR9993 J3 row 235: chained binding-site fail-closed hunks reproduced against base; controls unchanged');
