// PR #9993 lane J1 replay: ledger row 269 (B9) for js/core/bridge-hexsig.js.
//
// B9 added a JS-side HSIG header validator (magic, version, arch mask, total
// size, section bounds, FNV-1a checksum, 224 KiB cap) in front of
// hex_hexsig_mount and staged the pack in the WASM scratch arena. Runs the
// live bridge and the exact B9 base bridge against the committed real
// wasm/hex_engine.wasm (both module copies share one engine instance).
//
// Observable defect on the base: a malformed pack mounted after a valid one is
// written over the live pack slot (slot 4 reset + overwrite) before the engine
// rejects it, so the previously mounted signature no longer matches.
//
// Usage: node docs/audit/repro-pr-9993-j1-bridge-hexsig.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/core/bridge-hexsig.js';
const live = await loadLive(PATH);
const telemetry = await loadLive('js/core/wasm-telemetry.js');
const { encodeHsig1Pack } = await loadLive('js/analysis/signature/hex-sig-pack.js');
const { HEXSIG_ARCH_ARM64, HEXSIG_ENTRY_FLAGS } = await loadLive('js/analysis/signature/hex-sig-extractor.js');
assert.equal(await live.ensureHexSigWasmReady(), true, 'real WASM must load');

const words = [0x90000001, 0xa9be7bfd, 0x91004021, 0x94000000, 0xf100001f, 0xa8c27bfd, 0xd65f03c0, 0xd503201f];
const code = new Uint8Array(new Uint32Array(words).buffer);
const norm = live.hexsigNormalizeArm64Ex(code, live.HEX_SIG_FLAG_CROSS_TOOLCHAIN);
assert.ok(norm, 'normalizer runs in WASM');
const pack = (version = 1) => encodeHsig1Pack({
  archMask: HEXSIG_ARCH_ARM64,
  version,
  entries: [{
    symbolName: 'sym_valid', arch: HEXSIG_ARCH_ARM64, prologueLen: 32, minFuncLen: 32,
    pattern: norm.norm, mask: norm.mask, prologueHash64: norm.hash64,
    flags: HEXSIG_ENTRY_FLAGS.HAS_WILDCARDS, libId: 0, baseConfidence: 920,
    ...(version ? { normalizerVersion: version } : {}),
  }],
});
const fnv = (b) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ ((i >= 0x1c && i < 0x20) ? 0 : b[i]), 0x01000193) >>> 0;
  return h;
};
const reseal = (b) => { new DataView(b.buffer, b.byteOffset, b.byteLength).setUint32(0x1c, fnv(b), true); return b; };
const mutate = (fn, keepCrc = false) => { const b = pack().slice(); fn(new DataView(b.buffer), b); return keepCrc ? b : reseal(b); };
const malformed = {
  'bad-magic': mutate((_dv, b) => { b[0] = 0x58; }),
  'bad-checksum': mutate((dv) => { dv.setUint32(0x1c, dv.getUint32(0x1c, true) ^ 1, true); }, true),
  'unsupported-version-3': mutate((dv) => dv.setUint16(0x04, 3, true)),
  'arch-mask-unknown-bit': mutate((dv) => dv.setUint16(0x06, 0x0005, true)),
  'total-size-mismatch': mutate((dv) => dv.setUint32(0x18, dv.getUint32(0x18, true) + 8, true)),
  'entries-off-misaligned': mutate((dv) => dv.setUint32(0x0c, 36, true)),
  'entries-past-end': mutate((dv) => dv.setUint32(0x08, 0x10000, true)),
};
const flags = live.HEX_SIG_FLAG_CROSS_TOOLCHAIN | live.HEX_SIG_FLAG_STRIP_LANDING_PADS
  | live.HEX_SIG_FLAG_SHORT_STUB_GUARD | live.HEX_SIG_FLAG_HASH_PREFILTER;
const matchStatus = (mod) => mod.hexsigMatchBatch(code, [{ codeOff: 0, codeLen: code.length, funcSize: code.length }],
  live.HEX_SIG_ARCH_ARM64, flags, 0)?.[0]?.status ?? null;

function run(mod) {
  const out = [];
  out.push(['valid-v1-mounts', mod.hexsigMountPack(pack(1)) === true && matchStatus(mod) === live.HEX_SIG_MATCH_PROLOGUE]);
  // v2 (reviewed contract 3217d6307 / b3889bc73) must pass the JS validator and
  // reach the engine. The committed wasm/hex_engine.wasm is the main projection
  // (60e348203) whose hex_hexsig_mount still answers HEX_ERR_UNSUPPORTED (4) for
  // v2, so only the JS-side admission is asserted here.
  telemetry.resetAllTelemetry();
  mod.hexsigMountPack(pack(2));
  out.push(['valid-v2-passes-js-validator', telemetry.getFallbackCount('hexsig:invalid_pack') === 0]);
  for (const [name, bytes] of Object.entries(malformed)) {
    assert.equal(mod.hexsigMountPack(pack(1)), true);
    telemetry.resetAllTelemetry();
    const r = mod.hexsigMountPack(bytes);
    const rejectedInJs = r === null && telemetry.getFallbackCount('hexsig:invalid_pack') === 1;
    const priorPackIntact = matchStatus(mod) === live.HEX_SIG_MATCH_PROLOGUE;
    out.push([`${name}:rejected-before-engine`, rejectedInJs]);
    out.push([`${name}:prior-pack-intact`, priorPackIntact]);
  }
  const oversize = new Uint8Array(224 * 1024 + 8);
  out.push(['oversize-rejected', mod.hexsigMountPack(oversize) === null]);
  return out;
}

const summarize = (rs) => ({ pass: rs.filter(([, ok]) => ok).length, total: rs.length, failures: rs.filter(([, ok]) => !ok).map(([n]) => n) });
const liveRes = summarize(run(live));
const base = await loadHistorical(BATCH[9].base, PATH);
const baseRes = summarize(run(base));
const original = await loadHistorical(BATCH[9].source, PATH);
const origRes = summarize(run(original));
// Restore a valid mount for anyone sharing the process.
live.hexsigMountPack(pack(1));
console.log(JSON.stringify({
  path: PATH, liveBlob: liveBlob(PATH), baseBlob: gitBlob(BATCH[9].base, PATH), originalBlob: gitBlob(BATCH[9].source, PATH),
  live: liveRes, base: baseRes, original: origRes,
}, null, 1));
assert.equal(liveRes.pass, liveRes.total, 'live bridge must pass every case');
assert.ok(baseRes.pass < baseRes.total, 'B9 base must diverge');
