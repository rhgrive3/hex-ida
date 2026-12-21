// PR #9993 lane J3 replay for ledger row 242 (js/binary/pe-chpe.js, batch 8).
// Crafted ARM64EC/ARM64X PE images through parsePE, with pe-chpe.js swapped
// between the B8 base 7fd4d3082 blob and the live blob.
//  H1 (hybrid flag only after CHPE header validation): CONFLICTS with the newer
//     deliberate main contract (tests/audit-track-7.test.mjs T7-P1-3 and
//     tests/phase4/binary/issue-8184-*.test.mjs Criterion 6): a non-zero
//     CHPEMetadataPointer keeps metadata.hybrid=true even when the metadata is
//     invalid.  The defect the hunk guarded against (claiming ISA ranges from a
//     bogus pointer) cannot occur: chpeCodeMapInvalid makes archAt() return
//     null, the code map is empty and image.arch is not rewritten.
//  H2 ARM64X (machine 0xA64E) must not be relabelled arm64ec.
// PE builder copied from tests/phase4/binary/issue-8184-pe-arm64ec-chpe-codemap.test.mjs.
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/pe-chpe.js';

const IMAGE_BASE64 = 0x140000000n;
const TEXT_RVA = 0x1000;
const RDATA_RVA = 0x2000;
const LOAD_CONFIG_RVA = 0x2000;
const LOAD_CONFIG_FILE = 0x600;
const CHPE_META_RVA = 0x2100;
const CHPE_META_FILE = 0x700;
const CHPE_MAP_RVA = 0x2160;
const CHPE_MAP_FILE = 0x760;

function buildARM64ECPE({
  machine = 0x8664,
  loadConfigDeclaredSize = 208,
  loadConfigDirectorySize = loadConfigDeclaredSize,
  hasLoadConfig = true,
  chpeMetadataPointer = hasLoadConfig && loadConfigDeclaredSize >= 208 ? IMAGE_BASE64 + BigInt(CHPE_META_RVA) : 0n,
  chpeVersion = 1,
  chpeCodeMapRva = CHPE_MAP_RVA,
  chpeCodeMapCount = null,
  codeMapEntries = [
    { startOffset: 0x1000 | 1, length: 4 }, // ARM64EC ret
    { startOffset: 0x1100 | 2, length: 6 }, // AMD64 mov eax, 3; ret
  ],
} = {}) {
  const bytes = new Uint8Array(0x1000);
  const view = new DataView(bytes.buffer);
  const u16 = (o, x) => view.setUint16(o, x, true);
  const u32 = (o, x) => view.setUint32(o, x >>> 0, true);
  const u64 = (o, x) => view.setBigUint64(o, BigInt(x), true);
  const put = (o, s) => bytes.set(new TextEncoder().encode(s), o);

  // DOS Header
  u16(0, 0x5a4d);
  u32(0x3c, 0x80);

  // PE Header
  u32(0x80, 0x00004550);
  const coff = 0x84;
  u16(coff + 0, machine); // Machine
  u16(coff + 2, 2);      // NumberOfSections = 2
  u16(coff + 16, 0xf0);  // SizeOfOptionalHeader = 240
  u16(coff + 18, 0x0022);// Characteristics = EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE

  // Optional Header (PE32+)
  const opt = coff + 20;
  u16(opt + 0, 0x20b); // Magic = PE32+
  u32(opt + 16, TEXT_RVA); // AddressOfEntryPoint = 0x1000
  u32(opt + 20, TEXT_RVA); // BaseOfCode = 0x1000
  u64(opt + 24, IMAGE_BASE64); // ImageBase
  u32(opt + 32, 0x1000); // SectionAlignment = 4096
  u32(opt + 36, 0x200);  // FileAlignment = 512
  u32(opt + 56, 0x3000); // SizeOfImage
  u32(opt + 60, 0x200);  // SizeOfHeaders
  u32(opt + 108, 16);    // NumberOfRvaAndSizes

  const dirBase = opt + 112;
  if (hasLoadConfig) {
    u32(dirBase + 10 * 8, LOAD_CONFIG_RVA);
    u32(dirBase + 10 * 8 + 4, loadConfigDirectorySize);
  }

  // Sections
  // .text
  let s = opt + 0xf0;
  put(s, '.text');
  u32(s + 8, 0x1000);
  u32(s + 12, TEXT_RVA);
  u32(s + 16, 0x400);
  u32(s + 20, 0x200);
  u32(s + 36, 0x60000020); // EXECUTE | READ | CODE

  // .rdata
  s += 40;
  put(s, '.rdata');
  u32(s + 8, 0x1000);
  u32(s + 12, RDATA_RVA);
  u32(s + 16, 0x400);
  u32(s + 20, 0x600);
  u32(s + 36, 0x40000040); // READ | INITIALIZED_DATA

  // .text code contents:
  // 0x1000 (offset 0x200): A64 ret instruction (c0 03 5f d6)
  bytes[0x200] = 0xc0;
  bytes[0x201] = 0x03;
  bytes[0x202] = 0x5f;
  bytes[0x203] = 0xd6;

  // 0x1100 (offset 0x300): x86_64 mov eax, 3; ret (b8 03 00 00 00 c3)
  bytes[0x300] = 0xb8;
  bytes[0x301] = 0x03;
  bytes[0x302] = 0x00;
  bytes[0x303] = 0x00;
  bytes[0x304] = 0x00;
  bytes[0x305] = 0xc3;

  // Load Config Directory (.rdata, offset 0x600)
  if (hasLoadConfig) {
    u32(LOAD_CONFIG_FILE + 0, loadConfigDeclaredSize);
    if (loadConfigDeclaredSize >= 208) {
      u64(LOAD_CONFIG_FILE + 200, chpeMetadataPointer);
    }
  }

  // IMAGE_ARM64EC_METADATA (.rdata, offset 0x700)
  const actualCount = chpeCodeMapCount !== null ? chpeCodeMapCount : codeMapEntries.length;
  u32(CHPE_META_FILE + 0, chpeVersion);
  u32(CHPE_META_FILE + 4, chpeCodeMapRva);
  u32(CHPE_META_FILE + 8, actualCount);

  // IMAGE_CHPE_RANGE_ENTRY array (.rdata, offset 0x760)
  codeMapEntries.forEach((entry, idx) => {
    u32(CHPE_MAP_FILE + idx * 8 + 0, entry.startOffset);
    u32(CHPE_MAP_FILE + idx * 8 + 4, entry.length);
  });

  return bytes;
}

const { parsePE } = await liveModule('js/binary/pe.js');
const { ByteView } = await liveModule('js/binary/reader.js');
const core = await liveModule('js/binary/pe-loader-core.js');

// Parse once with the live loader (sections, imageBase, sizeOfImage), then
// reset the CHPE-owned state and re-run the module under test on the same
// load-config bytes.
function rerun(mod, opts) {
  const bytes = buildARM64ECPE(opts);
  const image = parsePE(bytes);
  const proto = Object.getPrototypeOf(image)?.format === 'pe' ? Object.getPrototypeOf(image) : image;
  for (const target of new Set([image, proto])) { target.chpeCodeMap = []; target.arch = opts.machine === 0xa64e ? 'arm64x' : 'x86_64'; }
  for (const key of ['_chpeParsed', 'hybrid', 'isHybrid', 'chpe']) delete image.metadata[key];
  if (image.metadata.loadConfig) { delete image.metadata.loadConfig.chpeCodeMapInvalid; delete image.metadata.loadConfig.chpeCodeMap; }
  const partials = [];
  const budget = { partial: (reason) => partials.push(reason), take: () => true, warn: () => {} };
  mod.parseCHPELoadConfig(new ByteView(bytes, { littleEndian: true }), LOAD_CONFIG_FILE, 208, image, budget, core.mappedFileRangeForRva, core.mappedFileSpanForRva);
  return {
    arch: image.arch, hybrid: image.metadata.hybrid ?? null, codeMap: (image.chpeCodeMap || []).length,
    invalid: image.metadata.loadConfig?.chpeCodeMapInvalid === true,
    archAt1000: image.archAt ? image.archAt(IMAGE_BASE64 + 0x1000n) : null,
    partial: partials.includes('load-config:chpe-codemap-invalid'),
  };
}
function matrix(mod) {
  return {
    h1_pointer_unmapped: rerun(mod, { chpeMetadataPointer: IMAGE_BASE64 + 0x99000n }),
    h1_codemap_unbacked: rerun(mod, { chpeCodeMapRva: 0x9000 }),
    h2_arm64x_valid: rerun(mod, { machine: 0xa64e }),
    ctl_arm64ec_valid: rerun(mod, {}),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(22), '\n  base', JSON.stringify(base[k]), '\n  head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
for (const k of ['h1_pointer_unmapped', 'h1_codemap_unbacked']) {
  // Main contract: hybrid flag preserved, but no ISA claim survives.
  assert.deepEqual(head[k], { arch: 'x86_64', hybrid: true, codeMap: 0, invalid: true, archAt1000: null, partial: true }, k);
}
assert.equal(base.h2_arm64x_valid.arch, 'arm64ec', 'base relabels ARM64X as arm64ec');
assert.equal(head.h2_arm64x_valid.arch, 'arm64x');
assert.equal(head.h2_arm64x_valid.codeMap, 2);
assert.deepEqual(base.ctl_arm64ec_valid, head.ctl_arm64ec_valid);
console.log('PR9993 J3 row 242: ARM64X hunk retained; pre-validation hybrid flag reconciled with the T7-P1-3/#8184 contract');
