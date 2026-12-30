import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzedFixture, debugRows } from './helpers/loader-dwarf.mjs';
import { loaderTruth } from './helpers/loader-truth.mjs';
import { workerClient } from './helpers/performance-worker.mjs';
import { dwarfSectionKey, prepareDwarfSections } from '../js/analysis/debug/dwarf-sections.js';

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

async function session(name, run) {
  const client = await workerClient(new URL(`../js/platform/worker.js?dwarf-${name}`, import.meta.url));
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
