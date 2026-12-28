// REG-UI-UNMAPPED-STRINGS: for an ARM64 ELF (prog.elf) the Explorer Strings
// tab opened with ".rodata 0x00000001", ".text 0x00000009", ... — section
// names from the non-SHF_ALLOC .shstrtab shown as if 0x1 were a memory address
// — before the program's own "hello from hex test" in .rodata, and the
// "Completed scanning" line was styled as an amber warning. Expected: strings
// of loaded sections come first, unloaded-section strings come last and are
// identified by file offset with no address actions, and a finished scan is a
// muted hint.
import assert from 'node:assert/strict';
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
  const {
    unmappedStringFileOffset,
    formatUnmappedStringRowModel,
    buildCanonicalStringsCompleteNote,
  } = await import('../js/ui/product-hardened.js');
  const { setLang, lang: getLang } = await import('../js/i18n.js');
  assert.equal(unmappedStringFileOffset({ addr: 0x1n, region: SHSTRTAB }), 0x6c1n);
  assert.equal(unmappedStringFileOffset({ addr: 0x9n, region: SHSTRTAB }), 0x6c9n);
  assert.equal(unmappedStringFileOffset({ addr: 0x1n, region: { ...SHSTRTAB, fileOffset: undefined } }), null);

  const prior = getLang();
  try {
    setLang('en');
    const rowEn = formatUnmappedStringRowModel({ addr: 0x1n, text: '.rodata', region: SHSTRTAB });
    assert.equal(rowEn.title, '.rodata');
    assert.equal(rowEn.subtitle, 'File offset 0x6C1 (not loaded into memory)');
    assert.equal(rowEn.meta, '.shstrtab');
    assert.equal(rowEn.action, null);
    assert.equal(rowEn.onClick, null);
    const noOffEn = formatUnmappedStringRowModel({ addr: 0x1n, text: '.rodata', region: { ...SHSTRTAB, fileOffset: undefined } });
    assert.equal(noOffEn.subtitle, 'Not loaded into memory');
    const noteEn = buildCanonicalStringsCompleteNote(3);
    assert.equal(noteEn.className, 'ui-hint ui-complete-note');
    assert.equal(noteEn.text, 'Completed scanning all 3/3 regions.');
    assert.doesNotMatch(noteEn.text, /canonical string artifact incrementally/);

    setLang('ja');
    const rowJa = formatUnmappedStringRowModel({ addr: 0x9n, text: '.text', region: SHSTRTAB });
    assert.equal(rowJa.subtitle, 'ファイル内 0x6C9（メモリには読み込まれません）');
    assert.equal(rowJa.action, null);
    assert.equal(rowJa.onClick, null);
    const noOffJa = formatUnmappedStringRowModel({ addr: 0x1n, text: '.text', region: { ...SHSTRTAB, fileOffset: undefined } });
    assert.equal(noOffJa.subtitle, 'メモリには読み込まれません');
    const noteJa = buildCanonicalStringsCompleteNote(3);
    assert.equal(noteJa.className, 'ui-hint ui-complete-note');
    assert.match(noteJa.text, /すべての領域（3\/3 領域）を調べ終えました/);
  } finally {
    setLang(prior);
  }
});

test('REG-UI-UNMAPPED-STRINGS: rejects invalid offsets and respects explicit mapped/unmapped flags', async () => {
  const { unmappedStringFileOffset } = await import('../js/ui/product-hardened.js');
  assert.equal(isUnmappedFileRegion({ section: '.x', vmAddr: 0x1000n, read: true, mapped: false }), true);
  assert.equal(isUnmappedFileRegion({ section: '.x', vmAddr: 0x1000n, read: true, unmapped: true }), true);
  assert.equal(isUnmappedFileRegion({ section: '.x', vmAddr: '', read: false, write: false, exec: false }), false);
  assert.equal(isUnmappedFileRegion({ section: '.x', vmAddr: false, read: false, write: false, exec: false }), false);
  for (const bad of [
    { addr: true, region: SHSTRTAB },
    { addr: '', region: SHSTRTAB },
    { addr: -1n, region: SHSTRTAB },
    { addr: 0x1n, region: { ...SHSTRTAB, fileOffset: -4n } },
    { addr: 0x1n, region: { ...SHSTRTAB, fileOffset: false } },
  ]) {
    assert.equal(unmappedStringFileOffset(bad), null);
  }
});

test('REG-UI-UNMAPPED-STRINGS (U20): openDataOrXrefTarget routes zerofill tails and unmapped regions to xrefs instead of navigating', async () => {
  const { openDataOrXrefTarget } = await import('../js/ui/product-base.js');
  // Mach-O/PE segment where declaredSize (vmsize) exceeds file-backed size (filesize).
  const segWithTail = { id: '__DATA', name: '__DATA', vmAddr: 0x220000n, size: 0x200n, declaredSize: 0x1000n, zerofill: false, read: true, write: true, exec: false };
  const regions = [SHSTRTAB, segWithTail];

  const sheetsOpened = [];
  const makeFakeNode = (tag = 'div') => {
    const attrs = new Map();
    const classes = new Set();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      id: '',
      textContent: '',
      hidden: false,
      style: {},
      dataset: {},
      children: [],
      get childNodes() { return node.children; },
      parentElement: null,
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, f) => { if (f === false) classes.delete(c); else classes.add(c); },
        contains: (c) => classes.has(c) || String(node.className).split(/\s+/).includes(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => attrs.delete(k),
      append: (...ns) => {
        for (const n of ns) {
          if (n && typeof n === 'object') {
            n.parentElement = node;
            node.children.push(n);
            if (String(n.className).includes('sheet')) sheetsOpened.push(n);
          }
        }
      },
      appendChild: (n) => { node.append(n); return n; },
      replaceChildren: (...ns) => { node.children = []; node.append(...ns); },
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      focus: () => {},
      remove: () => {},
    };
    return node;
  };
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const overlays = makeFakeNode('div');
  overlays.id = 'overlays';
  const toastEl = makeFakeNode('div');
  toastEl.id = 'toast';
  globalThis.document = {
    body: makeFakeNode('body'),
    activeElement: null,
    createElement: (tag) => makeFakeNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: (id) => (id === 'overlays' ? overlays : id === 'toast' ? toastEl : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.requestAnimationFrame = () => 0;

  const makeMock = () => {
    const navigated = [];
    const goToStringCalls = [];
    const router = { navigate: (p) => { navigated.push(p); return true; } };
    const app = {
      store: {
        get: (k) => (k === 'regions' ? regions : k === 'fileInfo' ? { name: 'tail.bin' } : null),
      },
      symbols: { nameAt: () => null },
      analysisQueries: {
        snapshot: async () => SNAPSHOT,
        xrefs: async () => ({ value: [], page: { offset: 0, limit: 2, returned: 0, total: 0, next: null }, completeness: 'complete' }),
      },
      ensureProgram: async () => ({ unsupported: true }),
      goToStringAddress: (reg, addr) => { goToStringCalls.push({ reg, addr }); },
    };
    return { app, router, navigated, goToStringCalls };
  };

  try {
    // 1. Address inside the file-backed range [0x220000, 0x220200) navigates normally.
    const inRange = makeMock();
    await openDataOrXrefTarget(inRange.app, inRange.router, 0x220100n, { label: 'g_init' });
    assert.deepEqual(inRange.navigated, [`/code/${0x220100n.toString()}`]);
    assert.equal(inRange.goToStringCalls.length, 1);

    // 2. Address in the zerofill tail [0x220200, 0x221000) opens xrefs sheet and does NOT navigate.
    const sheetsBefore = sheetsOpened.length;
    const inTail = makeMock();
    await openDataOrXrefTarget(inTail.app, inTail.router, 0x220438n, { label: 'g_tail' });
    assert.deepEqual(inTail.navigated, [], 'zerofill tail must not navigate to /code');
    assert.equal(inTail.goToStringCalls.length, 0, 'zerofill tail must not call goToStringAddress');
    assert.ok(sheetsOpened.length > sheetsBefore, 'zerofill tail must open xrefs fallback sheet');

    // 3. Explicit zerofill-tail region passed in also routes to xrefs fallback.
    const sheetsBeforeExplicit = sheetsOpened.length;
    const inTailExplicit = makeMock();
    await openDataOrXrefTarget(inTailExplicit.app, inTailExplicit.router, 0x220438n, { region: segWithTail, label: 'g_tail' });
    assert.deepEqual(inTailExplicit.navigated, []);
    assert.equal(inTailExplicit.goToStringCalls.length, 0);
    assert.ok(sheetsOpened.length > sheetsBeforeExplicit, 'explicit zerofill-tail region must open xrefs fallback sheet');

    // 4. Explicit unmapped region (.shstrtab) must NOT navigate.
    const sheetsBeforeUnmapped = sheetsOpened.length;
    const unmappedExplicit = makeMock();
    await openDataOrXrefTarget(unmappedExplicit.app, unmappedExplicit.router, 0x1n, { region: SHSTRTAB, label: '.rodata' });
    assert.deepEqual(unmappedExplicit.navigated, []);
    assert.equal(unmappedExplicit.goToStringCalls.length, 0);
    assert.ok(sheetsOpened.length > sheetsBeforeUnmapped, 'explicit unmapped region must open xrefs fallback sheet');
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test('REG-UI-UNMAPPED-STRINGS (A->B-1): App.goToAddress does not navigate into unmapped vmAddr=0 sections', async () => {
  const { App } = await import('../js/app.js');
  const textReg = { id: '.text', name: '.text', vmAddr: 0x401000n, size: 0x200n, exec: true, read: true, write: false, zerofill: false };
  const commentReg = { id: '.comment', name: '.comment', vmAddr: 0n, size: 0x100n, exec: false, read: false, write: false, zerofill: false, mapped: false };
  const regions = [commentReg, textReg];

  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const mkNode = (tag = 'div') => {
    const classes = new Set();
    const n = {
      tagName: String(tag).toUpperCase(),
      className: '',
      id: '',
      textContent: '',
      hidden: false,
      style: {},
      dataset: {},
      children: [],
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        toggle: (c, f) => { if (f === false) classes.delete(c); else classes.add(c); },
        contains: (c) => classes.has(c),
      },
      setAttribute: () => {},
      getAttribute: () => null,
      removeAttribute: () => {},
      append: (...ns) => { n.children.push(...ns); },
      appendChild: (c) => { n.children.push(c); return c; },
      replaceChildren: (...ns) => { n.children = [...ns]; },
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      focus: () => {},
      remove: () => {},
    };
    return n;
  };
  const overlays = mkNode('div');
  overlays.id = 'overlays';
  const toastEl = mkNode('div');
  toastEl.id = 'toast';
  globalThis.document = {
    body: mkNode('body'),
    activeElement: null,
    createElement: (tag) => mkNode(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: (id) => (id === 'overlays' ? overlays : id === 'toast' ? toastEl : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.requestAnimationFrame = () => 0;

  try {
    const app = Object.create(App.prototype);
    let selectedRegion = textReg;
    const jumped = [];
    app.store = {
      get: (k) => (k === 'currentRegion' ? selectedRegion : k === 'regions' ? regions : k === 'fileInfo' ? { name: 'prog.elf', size: 0x3000 } : null),
    };
    app.selectRegion = (r) => { selectedRegion = r; };
    app.viewer = { goToAddress: (a) => { jumped.push({ region: selectedRegion.id, addr: a }); return true; } };
    app.navigation = { visit: () => {} };
    app.navigationEntry = (a) => ({ addr: a });

    // Jumping to 0x10n (inside unmapped .comment at vmAddr 0) must return false and NOT switch to .comment.
    assert.equal(app.goToAddress(0x10n, { history: false }), false);
    assert.equal(selectedRegion.id, '.text');
    assert.deepEqual(jumped, []);

    // Jumping to a mapped file-backed address in .text still succeeds.
    assert.equal(app.goToAddress(0x401020n, { history: false }), true);
    assert.deepEqual(jumped, [{ region: '.text', addr: 0x401020n }]);
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
  }
});


test('REG-ELF-PROGRAM-STRINGS: platform WASM scans program data and keeps ELF metadata browsable', async t => {
  const { readFileSync } = await import('node:fs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { App } = await import('../js/app.js');
  const bytes = new Uint8Array(readFileSync(new URL('./fixtures/cxx-dwarf-holdout/holdout.stripped.elf', import.meta.url)));
  const client = await workerClient(new URL('../js/platform/worker.js?elf-program-strings', import.meta.url));
  t.after(() => client.close());
  const desc = await client.request({ t: 'open', file: {
    size: bytes.length,
    read: async (off, len) => bytes.subarray(Number(off), Number(off) + len),
  } });
  const regions = desc.slices[0].regions;
  const app = makeApp(regions);
  const targets = App.prototype._stringTargets.call(app);
  // REG-INDEX-DATA: both producers must read the mapped writable section.
  // This fixture's .data has no strings, so every hit still belongs to .rodata.
  assert.deepEqual(targets.map(r => r.section), ['.rodata', '.data']);
  const expectedIds = targets.map(r => r.id);
  const requested = [];
  app.backend.strings = params => {
    requested.push(params.regionId);
    return client.request({ t: 'strings', ...params, autoWasm: true });
  };
  const result = await createProductSurfaceQueries(app).strings(SNAPSHOT, {}, { offset: 0, limit: 100 });
  assert.equal(result.completeness, 'complete');
  assert.deepEqual(requested, expectedIds);
  assert.ok(result.value.some(r => r.text === '5Thing' && r.addr === 0x200228n));
  assert.ok(result.value.every(r => r.region.section === '.rodata'));
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  installSharedAppArtifacts(app);
  requested.length = 0;
  const automatic = await app.ensureStrings({ autoWasm: true });
  assert.deepEqual(requested, expectedIds);
  assert.deepEqual(automatic.map(r => r.text), result.value.map(r => r.text));
  for (const name of ['.shstrtab', '.strtab', '.comment', '.symtab']) {
    const region = regions.find(r => r.section === name);
    assert.ok(region?.size > 0n, name + ' still available for manual inspection');
    assert.equal(region.cstrings, false);
    const only = makeApp([region]);
    only.store.get = key => key === 'regions' ? [region] : key === 'currentRegion' ? region : null;
    assert.deepEqual(App.prototype._stringTargets.call(only), []);
  }
});

test('REG-ELF-PROGRAM-STRINGS: metadata hidden by type or mapping stays excluded inside a segment', async () => {
  const { regionsForImage } = await import('../js/platform/describe.js');
  const { scanStrings } = await import('../js/binary/strings.js');
  const { scanSourceStrings } = await import('../js/bytesource/strings.js');
  const { App } = await import('../js/app.js');
  const bytes = new Uint8Array(96);
  const sections = [];
  function section(name, type, flags, text, source = 'section-header') {
    const offset = sections.length * 16;
    bytes.set(new TextEncoder().encode(text + '\0'), offset);
    sections.push({ name, type, flags, source, size: 16n, fileSize: 16n, fileOffset: BigInt(offset),
      perms: { read: !!(flags & 2n) }, address: BigInt(offset) });
  }
  section('.rodata', 1, 2n, '.text'); // real program string at VA zero, not a section name
  section('.dynstr', 3, 2n, 'import_name');
  section('.strings', 3, 2n, 'renamed_table');
  section('.const', 1, 0n, 'not_allocated');
  section('.rodata.bad', 1, 2n, 'bad_mapping', 'unmapped-section');
  section('.custom', 1, 0x32n, 'custom_data'); // SHF_ALLOC | SHF_MERGE | SHF_STRINGS
  const image = { format: 'elf', bytes, sections, offsetToAddress: off => off,
    segments: [{ fileOffset: 0n, fileSize: BigInt(bytes.length), address: 0n }] };
  const app = makeApp(regionsForImage(image));
  const targets = App.prototype._stringTargets.call(app);
  assert.deepEqual(targets.map(r => r.section), ['.rodata', '.custom']);
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const scanned = [];
  app.backend.strings = async ({ regionId }) => {
    scanned.push(regionId);
    return { complete: true, scannedBytes: 16, results: [] };
  };
  await new InvestigationService(app).collectStrings();
  assert.deepEqual(scanned, targets.map(r => r.id));
  for (const rows of [scanStrings(image, { utf16: false }), (await scanSourceStrings(image, bytes, { utf16: false })).results]) {
    // Explicit whole-file scans still expose file metadata for manual inspection.
    assert.deepEqual(rows.map(r => r.text), ['.text', 'import_name', 'renamed_table', 'not_allocated', 'bad_mapping', 'custom_data']);
    assert.equal(rows[0].address, 0n);
  }
});

test('REG-ELF-LOAD-STRINGS: sectionless WASM and supplemental scans exclude only loader ranges', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
  const bytes = makeSectionlessElf64Fixture();
  const view = new DataView(bytes.buffer);
  const enc = new TextEncoder();
  const interp = enc.encode('/lib64/ld-linux-x86-64.so.2\0');
  view.setUint32(64 + 4, 4, true); // R-only PT_LOAD holding both metadata and payload
  view.setUint16(56, 3, true);
  const ph = 64 + 2 * 56;
  view.setUint32(ph, 3, true); // PT_INTERP
  view.setBigUint64(ph + 8, 0x100n, true);
  view.setBigUint64(ph + 16, 0x400100n, true);
  view.setBigUint64(ph + 32, BigInt(interp.length), true);
  view.setBigUint64(ph + 40, BigInt(interp.length), true);
  bytes.set(interp, 0x100);
  const names = '\0puts\0libc.so.6\0__libc_start_main\0PAYLOAD-GAP\0GLIBC_2.34\0';
  const dynstr = enc.encode(names);
  bytes.set(dynstr, 0x300);
  view.setBigUint64(0x228, BigInt(dynstr.length), true);
  // Move DT_SYMTAB to make room for a second import and give its version
  // a real VERNEED reference. Nothing refers to the intervening payload.
  view.setBigUint64(0x238, 0x400430n, true);
  bytes.copyWithin(0x448, 0x358, 0x370);
  view.setUint32(0x460, names.indexOf('__libc_start_main'), true);
  bytes[0x464] = 0x12;
  view.setUint32(0x384, 3, true); // DT_HASH nchain
  view.setUint32(0x390, 2, true);
  view.setBigUint64(64 + 56 + 32, 0xd0n, true);
  view.setBigUint64(64 + 56 + 40, 0xd0n, true);
  view.setBigUint64(0x290, 0x6ffffff0n, true); // DT_VERSYM
  view.setBigUint64(0x298, 0x400400n, true);
  view.setUint16(0x404, 2, true);
  view.setBigUint64(0x2a0, 0x6ffffffen, true); // DT_VERNEED
  view.setBigUint64(0x2a8, 0x4003c0n, true);
  view.setBigUint64(0x2b0, 0x6fffffffn, true); // DT_VERNEEDNUM
  view.setBigUint64(0x2b8, 1n, true);
  view.setUint16(0x3c0, 1, true);
  view.setUint16(0x3c2, 1, true);
  view.setUint32(0x3c4, names.indexOf('libc.so.6'), true);
  view.setUint32(0x3c8, 16, true);
  view.setUint16(0x3d6, 2, true);
  view.setUint32(0x3d8, names.indexOf('GLIBC_2.34'), true);
  bytes.set(enc.encode('before\0'), 0x2f9);
  bytes.set(enc.encode('libc.so.6\0'), 0x300 + dynstr.length); // same text in genuine payload
  const original = bytes.slice();
  const client = await workerClient(new URL('../js/platform/worker.js?elf-load-strings', import.meta.url));
  t.after(() => client.close());
  const open = () => client.request({ t: 'open', file: { size: bytes.length,
    read: async (off, len) => bytes.subarray(Number(off), Number(off) + len) } });
  const desc = await open();
  const regions = desc.slices[0].regions;
  assert.equal(regions.length, 1, 'the PT_LOAD remains contiguous for navigation');
  const app = makeApp(regions);
  app.backend.strings = params => client.request({ t: 'strings', ...params, autoWasm: true });
  const rows = await new InvestigationService(app).collectStrings();
  const literalVA = 0x400300n + BigInt(dynstr.length);
  assert.equal(rows.complete, true);
  assert.deepEqual(rows.filter(r => /ld-linux|libc|GLIBC|puts|before|PAYLOAD-GAP/.test(r.text)).map(r => [r.text, r.addr]),
    [['before', 0x4002f9n], ['PAYLOAD-GAP', 0x400300n + BigInt(names.indexOf('PAYLOAD-GAP'))], ['libc.so.6', literalVA]]);
  const supplement = await searchInvestigationStrings({
    rows: [], regions, checkCurrent() {}, goal: { id: 'custom', text: 'libc', expects: {}, strong: [/libc/i], weak: [] },
    read: async (addr, len) => {
      const fileOffset = addr - 0x400000n;
      return { fileOffset, bytes: bytes.subarray(Number(fileOffset), Number(fileOffset) + len) };
    },
  });
  assert.deepEqual(supplement.map(r => r.addr), [literalVA]);
  assert.deepEqual(bytes, original);
  const raw = await app.backend.strings({ regionId: desc.raw.id, utf16: false });
  assert.ok(raw.results.some(r => r.text === '__libc_start_main'));
  assert.ok(raw.results.some(r => r.text === '/lib64/ld-linux-x86-64.so.2'));

  // Invalid extents have no authority to hide the remainder of the segment.
  view.setBigUint64(0x228, 0xffffffffffffffffn, true);
  view.setBigUint64(ph + 32, 0xffffffffffffffffn, true);
  const malformed = await open();
  const result = await app.backend.strings({ regionId: malformed.slices[0].regions[0].id, utf16: false });
  assert.ok(result.results.some(r => r.text === 'before'));
  assert.ok(result.results.some(r => r.addr === literalVA && r.text === 'libc.so.6'));
});

test('REG-ELF-LOAD-STRINGS: in-file overclaims cannot mask literals after loader terminators', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const bytes = makeSectionlessElf64Fixture();
  const view = new DataView(bytes.buffer);
  const enc = new TextEncoder();
  view.setUint32(64 + 4, 4, true); // one readable PT_LOAD
  view.setUint16(56, 3, true);
  const ph = 64 + 2 * 56;
  view.setUint32(ph, 3, true);
  view.setBigUint64(ph + 8, 0x100n, true);
  view.setBigUint64(ph + 16, 0x400100n, true);
  view.setBigUint64(ph + 40, 11n, true);
  bytes.set(enc.encode('/lib/ld.so\0PAYLOAD-LITERAL\0'), 0x100);
  bytes.set(enc.encode('AFTER-DYNAMIC\0'), 0x2a0); // immediately after DT_NULL
  bytes.set(enc.encode('AFTER-DYNSTR\0'), 0x310);
  const client = await workerClient(new URL('../js/platform/worker.js?elf-loader-bounds', import.meta.url));
  t.after(() => client.close());
  async function scan() {
    const desc = await client.request({ t: 'open', file: { size: bytes.length,
      read: async (off, len) => bytes.subarray(Number(off), Number(off) + len) } });
    const result = await client.request({ t: 'strings', regionId: desc.slices[0].regions[0].id,
      autoWasm: true, utf16: false });
    assert.equal(result.complete, true);
    return result.results.filter(r => /ld\.so|PAYLOAD|AFTER-/.test(r.text)).map(r => [r.text, r.addr]);
  }
  const literals = [['PAYLOAD-LITERAL', 0x40010bn], ['AFTER-DYNAMIC', 0x4002a0n], ['AFTER-DYNSTR', 0x400310n]];
  view.setBigUint64(ph + 32, 11n, true);
  assert.deepEqual(await scan(), literals, 'valid loader metadata');
  view.setBigUint64(ph + 32, 27n, true);
  assert.deepEqual(await scan(), literals, 'PT_INTERP stops at the first NUL');
  view.setBigUint64(ph + 32, 10n, true);
  assert.deepEqual(await scan(), [['/lib/ld.so', 0x400100n], ...literals], 'no NUL within PT_INTERP');
  view.setBigUint64(ph + 32, 11n, true);
  view.setBigUint64(64 + 56 + 32, 0xb0n, true);
  assert.deepEqual(await scan(), literals, 'PT_DYNAMIC stops at the first DT_NULL entry');
  view.setBigUint64(0x228, 0x1dn, true);
  assert.deepEqual(await scan(), literals, 'DT_STRSZ ends at a payload NUL before the next loader structure');
  view.setBigUint64(0x228, 0x16n, true);
  assert.deepEqual(await scan(), literals, 'DT_STRSZ ends inside a literal');
  // Both boundary bytes are NUL. An independent loader table still
  // contradicts this extent, even with only a one-byte overlap.
  view.setBigUint64(0x228, 0x41n, true);
  assert.deepEqual(await scan(), literals, 'DT_STRSZ crosses into DT_SYMTAB');
  view.setBigUint64(0x228, 0x31n, true);
  view.setBigUint64(0x258, 0x400330n, true);
  assert.deepEqual(await scan(), literals, 'DT_STRSZ crosses into DT_HASH');
  view.setBigUint64(0x258, 0x400380n, true);
  view.setBigUint64(0x218, 0x40029fn, true);
  view.setBigUint64(0x228, 0x10n, true);
  assert.deepEqual(await scan(), literals, 'DT_STRTAB begins inside DT_NULL');

  // Also reject a string table that starts inside an earlier table.
  for (const [end, name] of [[0x370, 'DT_SYMTAB'], [0x394, 'DT_HASH'], [0x3b8, 'DT_RELA']]) {
    const payload = enc.encode('AFTER-ROW\0');
    bytes.set(payload, end);
    view.setBigUint64(0x218, 0x400000n + BigInt(end - 1), true);
    view.setBigUint64(0x228, BigInt(payload.length + 1), true);
    assert.deepEqual(await scan(), [...literals, ['AFTER-ROW', 0x400000n + BigInt(end)]],
      'DT_STRTAB begins inside ' + name);
    bytes.fill(0, end, end + payload.length);
  }
  bytes.set(enc.encode('\0AFTER-ADJACENT\0'), 0x330);
  view.setBigUint64(0x218, 0x400330n, true);
  view.setBigUint64(0x228, 16n, true);
  assert.deepEqual(await scan(), literals, 'ending exactly at DT_SYMTAB is valid');
  bytes.fill(0, 0x330, 0x340);
  view.setBigUint64(0x218, 0x400310n, true);
  view.setBigUint64(0x228, 13n, true);
  assert.deepEqual(await scan(), literals, 'DT_STRTAB points at a literal without the initial NUL');
});

async function elfStringBackend(t) {
  const { Backend } = await import('../js/backend.js');
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const backend = new Backend();
  const prior = globalThis.self;
  t.after(() => { backend.dispose(); if (prior === undefined) delete globalThis.self; else globalThis.self = prior; });
  // Connect both shipped worker dispatchers to Backend using in-process ports.
  function connect(scope) {
    const port = { postMessage: data => scope.onmessage({ data: structuredClone(data) }) };
    scope.postMessage = data => port.onmessage?.({ data: structuredClone(data) });
    return port;
  }
  globalThis.self = {};
  backend.platformWorker = connect(globalThis.self);
  await import('../js/platform/worker.js?elf-backend-strings=' + encodeURIComponent(t.name));
  const ctx = vm.createContext({
    TextDecoder, TextEncoder, Uint8Array, Uint32Array, Int32Array, BigUint64Array, Blob,
    DataView, ArrayBuffer, console, setTimeout, clearTimeout,
    __HEX_SCAN_BRIDGE__: await import('../js/core/scan-worker-bridge.js'),
    __HEX_ENGINE_BRIDGE__: await import('../js/core/hex-engine-bridge.js'),
    importScripts(...names) {
      for (const name of names) vm.runInContext(readFileSync(new URL('../js/' + name, import.meta.url), 'utf8'), ctx, { filename: name });
    },
  });
  ctx.self = ctx;
  backend.legacyWorker = connect(ctx);
  ctx.importScripts('worker.js');
  return backend;
}

test('REG-ELF-LOAD-STRINGS: Backend.open keeps ARM64 bridge scans consistent with platform metadata', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const backend = await elfStringBackend(t);
  const bytes = makeSectionlessElf64Fixture();
  new DataView(bytes.buffer).setUint16(18, 183, true); // EM_AARCH64
  bytes.set(new TextEncoder().encode('ARM64-PAYLOAD\0'), 0x310);
  const desc = await backend.open(new Blob([bytes]));
  assert.equal(backend.arm64Bridge, true);
  const scan = region => backend.strings({ regionId: region.id, autoWasm: true, utf16: false });
  const mapped = await scan(desc.slices[0].regions[0]);
  assert.equal(mapped.complete, true);
  assert.deepEqual(mapped.results.filter(r => /puts|libc|ARM64/.test(r.text)).map(r => [r.text, r.addr]),
    [['ARM64-PAYLOAD', 0x400310n]]);
  const raw = await scan(desc.raw);
  assert.ok(raw.results.some(r => r.text === 'puts'));
  assert.ok(raw.results.some(r => r.text === 'libc.so.6'));
});

test('REG-ELF-LOAD-STRINGS: loader search paths are references, neighboring literals are not', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?elf-search-paths', import.meta.url));
  t.after(() => client.close());
  const bytes = makeSectionlessElf64Fixture();
  const view = new DataView(bytes.buffer);
  const path = '$ORIGIN/private-loader-path';
  const tail = new TextEncoder().encode(path + '\0KEEP-ME\0');
  bytes.set(tail, 0x310);
  view.setBigUint64(0x228, BigInt(16 + tail.length), true);
  view.setBigUint64(64 + 56 + 32, 0xb0n, true);
  view.setBigUint64(64 + 56 + 40, 0xb0n, true);
  view.setBigUint64(0x298, 16n, true);
  // RUNPATH, RPATH, CONFIG, DEPAUDIT, AUDIT, AUXILIARY, FILTER and an unrelated value.
  for (const tag of [29n, 15n, 0x6ffffefan, 0x6ffffefbn, 0x6ffffefcn, 0x7ffffffdn, 0x7fffffffn, 0x60000123n]) {
    view.setBigUint64(0x290, tag, true);
    const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
    const scan = await client.request({ t: 'strings', regionId: desc.slices[0].regions[0].id, autoWasm: true, utf16: false });
    assert.equal(scan.complete, true);
    assert.equal(scan.results.some(r => r.text === path), tag === 0x60000123n, 'tag ' + tag);
    assert.ok(scan.results.some(r => r.text === 'KEEP-ME'));
  }
});

test('REG-ELF-PROGRAM-STRINGS: renaming .rodata to .interp cannot hide a mapped payload', async t => {
  const { readFileSync } = await import('node:fs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const bytes = readFileSync(new URL('./fixtures/cxx-dwarf-holdout/holdout.stripped.elf', import.meta.url));
  const name = bytes.indexOf('.rodata\0');
  assert.ok(name > 0);
  bytes.write('.interp\0', name);
  const client = await workerClient(new URL('../js/platform/worker.js?elf-section-name', import.meta.url));
  t.after(() => client.close());
  const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
  const regions = desc.slices[0].regions;
  assert.ok(regions.some(r => r.section === '.interp' && r.vmAddr === 0x200228n));
  const app = makeApp(regions);
  app.backend.strings = params => client.request({ t: 'strings', ...params, autoWasm: true });
  const rows = await new InvestigationService(app).collectStrings();
  assert.equal(rows.complete, true);
  assert.ok(rows.some(r => r.text === '5Thing' && r.addr === 0x200228n));
});

test('REG-ELF-PROGRAM-STRINGS: a verified PT_INTERP is metadata even when named .rodata', async t => {
  const { readFileSync } = await import('node:fs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const bytes = readFileSync(new URL('./fixtures/cxx-dwarf-holdout/holdout.stripped.elf', import.meta.url));
  const ph = 64 + 7 * 56; // reuse the PT_NOTE header
  assert.equal(bytes.readUInt32LE(ph), 4);
  bytes.writeUInt32LE(3, ph);
  bytes.writeBigUInt64LE(0x228n, ph + 8);
  bytes.writeBigUInt64LE(0x200228n, ph + 16);
  bytes.writeBigUInt64LE(64n, ph + 32);
  bytes.writeBigUInt64LE(64n, ph + 40);
  bytes.write('/lib/' + 'a'.repeat(58) + '\0', 0x228);
  const client = await workerClient(new URL('../js/platform/worker.js?elf-true-interp', import.meta.url));
  t.after(() => client.close());
  const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
  const region = desc.slices[0].regions.find(r => r.section === '.rodata');
  assert.equal(region.stringMetadata, true);
  const raw = await client.request({ t: 'strings', regionId: desc.raw.id, autoWasm: true, utf16: false });
  assert.ok(raw.results.some(r => r.text.startsWith('/lib/')));
});

test('REG-ELF-LOAD-STRINGS: suffix references must not truncate a longer program literal', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?elf-suffix-references', import.meta.url));
  t.after(() => client.close());
  const bytes = makeSectionlessElf64Fixture();
  const view = new DataView(bytes.buffer);
  const literal = 'PROGRAM-LITERAL:/opt/loader';
  bytes.set(new TextEncoder().encode(literal + '\0'), 0x310);
  const size = 16 + literal.length + 1;
  view.setBigUint64(0x228, BigInt(size), true);
  view.setBigUint64(64 + 56 + 32, 0xe0n, true);
  view.setBigUint64(64 + 56 + 40, 0xe0n, true);
  const tag = (slot, key, value) => {
    view.setBigUint64(0x200 + slot * 16, key, true);
    view.setBigUint64(0x208 + slot * 16, value, true);
  };
  const scan = async (raw = false) => {
    const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
    const region = raw ? desc.raw : desc.slices[0].regions[0];
    const result = await client.request({ t: 'strings', regionId: region.id, autoWasm: true, utf16: false });
    assert.equal(result.complete, true);
    return result.results.find(r => r.offset === 0x310)?.text;
  };
  tag(9, 29n, 0x20n);
  assert.equal(await scan(true), literal);
  // The loader may use any suffix of a string. Its reference alone does
  // not prove ownership of the whole run, or justify cutting off the tail.
  for (const key of [29n, 15n, 1n, 14n, 0x6ffffefan, 0x6ffffefbn, 0x6ffffefcn, 0x7ffffffdn, 0x7fffffffn]) {
    tag(9, key, 0x20n);
    assert.equal(await scan(), literal, 'suffix in tag ' + key);
  }
  tag(9, 29n, BigInt(size - 1)); // empty name at terminator
  assert.equal(await scan(), literal);
  tag(9, 29n, BigInt(size)); // first byte outside the table
  assert.equal(await scan(), literal);
  tag(9, 29n, 0x10n);
  view.setBigUint64(0x228, BigInt(size - 1), true);
  assert.equal(await scan(), literal, 'terminator outside DT_STRSZ');
  view.setBigUint64(0x228, BigInt(size), true);
  tag(9, 0n, 0n);
  view.setUint32(0x358, 0x20, true); // st_name
  assert.equal(await scan(), literal, 'symbol suffix');
  tag(9, 29n, 0x21n);
  tag(10, 14n, 0x22n);
  assert.equal(await scan(), literal, 'several overlapping suffixes');
  tag(11, 1n, 0x10n);
  assert.equal(await scan(), undefined, 'full name and its aliases are loader-owned');
  view.setUint32(0x358, 1, true);
  tag(9, 0x6ffffff0n, 0x400400n); // DT_VERSYM
  tag(10, 0x6ffffffen, 0x4003c0n); // DT_VERNEED
  tag(11, 0x6fffffffn, 1n);
  view.setUint16(0x402, 2, true);
  view.setUint16(0x3c0, 1, true);
  view.setUint16(0x3c2, 1, true);
  view.setUint32(0x3c4, 6, true);
  view.setUint32(0x3c8, 16, true);
  view.setUint16(0x3d6, 2, true);
  view.setUint32(0x3d8, 0x20, true);
  assert.equal(await scan(), literal, 'version suffix');
  view.setUint32(0x3d8, 0x10, true);
  assert.equal(await scan(), undefined, 'full version name');
  view.setUint32(0x3d8, 1, true);
  view.setUint32(0x3c4, 0x20, true);
  assert.equal(await scan(), literal, 'version library suffix');
  tag(10, 0x6ffffffcn, 0x4003c0n); // DT_VERDEF
  tag(11, 0x6ffffffdn, 1n);
  view.setUint16(0x3c4, 2, true);
  view.setUint16(0x3c6, 1, true);
  view.setUint32(0x3cc, 20, true);
  view.setUint32(0x3d0, 0, true);
  view.setUint32(0x3d4, 0x20, true);
  assert.equal(await scan(), literal, 'version definition suffix');
  view.setUint32(0x3d4, 0x10, true);
  assert.equal(await scan(), undefined, 'full version definition');
});

test('REG-ELF-LOAD-STRINGS: PT_INTERP requires a valid length and a final NUL', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?elf-interp-length', import.meta.url));
  t.after(() => client.close());
  const bytes = new Uint8Array(0x1200);
  bytes.set(makeSectionlessElf64Fixture());
  const view = new DataView(bytes.buffer);
  const ph = 64 + 2 * 56;
  view.setUint16(56, 3, true);
  view.setUint32(ph, 3, true);
  bytes.set(new TextEncoder().encode('KEEP-PAYLOAD\0XX!'), 0x100);
  const scan = async (size, start = 0x100, raw = false) => {
    view.setBigUint64(ph + 8, BigInt(start), true);
    view.setBigUint64(ph + 16, 0x400000n + BigInt(start), true);
    view.setBigUint64(ph + 32, BigInt(size), true);
    view.setBigUint64(ph + 40, BigInt(size), true);
    const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
    const region = raw ? desc.raw : desc.slices[0].regions[0];
    const result = await client.request({ t: 'strings', regionId: region.id, autoWasm: true, utf16: false });
    assert.equal(result.complete, true);
    return result.results.find(r => r.offset === 0x100)?.text;
  };
  assert.equal(await scan(16, 0x100, true), 'KEEP-PAYLOAD');
  assert.equal(await scan(16), 'KEEP-PAYLOAD', 'embedded NUL with non-NUL final byte');
  assert.equal(await scan(12), 'KEEP-PAYLOAD', 'missing terminator');
  assert.equal(await scan(4097), 'KEEP-PAYLOAD', 'in-file but too long');
  assert.equal(await scan(8, 0x105), 'KEEP-PAYLOAD', 'interpreter aliases a suffix');
  assert.equal(await scan(1), 'KEEP-PAYLOAD', 'too short');
  assert.equal(await scan(13), undefined, 'exactly terminated path');
  assert.equal(await scan(4096), undefined, 'maximum accepted span with final NUL');
});

test('REG-ELF-LOAD-STRINGS: PT_INTERP after binary noise or a real string prefix', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?elf-interp-prefix', import.meta.url));
  t.after(() => client.close());
  const bytes = makeSectionlessElf64Fixture();
  const view = new DataView(bytes.buffer);
  const ph = 64 + 2 * 56;
  const path = '/lib64/ld-linux-x86-64.so.2';
  const enc = new TextEncoder();
  view.setUint16(56, 3, true);
  view.setUint32(ph, 3, true);
  view.setBigUint64(ph + 8, 0x100n, true);
  view.setBigUint64(ph + 16, 0x400100n, true);
  view.setBigUint64(ph + 32, BigInt(path.length + 1), true);
  view.setBigUint64(ph + 40, BigInt(path.length + 1), true);
  bytes.set(enc.encode(path + '\0KEEP-PAYLOAD\0'), 0x100);
  const observed = [];
  for (const [prefix, text] of [
    [[1], ''], [[0x3a, 0xbb, 0x0f, 0x5a], 'Z'], // tail of /bin/ctr's build ID
    [[0xff], ''], [enc.encode('abc'), 'abc'], [enc.encode('KEEP'), 'KEEP'],
    [enc.encode('PROGRAM-LITERAL:'), 'PROGRAM-LITERAL:'], [enc.encode('文字列名'), '文字列名'],
  ]) {
    bytes.fill(0, 0xf0, 0x100);
    bytes.set(prefix, 0x100 - prefix.length);
    const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
    const scan = async region => {
      const result = await client.request({ t: 'strings', regionId: region.id, autoWasm: true, utf16: false });
      assert.equal(result.complete, true);
      return result.results.filter(r => r.offset >= 0xf0 && r.offset < 0x140).map(r => r.text);
    };
    assert.deepEqual(await scan(desc.raw), [text + path, 'KEEP-PAYLOAD']);
    observed.push(await scan(desc.slices[0].regions[0]));
  }
  assert.deepEqual(observed, [
    ['KEEP-PAYLOAD'], ['KEEP-PAYLOAD'], ['KEEP-PAYLOAD'], ['KEEP-PAYLOAD'],
    ['KEEP' + path, 'KEEP-PAYLOAD'], ['PROGRAM-LITERAL:' + path, 'KEEP-PAYLOAD'],
    ['文字列名' + path, 'KEEP-PAYLOAD'],
  ]);

  // The same preceding characters outside this PT_LOAD do not belong to
  // a mapped string. The interpreter now begins at the first mapped byte.
  view.setBigUint64(64 + 8, 0x100n, true);
  view.setBigUint64(64 + 16, 0x400100n, true);
  view.setBigUint64(64 + 32, 0x400n, true);
  view.setBigUint64(64 + 40, 0x400n, true);
  const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
  const region = desc.slices[0].regions[0];
  assert.equal(region.fileOffset, 0x100n);
  const result = await client.request({ t: 'strings', regionId: region.id, autoWasm: true, utf16: false });
  assert.deepEqual(result.results.filter(r => r.offset < 0x40).map(r => r.text), ['KEEP-PAYLOAD']);
});

test('REG-ELF-LOAD-STRINGS: interpreter prefixes follow the requested worker minimum and UTF-8 policy', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const client = await workerClient(new URL('../js/platform/worker.js?elf-interp-min', import.meta.url));
  t.after(() => client.close());
  const bytes = makeSectionlessElf64Fixture();
  const view = new DataView(bytes.buffer);
  const ph = 64 + 2 * 56;
  const path = '/lib64/ld-linux-x86-64.so.2';
  const enc = new TextEncoder();
  view.setUint16(56, 3, true);
  view.setUint32(ph, 3, true);
  view.setBigUint64(ph + 8, 0x100n, true);
  view.setBigUint64(ph + 16, 0x400100n, true);
  view.setBigUint64(ph + 32, BigInt(path.length + 1), true);
  view.setBigUint64(ph + 40, BigInt(path.length + 1), true);
  bytes.set(enc.encode(path + '\0KEEP-PAYLOAD\0'), 0x100);
  const observed = [];
  for (const [prefix, min] of [['abc\t', 4], ['abc\uFFFD', 4], ['abc', 3], ['語文', 2], ['abc\n', 4], ['Z', 2]]) {
    bytes.fill(0, 0xf0, 0x100);
    const run = enc.encode(prefix);
    bytes.set(run, 0x100 - run.length);
    const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
    const scan = async region => {
      const result = await client.request({ t: 'strings', regionId: region.id, min, autoWasm: true, utf16: false });
      assert.equal(result.complete, true);
      return result.results.filter(r => r.offset >= 0xf0 && r.offset < 0x140).map(r => r.text);
    };
    const raw = await scan(desc.raw);
    assert.equal(raw[0], prefix.replace('\t', '\\t').replace('\n', '\\n') + path);
    observed.push(await scan(desc.slices[0].regions[0]));
  }
  assert.deepEqual(observed, [
    ['abc\\t' + path, 'KEEP-PAYLOAD'], ['abc\uFFFD' + path, 'KEEP-PAYLOAD'],
    ['abc' + path, 'KEEP-PAYLOAD'], ['語文' + path, 'KEEP-PAYLOAD'],
    ['abc\\n' + path, 'KEEP-PAYLOAD'], ['KEEP-PAYLOAD'],
  ]);
});

test('REG-ELF-PROGRAM-STRINGS: partial PT_INTERP in a mapped section keeps adjacent payload', async t => {
  const { readFileSync } = await import('node:fs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
  const bytes = readFileSync(new URL('./fixtures/cxx-dwarf-holdout/holdout.stripped.elf', import.meta.url));
  const ph = 64 + 7 * 56;
  const path = '/lib64/ld-linux-x86-64.so.2';
  bytes.writeUInt32LE(3, ph);
  bytes.writeBigUInt64LE(0x228n, ph + 8);
  bytes.writeBigUInt64LE(0x200228n, ph + 16);
  bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 32);
  bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 40);
  bytes.fill(0, 0x228, 0x268);
  bytes.write(path + '\0KEEP-PAYLOAD\0', 0x228);
  const client = await workerClient(new URL('../js/platform/worker.js?elf-interp-section', import.meta.url));
  t.after(() => client.close());
  const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
  const region = desc.slices[0].regions.find(r => r.section === '.rodata');
  const app = makeApp([region]);
  app.backend.strings = params => client.request({ t: 'strings', ...params, autoWasm: true, utf16: false });
  const raw = await app.backend.strings({ regionId: desc.raw.id });
  assert.ok(raw.results.some(r => r.text === path));
  const mapped = await app.backend.strings({ regionId: region.id });
  assert.equal(mapped.complete, true);
  assert.deepEqual(mapped.results.map(r => [r.text, r.addr]), [['KEEP-PAYLOAD', 0x200244n]]);
  assert.deepEqual((await new InvestigationService(app).collectStrings()).map(r => r.text), ['KEEP-PAYLOAD']);
  const rows = await searchInvestigationStrings({
    rows: [], regions: [region], checkCurrent() {},
    goal: { id: 'custom', text: 'linux', expects: {}, strong: [/linux|KEEP-PAYLOAD/i], weak: [] },
    read: async (addr, length) => {
      const fileOffset = addr - 0x200000n;
      return { fileOffset, bytes: bytes.subarray(Number(fileOffset), Number(fileOffset) + length) };
    },
  });
  assert.deepEqual(rows.map(r => r.text), ['KEEP-PAYLOAD']);
});

test('REG-ELF-LOAD-STRINGS: manual and WASM workers retain newline aliases, supplemental search never returns the path alone', async t => {
  const { readFileSync } = await import('node:fs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
  const bytes = readFileSync(new URL('./fixtures/cxx-dwarf-holdout/holdout.stripped.elf', import.meta.url));
  const path = '/lib64/ld-linux-x86-64.so.2';
  const ph = 64 + 7 * 56;
  bytes.writeUInt32LE(3, ph);
  bytes.writeBigUInt64LE(0x230n, ph + 8);
  bytes.writeBigUInt64LE(0x200230n, ph + 16);
  bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 32);
  bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 40);
  bytes.fill(0, 0x228, 0x268);
  bytes.write(path + '\0KEEP-PAYLOAD\0', 0x230);
  const client = await workerClient(new URL('../js/platform/worker.js?elf-alias-policy', import.meta.url));
  const prior = globalThis.HEX_ENGINE;
  t.after(() => {
    if (prior === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prior;
    client.close();
  });
  for (const prefix of ['abc\n', 'abc\t', 'abc\r', 'abc\u0085', 'abc\uFFFD']) {
    bytes.fill(0, 0x228, 0x230);
    const start = 0x230 - Buffer.byteLength(prefix);
    bytes.write(prefix, start);
    globalThis.HEX_ENGINE = 'auto';
    const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
    const region = desc.slices[0].regions.find(r => r.section === '.rodata');
    const worker = async autoWasm => {
      globalThis.HEX_ENGINE = autoWasm ? 'auto' : 'js';
      const result = await client.request({ t: 'strings', regionId: region.id, autoWasm, utf16: false });
      assert.equal(result.complete, true);
      return result.results.map(r => r.text);
    };
    const supplement = async () => {
      const rows = await searchInvestigationStrings({
        rows: [], regions: [region], checkCurrent() {},
        goal: { id: 'custom', text: 'linux', expects: {}, strong: [/linux/i], weak: [] },
        read: async (addr, length) => {
          const fileOffset = addr - 0x200000n;
          return { fileOffset, bytes: bytes.subarray(Number(fileOffset), Number(fileOffset) + length) };
        },
      });
      return rows.map(r => [r.addr, r.text]);
    };
    const alias = prefix.replace('\n', '\\n').replace('\t', '\\t') + path;
    const expected = prefix.endsWith('\r') ? ['KEEP-PAYLOAD'] : [alias, 'KEEP-PAYLOAD'];
    // The supplemental literal scanner splits on LF and C1 controls.
    const hits = ['abc\t', 'abc\uFFFD'].includes(prefix) ? [[0x200000n + BigInt(start), prefix + path]] : [];
    assert.deepEqual({
      wasm: await worker(true), autoHits: await supplement(),
      manual: await worker(false), manualHits: await supplement(),
    }, { wasm: expected, autoHits: hits, manual: expected, manualHits: hits }, JSON.stringify(prefix));
  }
});

test('REG-ELF-LOAD-STRINGS: supplemental length splits cannot publish PT_INTERP suffixes', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
  const bytes = Buffer.alloc(0x900);
  bytes.set(makeSectionlessElf64Fixture());
  bytes.writeUInt32LE(4, 64 + 4); // Read-only PT_LOAD
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 32);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 40);
  bytes.writeUInt16LE(3, 56);
  const ph = 64 + 2 * 56;
  const path = '/lib64/ld-linux-x86-64.so.2';
  const size = BigInt(path.length + 1);
  bytes.writeUInt32LE(3, ph); // PT_INTERP
  bytes.writeBigUInt64LE(0x800n, ph + 8);
  bytes.writeBigUInt64LE(0x400800n, ph + 16);
  bytes.writeBigUInt64LE(size, ph + 32);
  bytes.writeBigUInt64LE(size, ph + 40);
  bytes.write(path + '\0' + path + '\0', 0x800); // Identical adjacent literal
  const client = await workerClient(new URL('../js/platform/worker.js?elf-interp-length-split', import.meta.url));
  t.after(() => client.close());
  const scan = async count => {
    bytes.fill(0, 0x500, 0x800);
    bytes.fill(0x41, 0x800 - count, 0x800);
    const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
    const regions = desc.slices[0].regions;
    const rows = await searchInvestigationStrings({
      rows: [], regions, checkCurrent() {},
      goal: { id: 'custom', text: 'linux', expects: {}, strong: [/linux/i], weak: [] },
      read: async (addr, length) => {
        const fileOffset = addr - 0x400000n;
        return { fileOffset, bytes: bytes.subarray(Number(fileOffset), Number(fileOffset) + length) };
      },
    });
    return rows.map(r => [r.addr, r.text]).sort(([a], [b]) => Number(a - b));
  };
  const literal = [0x400800n + size, path];
  const fitting = 512 - path.length;
  assert.deepEqual(await scan(fitting), [[0x400800n - BigInt(fitting), 'A'.repeat(fitting) + path], literal]);
  assert.deepEqual([await scan(512), await scan(513)], [[literal], [literal]]);
  // A non-NUL final byte invalidates the declaration. Both paths are now payload.
  bytes.writeBigUInt64LE(size + 1n, ph + 32);
  bytes.writeBigUInt64LE(size + 1n, ph + 40);
  assert.deepEqual(await scan(513), [[0x400800n, path], literal]);
});

test('REG-ELF-LOAD-STRINGS: UTF-16BE literal shares the PT_INTERP terminator', async t => {
  const { workerClient } = await import('./helpers/performance-worker.mjs');
  const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
  const bytes = Buffer.alloc(0x900);
  bytes.set([0x7f, 69, 76, 70, 2, 2, 1]); // Sectionless ELF64, big-endian
  bytes.writeUInt16BE(3, 16);
  bytes.writeUInt16BE(21, 18); // EM_PPC64
  bytes.writeUInt32BE(1, 20);
  bytes.writeBigUInt64BE(64n, 32);
  bytes.writeUInt16BE(64, 52);
  bytes.writeUInt16BE(56, 54);
  bytes.writeUInt16BE(2, 56);
  const path = '/lib64/ld-linux-powerpc.so.2';
  const header = (ph, type, offset, size) => {
    bytes.writeUInt32BE(type, ph);
    bytes.writeUInt32BE(4, ph + 4);
    bytes.writeBigUInt64BE(BigInt(offset), ph + 8);
    bytes.writeBigUInt64BE(0x400000n + BigInt(offset), ph + 16);
    bytes.writeBigUInt64BE(BigInt(size), ph + 32);
    bytes.writeBigUInt64BE(BigInt(size), ph + 40);
  };
  header(64, 3, 0x800, path.length + 1); // PT_INTERP
  header(120, 1, 0, bytes.length); // PT_LOAD
  bytes[0x7ff] = 1; // Nonzero binary noise, no printable prefix
  bytes.write(path, 0x800);
  bytes.set(Buffer.from('KEEP-SHARED', 'utf16le').swap16(), 0x81c);
  bytes.set(Buffer.from('KEEP-NEIGHBOR', 'utf16le').swap16(), 0x840);
  const client = await workerClient(new URL('../js/platform/worker.js?elf-interp-shared-nul', import.meta.url));
  t.after(() => client.close());
  const desc = await client.request({ t: 'open', file: new Blob([bytes]) });
  const regions = desc.slices[0].regions;
  const mapped = await client.request({ t: 'strings', regionId: regions[0].id, autoWasm: true, utf16: 'be' });
  const rows = await searchInvestigationStrings({
    rows: [], regions, endian: 'big', checkCurrent() {},
    goal: { id: 'custom', text: 'keep', expects: {}, strong: [/KEEP|linux/i], weak: [] },
    read: async (addr, length) => {
      const fileOffset = addr - 0x400000n;
      return { fileOffset, bytes: bytes.subarray(Number(fileOffset), Number(fileOffset) + length) };
    },
  });
  const expected = [[0x40081cn, 'KEEP-SHARED', 22], [0x400840n, 'KEEP-NEIGHBOR', 26]];
  const summarize = hits => hits.map(r => [r.addr, r.text, r.byteLength]);
  assert.deepEqual(summarize(mapped.results.filter(r => /KEEP|linux/i.test(r.text))), expected);
  assert.deepEqual(summarize(rows), expected);
});

test('REG-ELF-LOAD-STRINGS: ARM64 mapped and raw UTF-16LE survive 256 KiB boundaries', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const backend = await elfStringBackend(t);
  const bytes = Buffer.alloc(0x100100);
  bytes.set(makeSectionlessElf64Fixture());
  bytes.writeUInt16LE(183, 18); // EM_AARCH64
  bytes.writeUInt32LE(4, 64 + 4); // Read-only PT_LOAD
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 32);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 40);
  const offsets = [0x3fffc, 0x7fffc, 0xbfffc, 0x100020];
  for (const offset of offsets) bytes.write('KEEP', offset, 'utf16le');
  const prior = globalThis.HEX_ENGINE;
  t.after(() => { if (prior === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = prior; });
  globalThis.HEX_ENGINE = 'auto';
  const desc = await backend.open(new Blob([bytes]));
  assert.equal(backend.arm64Bridge, true);
  const scan = async region => {
    const reply = await backend.strings({ regionId: region.id, autoWasm: globalThis.HEX_ENGINE === 'auto', utf16: 'le' });
    assert.equal(reply.complete, true);
    assert.equal(reply.scannedBytes, bytes.length);
    return reply.results.filter(r => r.offset >= 0x30000).map(r => [r.offset, r.addr, r.text, r.byteLength]);
  };
  const observed = {};
  for (const engine of ['auto', 'js']) {
    globalThis.HEX_ENGINE = engine;
    observed[engine] = { mapped: await scan(desc.slices[0].regions[0]), raw: await scan(desc.raw) };
  }
  const expected = base => offsets.map(off => [off, base + BigInt(off), 'KEEP', 8]);
  const both = { mapped: expected(0x400000n), raw: expected(0n) };
  assert.deepEqual(observed, { auto: both, js: both });
});

test('REG-ELF-LOAD-STRINGS: ARM64 mapped literals retain legacy control escapes, minimums and spans', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const backend = await elfStringBackend(t);
  const bytes = Buffer.alloc(0x600);
  bytes.set(makeSectionlessElf64Fixture());
  bytes.writeUInt16LE(183, 18); // EM_AARCH64
  bytes.writeUInt32LE(4, 64 + 4);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 32);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 40);
  bytes.write('A\rB\0', 0x500);
  bytes.write('HELLO\rWORLD\0', 0x520);
  bytes.write('C\nD\0', 0x540);
  bytes.write('E\tF\0', 0x560);
  bytes.write('G😀H\0', 0x580);
  bytes.write('abc\0', 0x5a0);
  const prior = globalThis.HEX_ENGINE;
  t.after(() => { if (prior === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = prior; });
  globalThis.HEX_ENGINE = 'auto';
  const desc = await backend.open(new Blob([bytes]));
  assert.equal(backend.arm64Bridge, true);
  const observed = [];
  const expected = [];
  for (const engine of ['auto', 'js']) {
    globalThis.HEX_ENGINE = engine;
    for (const min of [4, 5]) {
      const scan = async region => {
        const reply = await backend.strings({ regionId: region.id, autoWasm: engine === 'auto', utf16: false, min });
        assert.equal(reply.complete, true);
        assert.equal(reply.scannedBytes, bytes.length);
        return reply.results.filter(r => r.offset >= 0x500).map(r => {
          assert.equal(r.addr, region.vmAddr + BigInt(r.offset));
          return [r.offset, r.text, r.byteLength];
        });
      };
      const raw = await scan(desc.raw);
      const long = [0x520, 'HELLO\\rWORLD', 11];
      assert.deepEqual(raw, min === 4 ? [
        [0x500, 'A\\rB', 3], long, [0x540, 'C\\nD', 3], [0x560, 'E\\tF', 3], [0x580, 'G😀H', 6],
      ] : [long]);
      expected.push({ engine, min, rows: raw });
      observed.push({ engine, min, rows: await scan(desc.slices[0].regions[0]) });
    }
  }
  assert.deepEqual(observed, expected);
});

test('REG-ELF-LOAD-STRINGS: ARM64 interpreter alias uses the legacy escaped minimum across a scan boundary', async t => {
  const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
  const backend = await elfStringBackend(t);
  const bytes = Buffer.alloc(0x100100);
  bytes.set(makeSectionlessElf64Fixture());
  bytes.writeUInt16LE(183, 18);
  bytes.writeUInt32LE(4, 64 + 4);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 32);
  bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 40);
  bytes.writeUInt16LE(3, 56);
  const ph = 64 + 2 * 56;
  const path = '/lib/ld-linux-aarch64.so.1';
  bytes.writeUInt32LE(3, ph);
  bytes.writeBigUInt64LE(0x100000n, ph + 8);
  bytes.writeBigUInt64LE(0x500000n, ph + 16);
  bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 32);
  bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 40);
  bytes.write('A\rB' + path + '\0AFTER\0', 0xffffd);
  const prior = globalThis.HEX_ENGINE;
  t.after(() => { if (prior === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = prior; });
  globalThis.HEX_ENGINE = 'auto';
  const desc = await backend.open(new Blob([bytes]));
  const region = desc.slices[0].regions[0];
  for (const engine of ['auto', 'js']) {
    globalThis.HEX_ENGINE = engine;
    const scan = async (regionId, min) => {
      const reply = await backend.strings({ regionId, autoWasm: engine === 'auto', utf16: false, min });
      assert.equal(reply.complete, true);
      return reply.results.filter(r => r.offset >= 0xffffd).map(r => [r.offset, r.text, r.byteLength]);
    };
    const alias = [0xffffd, 'A\\rB' + path, 3 + path.length];
    const after = [0x100000 + path.length + 1, 'AFTER', 5];
    assert.deepEqual(await scan(region.id, 4), [alias, after], engine);
    assert.deepEqual(await scan(region.id, 5), [after], engine);
    assert.deepEqual(await scan(desc.raw.id, 5), [alias, after], engine);
  }
});

for (const machine of [62, 183]) {
  for (const wide of [true, false]) {
    const issue = wide ? 'preserve UTF-16LE ending inside PT_INTERP' : 'exclude a second PT_INTERP run before paging';
    test(`REG-ELF-LOAD-STRINGS: ${issue} (machine ${machine})`, async t => {
      const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
      const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
      const backend = await elfStringBackend(t);
      const bytes = Buffer.from(makeSectionlessElf64Fixture());
      bytes.writeUInt16LE(machine, 18);
      bytes.writeUInt32LE(4, 64 + 4);
      bytes.writeUInt16LE(3, 56);
      const ph = 64 + 2 * 56;
      const offset = wide ? 0x108 : 0x100;
      const path = wide ? 'Q\0' : '/lib/ld-\x7floader.so.1\0';
      bytes.writeUInt32LE(3, ph);
      bytes.writeBigUInt64LE(BigInt(offset), ph + 8);
      bytes.writeBigUInt64LE(0x400000n + BigInt(offset), ph + 16);
      bytes.writeBigUInt64LE(BigInt(path.length), ph + 32);
      bytes.writeBigUInt64LE(BigInt(path.length), ph + 40);
      if (wide) bytes.write('KEEPQ\0', 0x100, 'utf16le');
      else bytes.write('KEEP', 0xfc);
      bytes.write(path, offset);
      bytes.write('AFTER\0', 0x120);
      const prior = globalThis.HEX_ENGINE;
      t.after(() => { if (prior === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = prior; });
      globalThis.HEX_ENGINE = 'auto';
      const desc = await backend.open(new Blob([bytes]));
      assert.equal(backend.arm64Bridge, machine === 183);
      const region = desc.slices[0].regions[0];
      const first = wide ? [0x100, 'KEEPQ', 10] : [0xfc, 'KEEP/lib/ld-', 12];
      const after = [0x120, 'AFTER', 5];
      const expected = [first, after];
      const summarize = rows => rows.filter(r => r.offset >= 0xfc && r.offset <= 0x120)
        .map(r => [r.offset, r.text, r.byteLength]);
      const observed = {};
      const wanted = {};
      for (const mode of ['auto', 'js']) {
        globalThis.HEX_ENGINE = mode;
        for (const min of wide ? [4, 5] : [4]) {
          const scan = (target, extra) => backend.strings({
            regionId: target.id, autoWasm: mode === 'auto', min, utf16: wide ? 'le' : false, ...extra,
          });
          const mapped = await scan(region);
          const raw = await scan(desc.raw);
          assert.equal(mapped.complete, true);
          assert.deepEqual(summarize(raw.results), wide ? expected : [first, [0x109, 'loader.so.1', 11], after]);
          observed[`${mode} minimum ${min}`] = summarize(mapped.results);
          wanted[`${mode} minimum ${min}`] = expected;
          if (!wide) {
            const index = mapped.results.findIndex(r => r.offset === 0xfc);
            assert.ok(index >= 0);
            observed[`${mode} limit`] = summarize((await scan(region, { limit: index + 2 })).results);
            wanted[`${mode} limit`] = expected;
            if (mode === 'auto') {
              const page = await scan(region, { pageStart: index + 1, pageSize: 1 });
              observed.page = summarize(page.results);
              wanted.page = [after];
            }
          }
        }
      }
      const supplement = await searchInvestigationStrings({
        rows: [], regions: [region], checkCurrent() {},
        goal: { id: 'custom', text: 'fixture', expects: {}, strong: [/KEEP|loader|AFTER/], weak: [] },
        read: async (addr, length) => {
          const fileOffset = addr - 0x400000n;
          return { fileOffset, bytes: bytes.subarray(Number(fileOffset), Number(fileOffset) + length) };
        },
      });
      observed.supplement = summarize(supplement.map(r => ({ ...r, offset: Number(r.addr - 0x400000n) })))
        .sort((a, b) => a[0] - b[0]);
      wanted.supplement = expected;
      assert.deepEqual(observed, wanted);
    });
  }
}

for (const machine of [62, 183]) {
  const loader = '/lib/ld-linux.so.22\0';
  for (const { edge, start, path, literal, off, alias } of [
    { edge: 'crosses PT_INTERP end', start: 0x100, path: '/lib/ld-\xd8K\0', literal: 'KEEP-TAIL', off: 0x109, alias: true },
    { edge: 'crosses PT_INTERP start', start: 0x108, path: 'Q\0', literal: '世界語文Q', off: 0x100 },
    { edge: 'adjacent after PT_INTERP', start: 0x100, path: loader, literal: 'KEEP-TAIL', off: 0x114 },
    { edge: 'adjacent before PT_INTERP', start: 0x100, path: loader, literal: 'KEEP-TAIL', off: 0xee },
  ]) {
    test(`REG-ELF-LOAD-STRINGS: UTF-16LE ${edge} (machine ${machine})`, async t => {
      const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
      const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
      const backend = await elfStringBackend(t);
      const bytes = Buffer.from(makeSectionlessElf64Fixture());
      bytes.writeUInt16LE(machine, 18);
      bytes.writeUInt32LE(4, 64 + 4);
      bytes.writeUInt16LE(3, 56);
      const ph = 64 + 2 * 56;
      bytes.writeUInt32LE(3, ph);
      bytes.writeBigUInt64LE(BigInt(start), ph + 8);
      bytes.writeBigUInt64LE(0x400000n + BigInt(start), ph + 16);
      bytes.writeBigUInt64LE(BigInt(path.length), ph + 32);
      bytes.writeBigUInt64LE(BigInt(path.length), ph + 40);
      // A candidate spanning a claimed path must stop at that claim.
      // Otherwise the decoder consumes the adjacent literal on rejection.
      if (alias) bytes.write('KEEP', 0xfc);
      if (path === loader) bytes.fill(1, 0xfc, start);
      bytes.write(literal + '\0', off, 'utf16le');
      bytes.write(path, start, 'latin1');
      const prior = globalThis.HEX_ENGINE;
      t.after(() => { if (prior === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = prior; });
      globalThis.HEX_ENGINE = 'auto';
      const desc = await backend.open(new Blob([bytes]));
      assert.equal(backend.arm64Bridge, machine === 183);
      const region = desc.slices[0].regions[0];
      const expected = [[off, literal, literal.length * 2]];
      if (alias) expected.unshift([0xfc, 'KEEP/lib/ld-', 12]);
      const raw = path === loader ? [[start, path.slice(0, -1), path.length - 1]] : expected;
      const summarize = rows => rows.filter(r => r.offset >= Math.min(off, 0xfc) && r.offset < 0x130)
        .map(r => [r.offset, r.text, r.byteLength]).sort((a, b) => a[0] - b[0]);
      const observed = {};
      for (const mode of ['auto', 'js']) {
        globalThis.HEX_ENGINE = mode;
        for (const min of [4, 5]) {
          const scan = async (target, utf16 = 'le') => {
            const reply = await backend.strings({ regionId: target.id, autoWasm: mode === 'auto', min, utf16 });
            assert.equal(reply.complete, true);
            return summarize(reply.results);
          };
          assert.deepEqual(await scan(desc.raw), raw);
          if (off === start + path.length && min === 4) {
            // At the odd NUL, a BE interpretation ties the even LE literal.
            assert.deepEqual(await scan(region, 'both'), expected);
            assert.deepEqual(await scan(desc.raw, 'both'), raw);
          }
          observed[`${mode} minimum ${min}`] = await scan(region);
        }
      }
      const rows = await searchInvestigationStrings({
        rows: [], regions: [region], checkCurrent() {},
        goal: { id: 'custom', text: 'fixture', expects: {}, strong: [/KEEP|TAIL|世界/], weak: [] },
        read: async (addr, length) => {
          const fileOffset = addr - 0x400000n;
          return { fileOffset, bytes: bytes.subarray(Number(fileOffset), Number(fileOffset) + length) };
        },
      });
      observed.supplement = summarize(rows.map(r => ({ ...r, offset: Number(r.addr - 0x400000n) })));
      // KEEP justifies the narrow alias only at minimum four. The wide
      // payload crosses a boundary and must survive at both minimums.
      const minFive = alias ? expected.slice(1) : expected;
      assert.deepEqual(observed, {
        'auto minimum 4': expected, 'auto minimum 5': minFive,
        'js minimum 4': expected, 'js minimum 5': minFive,
        supplement: expected,
      });
    });
  }
}

test('REG-ELF-LOAD-STRINGS: a narrow loader claim leaves unrelated UTF-16 search results unchanged', async () => {
  const { searchInvestigationStrings } = await import('../js/analysis/investigation-string-search.js');
  const bytes = Buffer.alloc(0x400);
  bytes.write('/lib/ld-linux\0', 0x100);
  bytes.write('世界語文\x01', 0x300, 'utf16le');
  const region = { fileOffset: 0n, vmAddr: 0n, size: BigInt(bytes.length),
    stringMetadataRanges: [{ start: 0x100n, end: 0x10en, interpreter: true }] };
  const rows = await searchInvestigationStrings({
    regions: [region], rows: [], checkCurrent() {},
    goal: { id: 'custom', text: 'fixture', expects: {}, strong: [/世界|linux/], weak: [] },
    read: async () => ({ bytes, fileOffset: 0n }),
  });
  assert.deepEqual(rows.map(r => [r.addr, r.text]), [[0x300n, '世界語文']]);
});

test('REG-ELF-LOAD-STRINGS: filtering cannot lose the unscanned tail at the native result limit', async () => {
  const { wasmScanWorkerStrings } = await import('../js/core/hex-engine-bridge.js');
  const { interpreterFilter } = await import('../js/binary/strings.js');
  // A tab is two escaped characters in the classic scanner. Five of the
  // first 500001 decoded spans are inside the path, leaving four to fetch.
  const bytes = Buffer.alloc(1024 * 1024).fill(Buffer.from([9, 127]));
  bytes[9] = 0;
  const filter = await interpreterFilter({ fileOffset: 0n, size: BigInt(bytes.length),
    stringMetadataRanges: [{ start: 0n, end: 10n, interpreter: true }] }, () => []);
  let reads = 0;
  const result = await wasmScanWorkerStrings({
    vmAddr: 0n, total: BigInt(bytes.length), blockSize: bytes.length, cap: 500000, min: 2, utf16: false, filter,
    read: () => { reads++; return bytes; }, cancelled: () => false, progress() {}, yieldTask() {},
  });
  assert.equal(reads, 1);
  assert.equal(result.results.length, 500000);
  assert.equal(result.results.at(-1).offset, 1000008);
  assert.equal(result.capped, true);
});

for (const machine of [62, 183]) for (const count of [2, 30]) {
  test(`REG-ELF-LOAD-STRINGS: capped UTF-16 ranking spans PT_INTERP (${count} pairs, machine ${machine})`, async t => {
    const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
    const backend = await elfStringBackend(t);
    const bytes = Buffer.alloc(0xb00);
    bytes.set(makeSectionlessElf64Fixture());
    bytes.writeUInt16LE(machine, 18);
    bytes.writeUInt32LE(4, 64 + 4);
    bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 32);
    bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 40);
    bytes.writeUInt16LE(3, 56);
    const ph = 64 + 2 * 56;
    const path = '/lib/ld-linux.so.22\0';
    bytes.writeUInt32LE(3, ph);
    bytes.writeBigUInt64LE(0x600n, ph + 8);
    bytes.writeBigUInt64LE(0x400600n, ph + 16);
    bytes.writeBigUInt64LE(BigInt(path.length), ph + 32);
    bytes.writeBigUInt64LE(BigInt(path.length), ph + 40);
    bytes.write(path, 0x600);
    // Remove the fixture's unrelated NOP run from the sparse case.
    if (count === 2) bytes.fill(0, 0x180, 0x190);
    // Two pairs expose spending the path allowance on visible rows.
    // Thirty expose spending the entire cap before the second window.
    for (let i = 0; i < count; ++i) {
      const suffix = String(i).padStart(2, '0');
      bytes.write('PRE' + suffix, 0x420 + i * 14, 'utf16le');
      bytes.write('AFTER-PAYLOAD-' + suffix, 0x640 + i * 38, 'utf16le');
    }
    const prior = globalThis.HEX_ENGINE;
    t.after(() => { if (prior === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = prior; });
    globalThis.HEX_ENGINE = 'auto';
    const scan = (regionId, extra) => backend.strings({ regionId, min: 4, utf16: 'le', autoWasm: globalThis.HEX_ENGINE === 'auto', ...extra });
    const control = Buffer.from(bytes);
    control.writeUInt16LE(2, 56);
    control.fill(0, ph, ph + 56);
    control.fill(0, 0x600, 0x600 + path.length);
    const plain = await backend.open(new Blob([control]));
    const expected = await scan(plain.slices[0].regions[0].id, { limit: 1 });
    assert.deepEqual(expected.results.map(r => [r.offset, r.text, r.byteLength]), [[0x640, 'AFTER-PAYLOAD-00', 32]]);
    const desc = await backend.open(new Blob([bytes]));
    assert.equal(backend.arm64Bridge, machine === 183);
    const regionId = desc.slices[0].regions[0].id;
    const all = await scan(regionId, {});
    const index = all.results.findIndex(r => r.offset === 0x420);
    assert.ok(index >= 0);
    const page = await scan(regionId, { limit: 1, pageStart: index, pageSize: 1 });
    assert.deepEqual(page.results, all.results.slice(index, index + 1), 'pages retain address order');
    for (const mode of ['js', 'auto']) {
      globalThis.HEX_ENGINE = mode;
      const result = await scan(regionId, { limit: 1 });
      assert.equal(result.capped, true);
      assert.deepEqual(result.results, expected.results, mode);
    }
  });
}

test('REG-ELF-LOAD-STRINGS: a wide interpreter-only row cannot consume the ranked cap', async () => {
  const { wasmScanWorkerStrings } = await import('../js/core/hex-engine-bridge.js');
  const { interpreterFilter, scanUtf16Buffer } = await import('../js/binary/strings.js');
  const bytes = Buffer.alloc(256);
  // These code units have no zero bytes. Only the final NUL lies in
  // PT_INTERP. The longer loader-only row wins the first native selection.
  bytes.write('語'.repeat(8), 0, 'utf16le');
  bytes.write('語'.repeat(20), 64, 'utf16le');
  bytes.write('語'.repeat(12), 128, 'utf16le');
  const filter = await interpreterFilter({ fileOffset: 0n, size: BigInt(bytes.length),
    stringMetadataRanges: [{ start: 64n, end: 105n, interpreter: true }] }, () => []);
  const manual = scanUtf16Buffer(bytes, { minLength: 4, limit: 1, utf16: 'le', interpreter: filter, base: 0n });
  const native = await wasmScanWorkerStrings({
    vmAddr: 0n, total: BigInt(bytes.length), blockSize: bytes.length, cap: 1, min: 4, utf16: 'le', filter,
    read: () => bytes, cancelled: () => false, progress() {}, yieldTask() {},
  });
  for (const rows of [manual, native.results]) {
    assert.deepEqual(rows.map(r => [r.offset, r.byteLength]), [[128, 24]]);
  }
});

for (const [machine, block] of [[62, 256 * 1024], [183, 1024 * 1024]]) {
  test(`REG-ELF-LOAD-STRINGS: carried PT_INTERP at a block edge preserves the ranked cap (machine ${machine})`, async t => {
    const { makeSectionlessElf64Fixture } = await import('./universal-binary-sectionless.mjs');
    const backend = await elfStringBackend(t);
    const bytes = Buffer.alloc(block + 0x100);
    bytes.set(makeSectionlessElf64Fixture());
    bytes.fill(0, 0x180, 0x190); // Remove unrelated fixture NOPs.
    bytes.writeUInt16LE(machine, 18);
    bytes.writeUInt32LE(4, 64 + 4);
    bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 32);
    bytes.writeBigUInt64LE(BigInt(bytes.length), 64 + 40);
    bytes.write('FIRST', block + 0x40, 'utf16le');
    bytes.write('AFTER-PAYLOAD', block + 0x80, 'utf16le');
    const prior = globalThis.HEX_ENGINE;
    t.after(() => { if (prior === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = prior; });
    const scan = async () => {
      globalThis.HEX_ENGINE = 'auto';
      const desc = await backend.open(new Blob([bytes]));
      assert.equal(backend.arm64Bridge, machine === 183);
      const result = {};
      for (const mode of ['js', 'auto']) {
        globalThis.HEX_ENGINE = mode;
        const { results, capped, complete } = await backend.strings({
          regionId: desc.slices[0].regions[0].id, min: 4, limit: 1, utf16: 'le', autoWasm: mode === 'auto',
        });
        result[mode] = { rows: results.map(r => [r.offset, r.text, r.byteLength]), capped, complete };
      }
      return result;
    };
    const control = await scan();
    assert.deepEqual(control.auto, control.js);
    assert.equal(control.auto.capped, true);
    assert.equal(control.auto.complete, false);
    assert.equal(control.auto.rows.length, 1);
    const ph = 64 + 2 * 56;
    const path = '/lib/ld-linux.so.22';
    bytes.writeUInt16LE(3, 56);
    bytes.writeUInt32LE(3, ph);
    bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 32);
    bytes.writeBigUInt64LE(BigInt(path.length + 1), ph + 40);
    // When the NUL starts the block, the carried row has local span
    // [0, 0). It still occupies the entire path in the previous block.
    for (const delta of [-1, 0, 1]) {
      const start = block + delta - path.length;
      bytes.writeBigUInt64LE(BigInt(start), ph + 8);
      bytes.writeBigUInt64LE(0x400000n + BigInt(start), ph + 16);
      bytes.fill(0, block - path.length - 1, block + 2);
      bytes.write(path, start);
      assert.deepEqual(await scan(), control, `terminator at block ${delta}`);
    }
  });
}
