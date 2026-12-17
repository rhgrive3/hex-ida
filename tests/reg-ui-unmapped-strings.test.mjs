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

