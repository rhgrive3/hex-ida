// REG-GLOBAL-DISPLAY-ADDRESS, REG-GLOBAL-DISPLAY-CACHE, REG-GLOBAL-DISPLAY-STRING.
// The interactive view asks for `globalDataDisplay`: global data must not cost
// the reader the engine's text or fill the view with bytes, and every other
// caller keeps the materialized, fail-closed output. The fold of page + offset
// is covered by cpp/tests/test_ir_global_display_native.cpp.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../../js/blocks.js';
import { decompile } from '../../js/decompile.js';
import { nameIrV2UnkGlobals } from '../../js/core/hex-engine-bridge.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
import { AnalysisQueryAPI } from '../../js/analysis/query/api.js';
import { decompileOffThread, setDecompileFallbackClientForTest } from '../../js/platform/decompile-rpc.js';
import { idaStyleText } from '../../js/decompiler/ida-style.js';
import { literalAddresses } from '../../js/decompiler/string-literals.js';

const BASE = 0x1025C0000n;

function arm64Model(entries) {
  const raw = entries.map((entry, row) => ({
    row, address: BASE + BigInt(row * 4), mn: entry.mn, ops: entry.ops ?? '', word: entry.word >>> 0,
  }));
  const model = buildSemanticModel(raw, {
    startRow: 0, endRow: raw.length - 1, addr: BASE, arch: 'arm64', name: 'f',
    rowOfAddress: (addr) => raw.find((r) => r.address === BigInt(addr))?.row ?? null,
    addrOfRow: (row) => raw[row]?.address ?? null, symbolFor: () => null,
  });
  raw.forEach((r, i) => { if (model.instructions?.[i]) model.instructions[i].word = r.word; });
  model.arch = 'arm64';
  model.name = 'f';
  delete model.blockOfRow;
  return model;
}

const loadGlobal = [
  { mn: 'adrp', ops: 'x8, #0x1025d0000', word: 0x90000088 },
  { mn: 'ldr', ops: 'w0, [x8, #0x8e8]', word: 0xB948E900 },
  { mn: 'ret', word: 0xD65F03C0 },
];
const calleeSavedInput = [
  { mn: 'adrp', ops: 'x8, #0x1025d0000', word: 0x90000088 },
  { mn: 'ldr', ops: 'w8, [x8, #0x8e8]', word: 0xB948E908 },
  { mn: 'add', ops: 'x0, x19, x8', word: 0x8B080260 },
  { mn: 'ret', word: 0xD65F03C0 },
];
const options = { name: 'f', addr: BASE, arch: 'arm64', allowGeneralObjcWasm: true };
const bytesAt = (address, length) => new Uint8Array(Number(length)).fill(0xA5);
const unmapped = { ...options, readBytes: () => null, sections: [] };
const sections = [{ name: '.rodata', address: 0x1025D0000n, size: 0x1000n, perms: { read: true }, type: 1 }];

function relocatableHeader() {
  const fileBytes = new Uint8Array(64);
  fileBytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  fileBytes[16] = 1;
  return fileBytes;
}

test('unmapped global data keeps the engine text only for the display option', () => {
  const strict = decompile(arm64Model(loadGlobal), unmapped);
  assert.equal(strict.engine, 'js');

  const shown = decompile(arm64Model(loadGlobal), { ...unmapped, globalDataDisplay: true });
  assert.equal(shown.engine, 'wasm');
  assert.match(shown.pseudocode, /extern unsigned char unk_1025D0[0-9A-F]{3}\[\];/);
  assert.match(shown.pseudocode, /uint32_t ?\*\)/);
});

test('known bytes are embedded for other callers and never for the display option', () => {
  const image = { ...options, readBytes: bytesAt, sections };
  const strict = decompile(arm64Model(loadGlobal), image);
  assert.match(strict.pseudocode, /0xa5/i);
  const shown = decompile(arm64Model(loadGlobal), { ...image, globalDataDisplay: true });
  assert.equal(shown.engine, 'wasm');
  assert.doesNotMatch(shown.pseudocode, /0xa5|__hex_unk_/i);
  assert.match(shown.pseudocode, /extern unsigned char unk_1025D0/);
});

test('a relocatable object keeps the fail-closed path', () => {
  const out = decompile(arm64Model(loadGlobal), { ...options, fileBytes: relocatableHeader(), globalDataDisplay: true });
  assert.equal(out.engine, 'js');
});

test('REG-GLOBAL-DISPLAY-REGISTER-INPUT: a register input is shown to the reader and declined elsewhere', () => {
  const strict = decompile(arm64Model(calleeSavedInput), options);
  assert.equal(strict.engine, 'js');
  const shown = decompile(arm64Model(calleeSavedInput), { ...options, globalDataDisplay: true });
  assert.equal(shown.engine, 'wasm');
  assert.match(shown.pseudocode, /f\([^)]*in_x19\)/);
});

test('display names cover scalar and reserved symbols without changing the default', () => {
  const text = 'extern unsigned char unk_1010[];\nuint32_t f(void) {\n    return *(uint32_t*)unk_1010;\n}\n';
  const named = (name, opts) => nameIrV2UnkGlobals(text, (a) => (BigInt(a) === 0x1010n ? name : null), opts);
  assert.equal(named('counter'), text);
  assert.match(named('counter', { display: true }), /extern unsigned char counter\[\];[\s\S]*\*\(uint32_t\*\)counter;/);
  assert.match(named('_$s4main1xSivp', { display: true }), /\*\(uint32_t\*\)__s4main1xSivp;/);
  for (const bad of ['f', 'return', '__hex_x', 'a b', 'sub_1010']) assert.equal(named(bad, { display: true }), text, bad);
});

test('display and export results never share a cache entry', async () => {
  const cachedDecompiler = { pseudocode: 'int cached(void);', name: 'f', engine: 'js', objcSyntax: 'c' };
  for (const decompiler of [null, cachedDecompiler]) {
    const app = {
      symbols: { nameAt: () => null, gen: 1 },
      readBytes: () => null,
      backend: { gen: 1, binaryId: `bin_sha256_${'b'.repeat(64)}`, formatId: 'elf', platformInfo: { capability: { architecture: 'arm64' } } },
      async analyzeFunction() {
        return { model: arm64Model(loadGlobal), startAddress: BASE, decompiler, completeness: { complete: true } };
      },
    };
    const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
    const snapshot = await api.snapshot();
    const shown = await api.decompile(snapshot, BASE, { globalDataDisplay: true });
    assert.match(shown.value.pseudocode, /extern unsigned char unk_1025D0/);
    const plain = await api.decompile(snapshot, BASE, {});
    assert.doesNotMatch(plain.value.pseudocode, /extern unsigned char unk_/);
    const again = await api.decompile(snapshot, BASE, { globalDataDisplay: true });
    assert.equal(again.value.pseudocode, shown.value.pseudocode);
    let source = '';
    try { source = (await api.translationUnit(snapshot, [BASE], {})).value?.source ?? ''; } catch { /* fail closed */ }
    assert.doesNotMatch(source, /extern unsigned char unk_/);
  }
});

test('the slow fallback of a display request still runs in the worker', async () => {
  const sent = [];
  setDecompileFallbackClientForTest({
    generation: 1, isDisposed: false,
    async dispose() { this.isDisposed = true; },
    async initWasm() { return { ok: true, value: { compiled: true } }; },
    async loadBinary() { return { ok: true, value: {} }; },
    async releaseBinary() { return { ok: true, value: {} }; },
    async call(method, args) { sent.push(args.opts); return { ok: true, value: { pseudocode: 'int w;', engine: 'js' } }; },
  });
  try {
    const { arch, ...query } = options;
    const out = await decompileOffThread(arm64Model(loadGlobal),
      { architectureId: arch, ...query, fileBytes: relocatableHeader(), globalDataDisplay: true },
      { offThreadFallback: { symbols: null } });
    assert.equal(out.pseudocode, 'int w;');
    assert.equal(sent[0].globalDataDisplay, true);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

const strings = { 0x1000: 'result: %d\n', 0x2000: 'H', 0x3000: 'table text' };
const stringAt = (raw) => strings[Number(String(raw).replace(/^unk_/, '0x'))] ?? null;
const style = (body) => idaStyleText(`void f(uint64_t a0) {\n${body}\n}`, { stringAt }).code;

test('a pointer to constant text is shown as the text', () => {
  assert.deepEqual(literalAddresses(['log((void*)unk_1025D08E8);']), [0x1025D08E8n]);
  assert.match(style('    log_line((void*)unk_1000, a0);'), /log_line\("result: %d\\n", a[01]\)/);
  assert.match(style('    v1 = (uint64_t)unk_1000;'), /unk_1000; *\/\/ "result: %d\\n"/);
});

test('REG-GLOBAL-DISPLAY-STRING-CAST: a cast that drops address bits is not the text', () => {
  for (const cast of ['(uint8_t)(uint64_t)', '(uint32_t)', '(uint64_t)(uint32_t)', '(int)', '(bool)']) {
    const out = style(`    log_line(${cast}unk_1000);`);
    assert.match(out, /unk_1000\)/, cast);
    assert.doesNotMatch(out, /result/, cast);
  }
  for (const cast of ['', '(void*)', '(const char*)', '(uint64_t)', '(int64_t)(uint64_t)', '(uint32_t*)(uint64_t)']) {
    assert.match(style(`    log_line(${cast}unk_1000);`), /log_line\("result: %d\\n"\)/, cast);
  }
});

test('other uses of the address keep the name', () => {
  // Short text and byte copies: a comment, not a literal.
  assert.match(style('    log_line((void*)unk_2000);'), /unk_2000\);.*\/\/ "H"/);
  assert.match(style('    memcpy((void*)a0, (void*)unk_1000, 4);'), /unk_1000, 4\)/);
  // Operands of an expression: neither.
  for (const body of ['    v1 = (uint64_t)unk_1000 | 0x8000000000000000;', '    log_line((uint64_t)unk_1000 + a0);',
    '    v1 = *(uint32_t*)unk_1000;', '    v1 = (uint64_t)unk_1000 == a0;']) {
    const out = style(body);
    assert.match(out, /unk_1000/, body);
    assert.doesNotMatch(out, /result/, body);
  }
  // Data that is also read as an array is not replaced by a literal.
  assert.match(style('    v1 = ((uint8_t*)unk_3000)[a0];\n    log_line((void*)unk_3000);'), /log_line\(.*unk_3000\)/);
});
