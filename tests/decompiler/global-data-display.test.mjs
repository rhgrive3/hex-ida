// REG-GLOBAL-DISPLAY-ADDRESS, REG-GLOBAL-DISPLAY-CACHE, REG-GLOBAL-DISPLAY-STRING.
// The interactive view asks for `globalDataDisplay`: global data must not cost
// the reader the engine's text or fill the view with bytes, and every other
// caller keeps the materialized, fail-closed output. The fold of page + offset
// is covered by cpp/tests/test_ir_global_display_native.cpp.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../../js/blocks.js';
import { decompile } from '../../js/decompile.js';
import { nameIrV2UnkGlobals, wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
import { AnalysisQueryAPI } from '../../js/analysis/query/api.js';
import { decompileOffThread, setDecompileFallbackClientForTest } from '../../js/platform/decompile-rpc.js';
import { idaStyleText } from '../../js/decompiler/ida-style.js';
import { explainDecompiledLine } from '../../js/decompiler/line-notes.js';
import { literalAddresses, loadStringLiteralsForApp, stringLookup } from '../../js/decompiler/string-literals.js';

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

// REG-ELF-DISPLAY-STRINGS. A PIE with a read-only LOAD, one .rodata
// section at a different file offset, a named object and a relocation.
function displayElf() {
  const bytes = new Uint8Array(0x500);
  const d = new DataView(bytes.buffer);
  const u16 = (off, n) => d.setUint16(off, n, true);
  const u32 = (off, n) => d.setUint32(off, n, true);
  const u64 = (off, n) => d.setBigUint64(off, BigInt(n), true);
  const put = (off, s) => bytes.set(new TextEncoder().encode(s), off);
  bytes.set([0x7f, 69, 76, 70, 2, 1, 1]);
  u16(16, 3); u16(18, 183); u32(20, 1);
  u64(32, 64); u64(40, 0x100);
  u16(52, 64); u16(54, 56); u16(56, 1); u16(58, 64); u16(60, 5); u16(62, 1);
  u32(64, 1); u32(68, 4); u64(72, 0x300); u64(80, 0x700);
  u64(96, 0x100); u64(104, 0x100); u64(112, 0x100);
  const section = (i, name, type, flags, va, offset, size, stride) => {
    const at = 0x100 + i * 64;
    u32(at, name); u32(at + 4, type); u64(at + 8, flags); u64(at + 16, va);
    u64(at + 24, offset); u64(at + 32, size); u64(at + 56, stride);
  };
  section(1, 1, 3, 0, 0, 0x280, 64, 0);
  section(2, 11, 1, 2, 0x700, 0x300, 256, 0);
  section(3, 19, 2, 0, 0, 0x400, 48, 24);
  section(4, 27, 4, 0, 0, 0x440, 24, 24);
  put(0x280, '\0.shstrtab\0.rodata\0.symtab\0.rela.dyn\0player\0');
  u32(0x1e8, 1); u32(0x228, 3);
  u32(0x418, 37); bytes[0x41c] = 1; u16(0x41e, 2); u64(0x420, 0x780); u64(0x428, 16);
  u64(0x440, 0x7a0); u32(0x448, 1027);
  put(0x305, 'HEX-TEST-SECRET-42\0');
  put(0x333, 'ACCESS GRANTED\0');
  put(0x348, 'a"b\\c\n\t%d\0');
  bytes.set([100, 0, 0, 0, 3, 0, 0, 0], 0x360);
  put(0x380, 'named object\0');
  put(0x3a0, 'relocated\0');
  put(0x3c0, 'attack at dawn\0');
  put(0x3f8, 'unterminated');
  return bytes;
}

function callWithAddress(fileBytes, address, callee = 'puts') {
  // adrp x0, 0; add x0, x0, #address; bl callee; ret
  const words = Uint32Array.of(0x90000000, 0x91000000 + (address << 10), 0x94000006, 0xd65f03c0);
  return wasmDecompileArm64Function({
    words, fileBytes, baseAddr: 0x100n, funcName: 'test', arch: 'arm64',
    symbolFor: a => a === 0x120n ? callee : null, allowGeneralObjcWasm: true, globalDataDisplay: true,
  }).pseudocode;
}

test('REG-ELF-DISPLAY-STRINGS: a name without verified import evidence retains the address and escaped text', () => {
  const file = displayElf();
  const shown = callWithAddress(file, 0x705);
  assert.match(shown, /return puts\([^;]*unk_705 \/\* "HEX-TEST-SECRET-42" \*\/\);/);
  assert.equal(callWithAddress(file, 0x705), shown);
  assert.ok(callWithAddress(file, 0x748).includes(String.raw`unk_748 /* "a\"b\\c\n\t%d" */`));
  for (const address of [0x706, 0x760, 0x780, 0x7a0, 0x7f8]) {
    const out = callWithAddress(file, address);
    assert.ok(out.includes('unk_' + address.toString(16).toUpperCase()));
    assert.doesNotMatch(out, /\/\* "/);
  }
  for (const [byte, value] of [[68, 6], [112, 3], [0x188, 3], [0x188, 6], [0x184, 8], [0x198, 1]]) {
    const bad = file.slice();
    bad[byte] = value;
    assert.doesNotMatch(callWithAddress(bad, 0x705), /HEX-TEST-SECRET/);
  }
  const changed = file.slice();
  changed[0x305] = 1;
  assert.doesNotMatch(callWithAddress(changed, 0x705), /HEX-TEST-SECRET/);
});

test('REG-ELF-DISPLAY-STRINGS: an unknown callee can observe pointer identity', () => {
  const file = displayElf();
  const out = callWithAddress(file, 0x705, 'remember_address');
  assert.match(out, /remember_address\([^;]*unk_705 \/\* "HEX-TEST-SECRET-42" \*\/\)/);
  assert.ok(callWithAddress(file, 0x748, 'remember_address').includes(String.raw`unk_748 /* "a\"b\\c\n\t%d" */`));
  file.set(new TextEncoder().encode('end*/comment\0'), 0x305);
  const unsafe = callWithAddress(file, 0x705, 'remember_address');
  assert.match(unsafe, /remember_address\([^;]*unk_705/);
  assert.doesNotMatch(unsafe, /end\*\/comment/);
});

test('REG-ELF-DISPLAY-STRINGS: legacy global_ line notes and Clean View use the same evidence', async () => {
  const regions = [{ name: '.rodata', vmAddr: 0x700n, size: 0x100n, fileOffset: 0x300n, read: true, write: false, exec: false }];
  const app = { backend: { file: new Blob([displayElf()]), formatId: 'elf' }, store: { get: k => k === 'regions' ? regions : null } };
  const lines = ['puts((const char *)&global_733);', 'v1 = global_760;', 'v2 = global_780;'];
  const map = await loadStringLiteralsForApp(app, lines);
  assert.deepEqual([...map], [[0x733n, 'ACCESS GRANTED']]);
  const stringAt = stringLookup(map);
  assert.match(idaStyleText('void f(void) {\n    ' + lines[0] + '\n}', { stringAt }).code, /puts\([^;]*global_733\);.*\/\/ "ACCESS GRANTED"/);
  assert.doesNotMatch(explainDecompiledLine(lines[1], { stringAt }).en, /string|"d"/);
  assert.equal((await loadStringLiteralsForApp(app, lines, { signal: AbortSignal.abort() })).size, 0);
  app.patches = { size: 1 };
  assert.equal((await loadStringLiteralsForApp(app, lines)).size, 0);
});

function elfApp(file) {
  const regions = [{ name: '.rodata', vmAddr: 0x700n, size: 0x100n, fileOffset: 0x300n, read: true, write: false, exec: false }];
  return { backend: { file, formatId: 'elf' }, store: { get: k => k === 'regions' ? regions : null } };
}

test('REG-ELF-DISPLAY-STRINGS: address 65 and the last allowed candidate are checked', async () => {
  const lines = Array.from({ length: 512 }, (_, i) => 'v = unk_' + (0x1000 + i).toString(16) + ';');
  lines[64] = 'puts((void*)unk_733);';
  lines[511] = 'puts((void*)unk_705);';
  const map = await loadStringLiteralsForApp(elfApp(displayElf()), lines);
  assert.deepEqual([...map], [[0x733n, 'ACCESS GRANTED'], [0x705n, 'HEX-TEST-SECRET-42']]);
});

test('REG-ELF-DISPLAY-STRINGS: short text stays visible without mislabeling Player', async () => {
  const file = displayElf();
  file.set([79, 75, 0], 0x333);
  const lines = ['puts((const char *)&global_733);', 'v2 = global_760;'];
  const map = await loadStringLiteralsForApp(elfApp(file), lines);
  assert.deepEqual([...map], [[0x733n, 'OK']]);
  assert.match(explainDecompiledLine(lines[0], { stringAt: stringLookup(map) }).en, /OK/);
});

test('REG-ELF-DISPLAY-STRINGS: read bounded windows of large ELF files at real offsets', async () => {
  const head = displayElf();
  const off = 10 * 1024 * 1024;
  const d = new DataView(head.buffer);
  d.setBigUint64(72, BigInt(off), true);
  d.setBigUint64(0x198, BigInt(off), true);
  const blob = new Blob([head, new Uint8Array(off - head.length), head.slice(0x300, 0x400)]);
  let bytes = 0;
  const file = { size: blob.size, slice(a, b) { bytes += b - a; return blob.slice(a, b); } };
  const app = elfApp(file);
  const lines = ['puts((const char *)&global_733);', 'v2 = global_760;', 'v3 = global_780;', 'v4 = global_7A0;'];
  const map = await loadStringLiteralsForApp(app, lines);
  assert.deepEqual([...map], [[0x733n, 'ACCESS GRANTED']]);
  assert.ok(bytes > 0 && bytes <= 1024 * 1024);
  assert.match(idaStyleText('void f(void) {\n    ' + lines[0] + '\n}', { stringAt: stringLookup(map) }).code, /puts\([^;]*global_733\);.*\/\/ "ACCESS GRANTED"/);
});

test('REG-ELF-DISPLAY-STRINGS: Clean View keeps unknown legacy operands and variadic pointer values', async () => {
  const lines = ['remember_address((const char *)&global_733);', 'remember_address((void*)unk_733);',
    'printf("%p", (void*)unk_733);'];
  const map = await loadStringLiteralsForApp(elfApp(displayElf()), lines);
  for (const line of lines) {
    const code = idaStyleText('void f(void) {\n    ' + line + '\n}', { stringAt: stringLookup(map) }).code;
    assert.match(code, /(?:global|unk)_733\);.*\/\/ "ACCESS GRANTED"/, line);
  }
});

test('REG-ELF-DISPLAY-STRINGS: a pointer parameter does not prove a string-consuming operand', async () => {
  const base = '(const char *)&global_733';
  const calls = [
    'strchr(' + base + ', 0)', 'strrchr(' + base + ', 65)', 'strstr(' + base + ', "G")',
    'strstr("G", ' + base + ')', 'dlsym(0, ' + base + ')', 'memchr(' + base + ', 65, 4)',
    'getenv(' + base + ')', 'strdup(' + base + ')', 'strpbrk(' + base + ', "A")',
    'strchr((void*)unk_733, 0)', 'strstr((char*)0x733, "G")', 'dlsym(0, (void*)unk_733)',
  ];
  const map = await loadStringLiteralsForApp(elfApp(displayElf()), calls);
  const stringAt = stringLookup(map);
  for (const call of calls) {
    const code = idaStyleText('void f(void) {\n    ' + call + ';\n}', { stringAt }).code;
    assert.match(code, /(?:global_|unk_|0x)733.*;.*\/\/ "ACCESS GRANTED"/, call);
    assert.doesNotMatch(code, /\([^;]*"ACCESS GRANTED"/, call);
  }
  const code = idaStyleText('void f(void) {\n    printf(' + base + ', (void*)unk_733);\n}', { stringAt }).code;
  assert.match(code, /printf\([^;]*global_733, .*unk_733\);.*\/\/ "ACCESS GRANTED"/);
});

test('REG-ELF-DISPLAY-STRINGS: numeric text, UTF-8 and merged suffixes remain visible in notes', async () => {
  const file = displayElf();
  const put = (at, text) => file.set(new TextEncoder().encode(text + '\0'), at);
  put(0x318, '42');
  put(0x323, 'café');
  put(0x3d4, 'foobar');
  put(0x3dc, '日本語');
  file.set([0xed, 0xa0, 0x80, 0], 0x3e6);
  file.set([0xc0, 0xaf, 0], 0x3ea);
  file.set([0xe2, 0x82, 0], 0x3ed);
  const addresses = [0x718, 0x723, 0x7d7, 0x7dc, 0x760, 0x782, 0x7a2, 0x727, 0x7e6, 0x7ea, 0x7ed];
  const lines = addresses.map(a => 'puts((const char *)&global_' + a.toString(16) + ');');
  const expected = [[0x718n, '42'], [0x723n, 'café'], [0x7d7n, 'bar'], [0x7dcn, '日本語']];
  for (const input of [file, new Blob([file, new Uint8Array(1024 * 1024)])]) {
    const map = await loadStringLiteralsForApp(elfApp(input), lines);
    assert.deepEqual([...map], expected);
    const stringAt = stringLookup(map);
    for (const [i, [, text]] of expected.entries()) {
      assert.ok(explainDecompiledLine(lines[i], { stringAt }).en.includes(text), lines[i]);
      assert.ok(idaStyleText('void f(void) {\n    ' + lines[i] + '\n}', { stringAt }).code.includes('"' + text + '"'));
    }
  }
});

test('REG-ELF-DISPLAY-STRINGS: a local libc homonym may compare the address', async () => {
  const lines = ['puts((void*)unk_733);', 'puts((const char *)&global_733);',
    'p = strcmp((const char *)&global_733, input);', 'printf((char*)0x733);'];
  const stringAt = stringLookup(await loadStringLiteralsForApp(elfApp(displayElf()), lines));
  for (const line of lines) {
    const code = idaStyleText('void f(void) {\n    ' + line + '\n}', { stringAt }).code;
    assert.match(code, /(?:global_|unk_|0x)733.*;.*\/\/ "ACCESS GRANTED"/, line);
    assert.doesNotMatch(code, /\([^;]*"ACCESS GRANTED"/, line);
  }
});

test('REG-ELF-DISPLAY-STRINGS: stream large symbol tables including conflicts in the last record', async () => {
  const n = 45002;
  const header = displayElf();
  const d = new DataView(header.buffer);
  d.setBigUint64(0x1d8, BigInt(header.length), true);
  d.setBigUint64(0x1e0, BigInt(n * 24), true);
  const symbols = new Uint8Array(n * 24);
  for (let i = 1; i < n - 1; ++i) {
    symbols[i * 24 + 4] = 0x12; // STB_GLOBAL | STT_FUNC
    symbols[i * 24 + 6] = 2;
  }
  symbols.set(header.subarray(0x418, 0x430), (n - 1) * 24);
  const blob = new Blob([header, symbols]);
  const reads = [];
  const file = { size: blob.size, slice(a, b) { reads.push(b - a); return blob.slice(a, b); } };
  const lines = ['puts((void*)unk_733);', 'v1 = global_780;', 'v2 = global_760;', 'v3 = global_7A0;'];
  const map = await loadStringLiteralsForApp(elfApp(file), lines);
  assert.deepEqual([...map], [[0x733n, 'ACCESS GRANTED']]);
  assert.ok(Math.max(...reads) <= 65536);
  assert.ok(reads.reduce((a,b) => a + b, 0) <= symbols.length + 4096);
  const code = idaStyleText('void f(void) {\n    ' + lines[0] + '\n}', { stringAt: stringLookup(map) }).code;
  assert.match(code, /unk_733\);.*\/\/ "ACCESS GRANTED"/);
});

test('REG-ELF-DISPLAY-STRINGS: dense symbols have one budget for every note on either side of 1 MiB', async () => {
  const header = displayElf();
  const d = new DataView(header.buffer);
  const n = 40000;
  d.setBigUint64(0x1d8, BigInt(header.length), true);
  d.setBigUint64(0x1e0, BigInt(n * 24), true);
  const symbols = new Uint8Array(n * 24);
  for (let i = 1; i < n - 1; ++i) {
    symbols[i * 24 + 4] = 0x12; // STT_FUNC
    symbols[i * 24 + 6] = 2;
  }
  symbols.set(header.subarray(0x418, 0x430), (n - 1) * 24);
  const expected = Array.from({ length: 12 }, (_, i) => {
    const text = 'note' + i;
    header.set(new TextEncoder().encode(text + '\0'), 0x300 + i * 8);
    return [BigInt(0x700 + i * 8), text];
  });
  const lines = expected.map(([addr]) => 'v = unk_' + addr.toString(16) + ';');
  lines.push('v1 = global_780;', 'v2 = global_760;', 'v3 = global_7A0;');
  for (const pad of [0, 100000]) {
    const file = new Blob([header, symbols, new Uint8Array(pad)]);
    const map = await loadStringLiteralsForApp(elfApp(file), lines);
    assert.deepEqual([...map], expected, 'file size ' + file.size);
  }
});

test('REG-ELF-DISPLAY-STRINGS: a one-character string and a Player initializer in the same image', async () => {
  const file = displayElf();
  const d = new DataView(file.buffer);
  // Linked images can combine a mergeable byte-string pool and aligned
  // object initializers in .rodata. Include both in the same section.
  d.setBigUint64(0x188, 0x32n, true); // SHF_ALLOC | SHF_MERGE | SHF_STRINGS
  d.setBigUint64(0x1b8, 1n, true);
  file.set(new TextEncoder().encode('7\0A\0message\0'), 0x333);
  const lines = ['puts((void*)unk_733);', 'puts((void*)unk_735);', 'v = global_760;'];
  for (const pad of [0, 1024 * 1024]) {
    const map = await loadStringLiteralsForApp(elfApp(new Blob([file, new Uint8Array(pad)])), lines);
    assert.deepEqual([...map], [[0x733n, '7'], [0x735n, 'A']]);
    const stringAt = stringLookup(map);
    assert.match(explainDecompiledLine(lines[0], { stringAt }).en, /"7"/);
    assert.doesNotMatch(explainDecompiledLine(lines[2], { stringAt }).en, /string|"d"/);
    assert.match(idaStyleText('void f(void) {\n    ' + lines[0] + '\n}', { stringAt }).code, /unk_733\);.*\/\/ "7"/);
  }
});

test('REG-ELF-DISPLAY-STRINGS: unmarked one-byte data requires an adjacent string run', async () => {
  const file = displayElf();
  file.set(new TextEncoder().encode('7\0section\0'), 0x333);
  file.set([55, 0, 0, 0, 3, 0, 0, 0], 0x360);
  file.set([65, 0], 0x379);
  const lines = ['puts((void*)unk_733);', 'v1 = global_760;', 'v2 = global_779;'];
  for (const pad of [0, 1024 * 1024]) {
    const map = await loadStringLiteralsForApp(elfApp(new Blob([file, new Uint8Array(pad)])), lines);
    assert.deepEqual([...map], [[0x733n, '7']]);
  }
});

for (const marked of [false, true]) {
  const layout = marked ? 'packed fields' : 'adjacent numeric words';
  for (const pad of [0, 1024 * 1024]) {
    test(`REG-ELF-DISPLAY-STRINGS: ${layout} are not one-byte strings (${pad ? 'sparse' : 'contiguous'})`, async () => {
      const file = displayElf();
      const d = new DataView(file.buffer);
      if (marked) {
        d.setBigUint64(0x188, 0x32n, true);
        d.setBigUint64(0x1b8, 1n, true);
        file.copyWithin(0x361, 0x360, 0x368);
      } else {
        file.set([100, 0, 65, 66, 67, 68, 0, 0], 0x360);
      }
      const id = marked ? '761' : '760';
      file.set(new TextEncoder().encode('7\0section\0'), 0x333);
      const lines = [
        'return *(uint32_t*)unk_' + id + ';', 'v2 = *(_QWORD *)&global_' + id + ';',
        '*(unsigned short*)0x' + id + ' = value;', 'x = ((uint64_t*)unk_' + id + ')[0];',
        'puts((uint32_t*)unk_' + id + ');', 'puts(*(const char**)unk_' + id + ');',
        'puts((void*)unk_' + id + ' + 1);', 'x = global_' + id + ';',
      ];
      const good = 'puts((const char *)&global_733);';
      const app = elfApp(new Blob([file, new Uint8Array(pad)]));
      for (const bad of lines) {
        const map = await loadStringLiteralsForApp(app, [good, bad]);
        assert.deepEqual([...map], [[0x733n, '7']], bad);
        assert.doesNotMatch(explainDecompiledLine(bad, { stringAt: stringLookup(map) })?.en ?? '', /string|"d"/, bad);
      }
      // Even a known string address can appear as an integer load. A
      // shared address map must not leak an annotation into that use.
      const mixed = await loadStringLiteralsForApp(app, [good, 'x = *(uint32_t*)unk_733;']);
      assert.equal(mixed.has(0x733n), false);
    });
  }
}

for (const pad of [0, 1024 * 1024]) {
  test(`REG-ELF-DISPLAY-STRINGS: emitted return call and its declaration retain a one-byte note (${pad ? 'sparse' : 'contiguous'})`, async () => {
    const file = displayElf();
    file.set(new TextEncoder().encode('7\0section\0'), 0x333);
    const code = callWithAddress(file, 0x733);
    const lines = code.split('\n');
    const returned = lines.find(line => line.includes('return puts('));
    assert.match(returned, /return puts\(\(void\*\)unk_733\);/);
    assert.match(code, /extern unsigned char unk_733\[\];/);
    const app = elfApp(new Blob([file, new Uint8Array(pad)]));
    for (const input of [[returned], lines]) {
      const map = await loadStringLiteralsForApp(app, input);
      assert.deepEqual([...map], [[0x733n, '7']]);
      const stringAt = stringLookup(map);
      assert.match(explainDecompiledLine(returned, { stringAt }).en, /"7"/);
      assert.match(idaStyleText(code, { stringAt }).code, /unk_733\);.*\/\/ "7"/);
    }
  });

  test(`REG-ELF-DISPLAY-STRINGS: repeated string arguments tolerate scalar result wrappers (${pad ? 'sparse' : 'contiguous'})`, async () => {
    const file = displayElf();
    file.set(new TextEncoder().encode('7\0section\0'), 0x333);
    const app = elfApp(new Blob([file, new Uint8Array(pad)]));
    const decl = 'extern unsigned char unk_733[];';
    const lines = [
      'puts((void*)unk_733);', 'fputs((const char *)&global_733, stderr);',
      'uint32_t x = (uint32_t)puts((const char *)unk_733);',
      'v1 = ((int32_t)strlen((const char *)unk_733));', 'return (int)puts(((void*)unk_733));',
      'return strcmp(a1, (const char *)&global_733) == 0;', 'puts((char *)0x733);',
    ];
    const legacy = 'extern uint8 global_733[]; /* hex: named global address 0x733 */';
    for (const input of [...lines.map(line => [line]), [decl, lines[0]], [legacy, lines[1]],
      ['extern uint64 global_733;', lines[0]], lines.slice(0, 2), [decl, ...lines]]) {
      const map = await loadStringLiteralsForApp(app, input);
      assert.deepEqual([...map], [[0x733n, '7']], input.join('\n'));
    }
    for (const bad of [decl, 'x = *(uint32_t*)unk_733;', 'return puts((void*)unk_733 + 1);',
      'return myputs((void*)unk_733);', 'return puts((void*)unk_733[0]);', 'puts((char*)*(uint32_t*)unk_733);']) {
      const input = bad === decl ? [decl] : [decl, ...lines, bad];
      assert.equal((await loadStringLiteralsForApp(app, input)).size, 0, bad);
    }
  });
}

for (const pad of [0, 1024 * 1024]) {
  for (const [kind, invalid] of [
    ['qualified calls', [
      'return ops->puts(0x733);', 'return ops.puts(0x733);', 'return ns::puts(0x733);',
      'v1 = ops -> /* member */ puts(0x733);', 'return ::puts(0x733);',
      'return (ops->puts)(0x733);', 'return (*puts)(0x733);', 'return (puts)(0x733);',
    ]],
    ['commas in subscripts', [
      'return snprintf(buffers[i++, j], 0x733, "%s", text);',
      'return snprintf(buffers[i++, j], 0x733, fmt, text);',
      'return snprintf(get_buf(i, j), 0x733, fmt, text);',
      'return snprintf(buf /* , */, 0x733, fmt, text);',
      'return snprintf(",", 0x733, fmt, text);',
    ]],
    ['commas in initializers', [
      'return snprintf((char [64]){1, 2}, 0x733, "%s", text);',
      'return snprintf((struct pair){1, 2}, 0x733, fmt, text);',
    ]],
  ]) {
    test(`REG-ELF-DISPLAY-STRINGS: reject ambiguous one-byte evidence from ${kind} (${pad ? 'sparse' : 'contiguous'})`, async () => {
      const file = displayElf();
      file.set(new TextEncoder().encode('7\0section\0'), 0x333);
      const app = elfApp(new Blob([file, new Uint8Array(pad)]));
      const direct = 'return snprintf(buf, n, (const char *)unk_733, text);';
      assert.deepEqual([...await loadStringLiteralsForApp(app, [direct])], [[0x733n, '7']]);
      for (const line of invalid) {
        for (const input of [[line], [direct, line]]) {
          const map = await loadStringLiteralsForApp(app, input);
          assert.equal(map.has(0x733n), false, line);
          assert.doesNotMatch(explainDecompiledLine(line, { stringAt: stringLookup(map) })?.en ?? '', /"7"/, line);
        }
      }
    });
  }
}

// REG-OBJC-VOID-IMP: an unused _cmd and a call with unknown stack inputs
// turned v16@0:8 into an integer function with three parameters. Keep the
// call, actual memory reads, byte store and their source locations.
test('verified Objective-C method metadata reaches the WASM display signature only', async () => {
  const name = '-[Controller didLoad]';
  const method = { imp: BASE, selector: 'didLoad', types: 'v16@0:8', raw: { name, implementationProven: true } };
  const entries = [method];
  const model = arm64Model([
    { mn: 'sub', ops: 'sp, sp, #48', word: 0xd100c3ff },
    { mn: 'stp', ops: 'x20, x19, [sp, #16]', word: 0xa9014ff4 },
    { mn: 'stp', ops: 'x29, x30, [sp, #32]', word: 0xa9027bfd },
    { mn: 'add', ops: 'x29, sp, #32', word: 0x910083fd },
    { mn: 'mov', ops: 'x19, x0', word: 0xaa0003f3 },
    { mn: 'adrp', ops: 'x8, #0x1025d0000', word: 0x90000088 },
    { mn: 'ldr', ops: 'x8, [x8, #0x708]', word: 0xf9438508 },
    { mn: 'stp', ops: 'x0, x8, [sp]', word: 0xa90023e0 },
    { mn: 'adrp', ops: 'x8, #0x1025d0000', word: 0x90000088 },
    { mn: 'ldr', ops: 'x1, [x8, #0x578]', word: 0xf942bd01 },
    { mn: 'mov', ops: 'x0, sp', word: 0x910003e0 },
    { mn: 'bl', ops: '#0x1025c012c', word: 0x94000040 },
    { mn: 'adrp', ops: 'x8, #0x1025d0000', word: 0x90000088 },
    { mn: 'ldrsw', ops: 'x8, [x8, #0xef4]', word: 0xb98ef508 },
    { mn: 'strb', ops: 'wzr, [x19, x8]', word: 0x38286a7f },
    { mn: 'ldp', ops: 'x29, x30, [sp, #32]', word: 0xa9427bfd },
    { mn: 'ldp', ops: 'x20, x19, [sp, #16]', word: 0xa9414ff4 },
    { mn: 'add', ops: 'sp, sp, #48', word: 0x9100c3ff },
    { mn: 'ret', word: 0xd65f03c0 },
  ]);
  const decompiler = { engine: 'wasm', name, pseudocode: 'int cached(void);' };
  const app = {
    store: { get: k => k === 'architecture' ? 'arm64' : null },
    symbols: { nameAt: addr => addr === BASE ? name : null, gen: 1 },
    objcRuntime: { methodsByIMP: new Map([[String(BASE), entries]]) },
    backend: { gen: 1, binaryId: 'bin_sha256_' + 'a'.repeat(64), formatId: 'macho' },
    async analyzeFunction() { return { model, startAddress: BASE, decompiler, completeness: { complete: true } }; },
  };
  const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
  const snapshot = await api.snapshot();
  const view = async (opts = {}) => (await api.decompile(snapshot, BASE, { globalDataDisplay: true, ...opts })).value;
  const shown = await view();
  const sig = 'void __Controller_didLoad_(id self, SEL _cmd)';
  assert.equal(shown.lines?.find(l => l.kind === 'sig')?.text, sig);
  assert.equal(shown.wasmAccelerated, true);
  assert.ok(shown.pseudocode.includes(sig));
  assert.doesNotMatch(shown.pseudocode, /\breturn\s+[^;]|\ba[123]\b/);
  assert.match(shown.pseudocode, /sub_1025C012C\(v\d+, \*\(uint64_t\*\)unk_1025D0578/);
  assert.match(shown.pseudocode, /self.*unk_1025D0EF4.*= 0;/);
  assert.ok(idaStyleText(shown.pseudocode).code.includes(sig));
  assert.equal((await view({ globalDataDisplay: false })).pseudocode, decompiler.pseudocode);
  assert.equal((await view({ objcSyntax: 'c' })).pseudocode.includes(sig), false);
  assert.ok(shown.lossReasons.includes('unknown-call-arguments'));
  for (const invalid of [[method, method], [{...method, types: 'q16@0:8'}],
    [{...method, raw: {...method.raw, name: '-[Other didLoad]'}}],
    [{...method, raw: {...method.raw, implementationProven: false}}], [{...method, imp: BASE + 4n}]]) {
    entries.splice(0, entries.length, ...invalid);
    assert.equal((await view()).pseudocode.includes(sig), false);
  }
  entries.splice(0, entries.length, method);
  app.notes = { vars: new Map([[`${BASE}:a1`, 'controller']]) };
  assert.equal((await view()).pseudocode.includes(sig), false);
  delete app.notes;
  assert.equal((await view()).pseudocode, shown.pseudocode);
});
