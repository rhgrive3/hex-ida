// REG-UI-UNMAPPED-STRINGS: for an ARM64 ELF (prog.elf) the Explorer Strings
// tab opened with ".rodata 0x00000001", ".text 0x00000009", ... — section
// names from the non-SHF_ALLOC .shstrtab shown as if 0x1 were a memory address
// — before the program's own "hello from hex test" in .rodata, and the
// "Completed scanning" line was styled as an amber warning. Expected: strings
// of loaded sections come first, unloaded-section strings come last and are
// identified by file offset with no address actions, and a finished scan is a
// muted hint.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { createProductSurfaceQueries, isUnmappedFileRegion } from '../js/analysis/query/product-surface.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';

const SNAPSHOT = createAnalysisSnapshot({ binaryId: 'reg-ui-unmapped-strings', analysisEpoch: 1 });

// Region fields as window.__app.store.get('regions') reports them for prog.elf.
const SHSTRTAB = { id: 'p0_s2', kind: 'section', name: '.shstrtab', section: '.shstrtab', fileOffset: 0x6c0n, vmAddr: 0n, size: 0x3dn, declaredSize: 0x3dn, exec: false, write: false, read: false, cstrings: true };
const STRTAB = { id: 'p0_s3', kind: 'section', name: '.strtab', section: '.strtab', fileOffset: 0x6fdn, vmAddr: 0n, size: 0x95n, declaredSize: 0x95n, exec: false, write: false, read: false, cstrings: true };
const RODATA = { id: 'p0_s4', kind: 'section', name: '.rodata', section: '.rodata', fileOffset: 0x158n, vmAddr: 0x200158n, size: 0x50n, declaredSize: 0x50n, exec: false, write: false, read: true, cstrings: true };

const ROWS = {
  p0_s2: [{ addr: 0x1n, text: '.rodata' }, { addr: 0x9n, text: '.text' }],
  p0_s3: [{ addr: 0x1n, text: 'prog.c' }],
  p0_s4: [{ addr: 0x200158n, text: 'hello from hex test' }],
};

function makeApp(regions) {
  return {
    analysisQueries: { snapshot: async () => SNAPSHOT },
    backend: {
      gen: 1,
      strings: async (request) => ({ complete: true, scannedBytes: request.maxBytes, results: ROWS[request.regionId] || [] }),
    },
    store: { get: (key) => (key === 'regions' ? regions : key === 'sliceIndex' ? 0 : null) },
  };
}

test('REG-UI-UNMAPPED-STRINGS: loaded-section strings are listed before unloaded ones', async () => {
  const result = await createProductSurfaceQueries(makeApp([SHSTRTAB, STRTAB, RODATA]))
    .strings(SNAPSHOT, {}, { offset: 0, limit: 20 });
  assert.equal(result.completeness, 'complete');
  assert.deepEqual(result.value.map((r) => r.text), ['hello from hex test', '.rodata', '.text', 'prog.c']);
  assert.equal(result.value[0].region.section, '.rodata');
});

test('REG-UI-UNMAPPED-STRINGS: unmapped-region predicate', () => {
  assert.equal(isUnmappedFileRegion(SHSTRTAB), true);
  assert.equal(isUnmappedFileRegion(STRTAB), true);
  assert.equal(isUnmappedFileRegion(RODATA), false);
  // Mach-O regions carry no read/write flags: never treated as unloaded.
  assert.equal(isUnmappedFileRegion({ section: '__cstring', vmAddr: 0n, exec: false, cstrings: true }), false);
  // A readable section at VA 0 (e.g. a raw blob or firmware image) is loaded.
  assert.equal(isUnmappedFileRegion({ section: '.rodata', vmAddr: 0n, read: true, write: false, exec: false }), false);
  // A non-alloc section is not unloaded if it somehow has a VA.
  assert.equal(isUnmappedFileRegion({ section: '.x', vmAddr: 0x1000n, read: false, write: false, exec: false }), false);
  assert.equal(isUnmappedFileRegion(null), false);
});

test('REG-UI-UNMAPPED-STRINGS: rows show the file offset and the done note is not a warning', async () => {
  // product-hardened.js imports the browser UI; check its rendering contract
  // through the exported offset helper and the source of the done note.
  const { unmappedStringFileOffset } = await import('../js/ui/product-hardened.js');
  assert.equal(unmappedStringFileOffset({ addr: 0x1n, region: SHSTRTAB }), 0x6c1n);
  assert.equal(unmappedStringFileOffset({ addr: 0x9n, region: SHSTRTAB }), 0x6c9n);
  assert.equal(unmappedStringFileOffset({ addr: 0x1n, region: { ...SHSTRTAB, fileOffset: undefined } }), null);
  const src = fs.readFileSync(new URL('../js/ui/product-hardened.js', import.meta.url), 'utf8');
  assert.match(src, /h\('p', 'ui-hint ui-complete-note', doneText\)/);
  assert.doesNotMatch(src, /ui-partial-note ui-complete-note/);
  assert.doesNotMatch(src, /canonical string artifact incrementally/);
});
