// REG-ELF-DATA-GLOBALS: an ARM64 ELF with `int g_counter;` (STT_OBJECT
// g_counter @0x220438 in .bss) showed an empty Explorer > Data list and the
// omnibox could not find g_counter: findGlobals() accepted only Mach-O section
// names (__data, __bss, ...), and the omnibox never searched data symbols.
// Expected: g_counter is listed as a global and the omnibox offers it as a
// Data hit that opens the data target.
import assert from 'node:assert/strict';
import test from 'node:test';

import { SymbolIndex } from '../js/symbols.js';
import { ProgramIndex } from '../js/program.js';
import { findGlobals, isGlobalDataSection } from '../js/linkage.js';
import { buildOmniboxCandidates, dispatchOmniboxItem } from '../js/ui/omnibox-dispatch.js';
import { dataItems } from '../js/ui/product-base.js';

const region = (section, vmAddr, size, exec = false, zerofill = false) => ({
  id: section, name: section, section, exec, read: true, write: !exec,
  vmAddr, size: zerofill ? 0n : size, declaredSize: size, zerofill,
});

// Regions as the app builds them for the real prog.elf (window.__app.store
// .get('regions')): .bss is zero-fill, so size 0 and declaredSize 4. Extra
// sections are negative controls.
const ELF_REGIONS = [
  region('.comment', 0n, 0x42n),
  region('.symtab', 0n, 0x240n),
  region('.rodata', 0x200158n, 0x50n),
  region('.text', 0x2101a8n, 0x288n, true),
  region('.data', 0x220430n, 0x8n),
  region('.bss', 0x220438n, 0x4n, false, true),
  region('.rodata.str1.1', 0x230000n, 0x40n),
  region('.tbss', 0x240000n, 0x10n, false, true),
];

function elfSymbols() {
  return new SymbolIndex({
    funcs: new BigUint64Array([0x2101a8n]),
    addrs: new BigUint64Array([0x200158n, 0x200160n, 0x2101a8n, 0x220430n, 0x220438n, 0x230008n, 0x240000n]),
    kinds: new Uint8Array([0, 0, 0, 0, 0, 0, 0]),
    flags: new Uint8Array([0, 1, 1, 1, 1, 1, 1]),
    // `$d.4` is the AArch64 mapping symbol the real prog.elf has in .rodata.
    names: ['$d.4', 'k_table', 'main', 'g_flag', 'g_counter', 'str_label', 'tls_var'],
  });
}

function programWithRefs(refTargets) {
  return new ProgramIndex({
    unsupported: false,
    architecture: 'arm64',
    completeness: { complete: true, reasons: [] },
    refFrom: new BigUint64Array(refTargets.map(() => 0x2101b0n)),
    refTo: new BigUint64Array(refTargets),
    refKind: new Uint8Array(refTargets.length).fill(1),
  }, null, null);
}

test('REG-ELF-DATA-GLOBALS: ELF .bss/.data/.rodata named objects are globals', () => {
  const names = findGlobals(elfSymbols(), null, ELF_REGIONS).map((g) => g.name).sort();
  assert.deepEqual(names, ['g_counter', 'g_flag', 'k_table']);
  const g = findGlobals(elfSymbols(), null, ELF_REGIONS).find((x) => x.name === 'g_counter');
  assert.equal(g.addr, 0x220438n);
  assert.equal(g.region, '.bss');
  assert.equal(g.named, true);
});

test('REG-ELF-DATA-GLOBALS: section predicate (positive and negative controls)', () => {
  for (const s of ['__data', '__bss', '__common', '__const', '.data', '.data.rel.ro', '.data.rel.ro.local',
    '.bss', '.bss.g_counter', '.sdata', '.sbss', '.rodata', '.rodata.cst16', '.rdata', 'COMMON']) {
    assert.equal(isGlobalDataSection(s), true, s);
  }
  for (const s of ['', null, '.text', '.comment', '.symtab', '.strtab', '.shstrtab', '.rodata.str1.1',
    '.tbss', '.tdata', '.got', '.plt', '.eh_frame', '__cstring', '__text', 'mydata', '.database']) {
    assert.equal(isGlobalDataSection(s), false, String(s));
  }
});

test('REG-ELF-DATA-GLOBALS: unnamed hot addresses come from writable data, not merged .rodata strings', () => {
  // 0x200170 is in .rodata (a linked ELF merges string literals there);
  // 0x220434 is an unnamed word in .data. Both are referenced three times.
  const program = programWithRefs([0x200170n, 0x200170n, 0x200170n, 0x220434n, 0x220434n, 0x220434n]);
  const hot = findGlobals(null, program, ELF_REGIONS, { minRefs: 2 }).map((g) => g.addr);
  assert.deepEqual(hot, [0x220434n]);
});

test('REG-ELF-DATA-GLOBALS: Explorer data list (production dataItems) contains g_counter', () => {
  const regions = ELF_REGIONS.slice();
  const app = { symbols: elfSymbols(), program: null, store: { get: (k) => (k === 'regions' ? regions : null) } };
  const items = dataItems(app, 'g_count');
  assert.equal(items.length, 1);
  assert.equal(items[0].name, 'g_counter');
  assert.equal(items[0].addr, 0x220438n);
  assert.equal(items[0].kind, 'global');
  assert.equal(items[0].named, true);
});

function omniboxDeps(data) {
  return {
    ja: () => false,
    parseAddressInput: () => null,
    resolveUniqueExactSymbol: () => ({ addr: null, ambiguous: false }),
    matchingFunctionItems: async () => [],
    externalItems: () => [],
    queryStrings: async () => [],
    bookmarkListOf: () => [],
    ...(data ? { dataItems: data } : {}),
  };
}

test('REG-ELF-DATA-GLOBALS: omnibox offers named data hits and routes Search all to Data', async () => {
  const app = { store: { get: (k) => (k === 'fileInfo' ? { name: 'prog.elf' } : null) } };
  const data = () => [
    { name: 'g_counter', addr: 0x220438n, kind: 'global', named: true },
    { name: 'off_220434', addr: 0x220434n, kind: 'global', named: false },
    { name: 'counter_struct', addr: null, kind: 'struct' },
  ];
  const res = await buildOmniboxCandidates(app, 'g_counter', omniboxDeps(data));
  const hit = res.items.find((x) => x.kind === 'data');
  assert.ok(hit, JSON.stringify(res.items, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
  assert.equal(hit.title, 'g_counter');
  assert.equal(hit.addr, 0x220438n);
  assert.equal(res.items.filter((x) => x.kind === 'data').length, 1, 'unnamed and struct items are not omnibox data hits');
  assert.equal(res.items.find((x) => x.kind === 'search-all')?.preferScope, 'data');

  // Negative control: without a data source the omnibox keeps its old shape.
  const old = await buildOmniboxCandidates(app, 'g_counter', omniboxDeps(null));
  assert.equal(old.items.some((x) => x.kind === 'data'), false);
  assert.equal(old.items.find((x) => x.kind === 'search-all')?.preferScope, 'functions');
});

test('REG-ELF-DATA-GLOBALS: dispatching a data hit opens the data target', () => {
  const calls = [];
  const ctx = {
    app: {}, router: {}, ja: () => false,
    openDataTarget: (_a, _r, addr, opts) => calls.push(['data', addr, opts.label]),
    openAddressTarget: (_a, _r, addr) => calls.push(['addr', addr]),
  };
  assert.equal(dispatchOmniboxItem({ kind: 'data', title: 'g_counter', addr: 0x220438n }, ctx), true);
  assert.deepEqual(calls, [['data', 0x220438n, 'g_counter']]);
  delete ctx.openDataTarget;
  assert.equal(dispatchOmniboxItem({ kind: 'data', title: 'g_counter', addr: 0x220438n }, ctx), true);
  assert.deepEqual(calls[1], ['addr', 0x220438n]);
});

test('REG-ELF-DATA-GLOBALS: PE sections, non-SHF_ALLOC, and Mach-O underscore omnibox handling', async () => {
  // PE COMDAT / case-insensitive sections and CONST are global data sections; .rodata.str1.1 is not.
  for (const s of ['.RDATA', '.rdata$r', '.data$b', 'CONST', '.rodata.struct']) {
    assert.equal(isGlobalDataSection(s), true, s);
  }
  for (const s of ['.rodata.str1.1', '.rodata.str4.4', '__const_extra']) {
    assert.equal(isGlobalDataSection(s), false, s);
  }

  // Non-SHF_ALLOC (read/write/exec all false, vmAddr 0) or unmapped regions are excluded from findGlobals.
  const unmapped = { id: '.data', name: '.data', section: '.data', vmAddr: 0n, size: 0x10n, declaredSize: 0x10n, read: false, write: false, exec: false };
  const numeric = { id: '.bss', name: '.bss', section: '.bss', vmAddr: 0x220438, size: 0, declaredSize: 4, read: true, write: true, exec: false, zerofill: true };
  const syms = elfSymbols();
  assert.deepEqual(findGlobals(syms, null, [unmapped]), []);
  const numGlobals = findGlobals(syms, null, [numeric]);
  assert.equal(numGlobals.length, 1);
  assert.equal(numGlobals[0].name, 'g_counter');

  // Omnibox: Mach-O explicit `_g_counter` must resolve to kind: 'data' (not 'function') when not a function.
  const machoApp = { store: { get: (k) => (k === 'fileInfo' ? { name: 'prog.macho' } : null) } };
  const machoRes = await buildOmniboxCandidates(machoApp, '_g_counter', {
    ...omniboxDeps(() => [{ name: '_g_counter', addr: 0x220438n, kind: 'global', named: true, region: '__bss' }]),
    resolveUniqueExactSymbol: (_a, _q, opts) => (opts?.requireFunction ? { addr: null, ambiguous: false } : { addr: 0x220438n, ambiguous: false }),
  });
  const machoHit = machoRes.items.find((x) => x.title === '_g_counter');
  assert.ok(machoHit);
  assert.equal(machoHit.kind, 'data');

  // Omnibox: query matching no global name does not leak unrelated globals (no rawData fallback).
  const noMatch = await buildOmniboxCandidates(machoApp, '.bss', omniboxDeps(() => [
    { name: 'g_counter', addr: 0x220438n, kind: 'global', named: true, region: '.bss' },
  ]));
  assert.equal(noMatch.items.filter((x) => x.kind === 'data').length, 0);
});

test('REG-ELF-DATA-GLOBALS: Mach-O __data_const, non-integer/huge limit, negative vmAddr, and external function prefix', async () => {
  assert.equal(isGlobalDataSection('__data_const'), true);
  assert.equal(isGlobalDataSection('__DATA_CONST,__data_const'), true);

  const syms = elfSymbols();
  // Fractional and huge limits must not crash symbolList.
  assert.ok(Array.isArray(findGlobals(syms, null, ELF_REGIONS, { limit: 5000.05 })));
  assert.ok(Array.isArray(findGlobals(syms, null, ELF_REGIONS, { limit: 1e16 })));

  // Negative vmAddr region is safely excluded.
  const neg = { id: '.data', name: '.data', section: '.data', vmAddr: -1, size: 16, declaredSize: 16, read: true, write: true, exec: false };
  assert.deepEqual(findGlobals(syms, null, [neg]), []);

  // Explicit-prefix external function symbol (e.g. imp__malloc) stays kind: 'function'.
  const extApp = { store: { get: (k) => (k === 'fileInfo' ? { name: 'prog.macho' } : null) } };
  const extRes = await buildOmniboxCandidates(extApp, 'imp__malloc', {
    ...omniboxDeps(null),
    resolveUniqueExactSymbol: (_a, _q, opts) => (opts?.requireFunction && opts?.excludeExternal ? { addr: null, ambiguous: false } : { addr: 0x100008000n, ambiguous: false }),
    isExternalSymbolAddr: () => true,
    isFunctionStart: () => false,
    functionName: () => 'imp__malloc',
  });
  const extHit = extRes.items.find((x) => x.title === 'imp__malloc');
  assert.ok(extHit);
  assert.equal(extHit.kind, 'function');
});
