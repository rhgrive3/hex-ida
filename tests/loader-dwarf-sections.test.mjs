import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzedFixture, debugRows } from './helpers/loader-dwarf.mjs';
import { loaderTruth } from './helpers/loader-truth.mjs';
import { workerClient } from './helpers/performance-worker.mjs';
import { DEBUG_DEFAULT_BUDGET, extractFunctionPrototypes, parseDebugInfo } from '../js/analysis/debug/dwarf.js';
import { dwarfSectionKey, parseDwarfForests, prepareDwarfSections } from '../js/analysis/debug/dwarf-sections.js';

// REG-DWARF-RAW-SECTIONS. One source, five containers: the same facts.
const signatures = (analysis) => Object.values(analysis.funcPrototypes).map((p) => p.signature).sort();
const fileOf = (bytes) => ({ size:bytes.length, read:async (offset, length) => bytes.slice(Number(offset), Number(offset) + length) });

test('compressed sections with signature-referenced type units match plain DWARF 5', async () => {
  const plain = await analyzedFixture('a64-dw5.so'), packed = await analyzedFixture('a64-types-gz.so');
  assert.deepEqual(signatures(packed.analysis), signatures(plain.analysis));
  assert.deepEqual(Object.keys(packed.analysis.dwarfTypes).sort(), Object.keys(plain.analysis.dwarfTypes).sort());
  assert.deepEqual([...packed.analysis.dwarfEnums.keys()].sort(), ['Mode', 'Plain']);
});

test('an unlinked object is relocated before it is read', async () => {
  const linked = await analyzedFixture('a64-dw5.so'), object = await analyzedFixture('a64-dw5.o');
  assert.deepEqual(signatures(object.analysis), signatures(linked.analysis));
  assert.equal(object.signature('_ZN5Shape4areaEi'), 'int area(struct Shape * this, int k)');
  // Untouched bytes would name every DIE from .debug_str offset 0.
  assert.equal(new Set(Object.values(object.analysis.funcPrototypes).map((p) => p.name)).size > 5, true);
});

test('REG-ELF-COMPRESSED-RELOCS relocations of a compressed section are not range errors', async () => {
  const { image } = await analyzedFixture('x64-gcc-gz.o');
  assert.equal(image.warnings.some((w) => /relocation offset/.test(w)), false);
  assert.ok(image.compressedSectionRelocations.length > 20);
});

test('REG-DWARF-OBJECT32 a 32-bit object keeps the canonical addresses', async () => {
  const wide = await analyzedFixture('a64-dw5.o'), object = await analyzedFixture('i386-dw5.o');
  assert.deepEqual(signatures(object.analysis), signatures(wide.analysis));
  assert.equal(object.signature('_ZN5Shape4areaEi'), 'int area(struct Shape * this, int k)');
  assert.ok(object.analysis.functionDwarfTypes[String(object.address('_ZN5Shape4areaEi'))]);
  assert.equal(object.analysis.dwarfGlobals.get(object.address('global_point').toString(16)).name, 'global_point');
});

// REG-DWARF-FOREIGN-SPLIT-UNIT: a second unit with an id that no skeleton has.
for (const version of [4, 5]) {
  test(`split DWARF ${version}: units of another build are neither read nor charged`, async () => {
    const program = await analyzedFixture(`split${version}.so`), dwo = await analyzedFixture(`split${version}.dwo`);
    const main = prepareDwarfSections(program.image, debugRows(program.image, program.bytes)).main;
    const split = prepareDwarfSections(null, debugRows(dwo.image, dwo.bytes)).split;
    const alone = parseDwarfForests({ main, splits:[split] });
    const own = alone[1].units.find((unit) => unit.dwoId != null);
    const id = new Uint8Array(8); new DataView(id.buffer).setBigUint64(0, own.dwoId, true);
    const foreign = split.debug_info.slice();
    const at = foreign.findIndex((_, i) => id.every((byte, j) => foreign[i + j] === byte));
    assert.ok(at > 0);
    foreign[at] ^= 0xff;
    const mixedInfo = new Uint8Array(foreign.length * 2);
    mixedInfo.set(foreign); mixedInfo.set(split.debug_info, foreign.length);
    const mixed = parseDwarfForests({ main, splits:[{ ...split, debug_info:mixedInfo }] });
    assert.equal(mixed.length, 2);
    assert.equal(mixed[1].dies.size, alone[1].dies.size);
    assert.equal([...mixed[1].dies.keys()].every((offset) => offset >= foreign.length), true);
    // The refused file came first and used up nothing the right one needs.
    const budget = { ...DEBUG_DEFAULT_BUDGET, maxRecords:alone[0].dies.size + alone[1].dies.size };
    const late = parseDwarfForests({ main, splits:[{ ...split, debug_info:foreign }, split] }, { budget });
    assert.equal(late[1]?.dies.size, alone[1].dies.size);
  });
}

async function session(name, run, tag = name) {
  const client = await workerClient(new URL(`../js/platform/worker.js?dwarf-${tag}`, import.meta.url));
  try {
    await client.request({ t:'open', file:fileOf(loaderTruth(name)) });
    return await run(client);
  } finally { client.close(); }
}

for (const version of [4, 5]) {
  test(`split DWARF ${version}: a .dwo joins the skeleton that names its id`, () => session(`split${version}.so`, async (client) => {
    assert.deepEqual((await client.request({ t:'analyze' })).funcPrototypes, {});
    const other = await client.request({ t:'attachDebugFile', file:fileOf(loaderTruth(`split${9 - version}.dwo`)) });
    assert.equal(other.identity, 'dwo-id');
    assert.deepEqual((await client.request({ t:'analyze' })).funcPrototypes, {}, 'the unit of another build adds nothing');
    await client.request({ t:'attachDebugFile', file:fileOf(loaderTruth(`split${version}.dwo`)) });
    const analysis = await client.request({ t:'analyze' });
    assert.deepEqual(signatures(analysis), signatures((await analyzedFixture('a64-dw5.so')).analysis));
    assert.equal(analysis.dwarfGlobals.size, 3);
  }));
}

test('REG-DWARF-LARGE-SECTION a section above one read still leaves the others usable', async () => {
  const { bytes, image, analysis } = await analyzedFixture('a64-dw5.so');
  const section = image.sections.find((s) => s.name === '.debug_str'), size = Number(section.fileSize);
  const large = new Uint8Array(bytes.length + 9 * 1024 * 1024), view = new DataView(large.buffer);
  large.set(bytes);
  large.set(bytes.subarray(Number(section.fileOffset), Number(section.fileOffset) + size), bytes.length);
  const header = Number(view.getBigUint64(0x28, true)) + 64 * section.index;
  view.setBigUint64(header + 24, BigInt(bytes.length), true);
  view.setBigUint64(header + 32, 9n * 1024n * 1024n, true);
  const client = await workerClient(new URL('../js/platform/worker.js?dwarf-large', import.meta.url));
  try {
    await client.request({ t:'open', file:fileOf(large) });
    assert.deepEqual(signatures(await client.request({ t:'analyze' })), signatures(analysis));
  } finally { client.close(); }
});

test('REG-DEBUG-FILE-IDENTITY a request uses only the debug files it names', () => session('split5.so', async (client) => {
  await client.request({ t:'attachDebugFile', debugFileId:'one', file:fileOf(loaderTruth('split5.dwo')) });
  assert.deepEqual((await client.request({ t:'analyze' })).funcPrototypes, {});
  assert.ok(signatures(await client.request({ t:'analyze', debugFiles:['one'] })).length > 5);
}, 'named'));

test('a debug file for a slice that does not exist is refused, not an error', async () => {
  const arches = [[0x0100000c, 0, loaderTruth('m64.dylib')], [0x01000007, 3, loaderTruth('mx64.dylib')]];
  const at = arches.map((_, i) => 0x4000 + 0x10000 * i), fat = new Uint8Array(0x24000), view = new DataView(fat.buffer);
  view.setUint32(0, 0xcafebabe); view.setUint32(4, 2);
  arches.forEach(([cpu, sub, bytes], i) => {
    assert.ok(bytes.length <= 0x10000);
    [cpu, sub, at[i], bytes.length, 14].forEach((value, j) => view.setUint32(8 + 20 * i + 4 * j, value));
    fat.set(bytes, at[i]);
  });
  const client = await workerClient(new URL('../js/platform/worker.js?dwarf-fat', import.meta.url));
  try {
    await client.request({ t:'open', file:fileOf(fat) });
    assert.deepEqual(await client.request({ t:'attachDebugFile', sliceIndex:9, file:fileOf(loaderTruth('full.debug')) }), { matched:false, reason:'no-image' });
  } finally { client.close(); }
});

test('a stripped library takes names, extents and types from its debug file only', () => session('full.stripped', async (client) => {
  const before = await client.request({ t:'analyze' });
  assert.equal(before.names.includes('_ZL7on_loadv'), false);
  assert.deepEqual(await client.request({ t:'attachDebugFile', file:fileOf(loaderTruth('split5.so')) }), { matched:false, reason:'build-id-mismatch' });
  assert.deepEqual(await client.request({ t:'attachDebugFile', file:fileOf(loaderTruth('a64be.so')) }), { matched:false, reason:'architecture-mismatch' });
  assert.deepEqual(await client.request({ t:'attachDebugFile', file:fileOf(loaderTruth('full.debug')) }), { matched:true, identity:'build-id', split:false });
  const after = await client.request({ t:'analyze' });
  assert.ok(after.names.includes('_ZL7on_loadv'), 'a static function of the unstripped build');
  assert.deepEqual(signatures(after), signatures((await analyzedFixture('a64-dw5.so')).analysis));
}));

test('section names, corrupt compression and foreign relocations stay bounded', async () => {
  assert.equal(dwarfSectionKey('.debug_line'), null);
  assert.equal(dwarfSectionKey('__debug_info', '__TEXT'), null);
  assert.equal(dwarfSectionKey('__debug_str_offs', '__DWARF').key, 'debug_str_offsets');
  assert.deepEqual(dwarfSectionKey('.debug_info.dwo'), { key:'debug_info', dwo:true, optional:false });
  const { image, bytes } = await analyzedFixture('a64-types-gz.so');
  const rows = debugRows(image, bytes).map((row) => ({ ...row, bytes:row.bytes.slice(0, row.bytes.length >> 1) }));
  const cut = prepareDwarfSections(image, rows);
  assert.ok(cut.diagnostics.some((d) => /could not be decompressed/.test(d)));
  assert.equal(prepareDwarfSections(image, debugRows(image, bytes), { maxBytes:16 }).main?.debug_info, undefined);
});

// `count` DWARF 5 units, each with one function reached by DW_FORM_addrx 0.
function indexedUnits(count, { shared = false } = {}) {
  const u32 = (n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];
  const abbrev = Uint8Array.from([1, 0x11, 1, 0x13, 0x0b, 0x73, 0x17, 0, 0, 2, 0x2e, 0, 0x03, 0x08, 0x11, 0x1b, 0, 0,
    3, 0x2e, 1, 0x03, 0x08, 0x11, 0x1b, 0, 0, 4, 0x05, 0, 0x03, 0x08, 0x49, 0x13, 0x4b, 0x0c, 0, 0, 5, 0x24, 0, 0x03, 0x08, 0x0b, 0x0b, 0x3e, 0x0b, 0, 0, 0]);
  const info = [], addr = shared ? [...u32(4 + count * 8), 5, 0, 8, 0] : [];
  for (let i = 0; i < count; i += 1) {
    if (!shared) addr.push(...u32(12), 5, 0, 8, 0);
    const base = addr.length;
    addr.push(...u32(0x1000 + i * 16), 0, 0, 0, 0);
    const head = [5, 0, 1, 8, 0, 0, 0, 0, 1, shared ? 0x16 : 0x0c, ...u32(base)];
    const int = 4 + head.length;
    const body = shared
      ? [...head, 5, 0x69, 0, 8, 5, 3, 0x66, 0, 0, 4, 0x61, 0, ...u32(int), 0, 4, 0x72, 0, ...u32(int), 1, 0, 0]
      : [...head, 2, 0x66, 0, 0, 0];
    info.push(...u32(body.length), ...body);
  }
  return { debug_info:Uint8Array.from(info), debug_abbrev:abbrev, debug_addr:Uint8Array.from(addr) };
}

test('REG-DWARF-LINEAR-CONTRIBUTIONS every unit finds its address table', () => {
  const parsed = parseDebugInfo(indexedUnits(200), undefined, { endian:'little' });
  const prototypes = extractFunctionPrototypes(parsed);
  assert.equal(Object.keys(prototypes).length, 200);
  assert.equal(prototypes[String(0x1000 + 199 * 16)].name, 'f');
  assert.equal(parsed.complete, true);
});

test('REG-DWARF-GO-SHARED-ADDR Go units share one table, and results are not arguments', () => {
  const sections = indexedUnits(3, { shared:true });
  const prototypes = extractFunctionPrototypes(parseDebugInfo(sections, undefined, { endian:'little' }));
  assert.deepEqual(Object.keys(prototypes), ['4096', '4112', '4128']);
  assert.equal(prototypes['4112'].signature, 'i f(i a)');
  // The same bytes from another producer stay unresolved (#6184).
  sections.debug_info = sections.debug_info.slice();
  for (let at = 0; at < sections.debug_info.length; at += 4 + sections.debug_info[at]) sections.debug_info[at + 13] = 0x0c;
  assert.deepEqual(Object.keys(extractFunctionPrototypes(parseDebugInfo(sections, undefined, { endian:'little' }))), ['4096']);
});
