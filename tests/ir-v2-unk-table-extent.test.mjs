import test from 'node:test';
import assert from 'node:assert/strict';
import { decompile } from '../js/decompile.js';
import { buildSemanticModel } from '../js/blocks.js';
import { materializeIrV2UnkGlobals } from '../js/core/hex-engine-bridge.js';

/*
 * PR #10300: these regressions originated in standalone reproductions
 * without a tracker issue. Keep their REG identifiers stable across ports.
 * REG-UNK-TABLE-EXTENT: executable C carries a copy of the constants it reads.
 * `static const unsigned long tab[64]; return tab[i & 63];` copied 16 bytes of
 * the 512-byte table, since only the constant before the index was counted.
 */
const PAGE = 0x2000n, START = 0x1800n, END = 0x2c00n; // the section straddles a page
const value = (address) => Number((address * 7n + (address >> 8n)) & 0xffn) || 1;
const readBytes = (address, length) => Uint8Array.from({ length }, (_, i) => value(BigInt(address) + BigInt(i)));
const options = { sections: [{ name: '.rodata', address: START, size: END - START }], readBytes };
const engines = [['interactive WASM', { _engine: 'wasm' }], ['wasm', { autoWasm: true }]];

// The bytes that generated C sees at `name + offset`.
function copied(text, name) {
  const alias = new RegExp(`#define ${name} \\((\\w+) \\+ (\\d+)\\)`).exec(text);
  const array = new RegExp(`\\b${alias?.[1] ?? name}\\[(\\d+)\\] = \\{([^}]*)\\}`).exec(text);
  assert.ok(array, text.slice(0, 400));
  const bytes = array[2].split(',').map(Number), base = Number(alias?.[2] ?? 0);
  assert.equal(bytes.length, Number(array[1]));
  return (offset) => bytes[base + offset];
}
function assertWholeSection(statement, extra) {
  const source = `#include <stdint.h>\nextern unsigned char unk_2000[];\nuint64_t f(uint64_t a1, uint64_t a2)\n{\n    ${statement}\n}`;
  const out = materializeIrV2UnkGlobals(source, { ...options, ...extra });
  assert.equal(out.unresolvedUnkCount, 0, statement);
  const at = copied(out.text, 'unk_2000');
  for (let a = START; a < END; a += 1n) assert.equal(at(Number(a - PAGE)), value(a), `${statement} at ${a}`);
}

for (const [name, engine] of engines) {
  test(`REG-UNK-TABLE-EXTENT: ${name} copies every byte an unbounded use can reach`, () => {
    for (const statement of [
      'return *(uint64_t *)((uint64_t)unk_2000 + 2064 + ((a1 & 63) << 3));', // index after
      'return *(uint64_t *)(4 * a1 + ((uint64_t)unk_2000 + 1024));', // index before
      'return *(uint32_t *)((uint64_t)unk_2000 + 16 - (a1 << 2));', // below the page
      'void *v1 = (void *)((uint64_t)unk_2000 + 1024); return *((uint64_t *)v1 + a1);', // stored
      'return *((uint8_t *)(a1 ? (void *)((uint64_t)unk_2000 + 1024) : (void *)a2) + a2);', // selected
      'return (uint64_t)((uint64_t)unk_2000 + 1024);', // returned
      'return sub_1(a1, (void *)((uint64_t)unk_2000 + 1024));', // passed
      'return (uint64_t)&((uint32_t *)unk_2000)[3];', // address of an element
      'return ((uint32_t *)unk_2000)[a1];',
      'return (uint64_t)&*(uint32_t *)((uint64_t)unk_2000 + 24);',
    ]) assertWholeSection(statement, engine);
  });

  test(`REG-UNK-TABLE-EXTENT: ${name} does not take a printable prefix and a NUL for a string`, () => {
    const table = [...'abc\0defgh'].map((c) => c.charCodeAt(0));
    const bytes = (address, length) => readBytes(address, length).map((b, i) => table[Number(BigInt(address) - PAGE) + i - 1024] ?? b);
    const out = materializeIrV2UnkGlobals('extern unsigned char unk_2000[];\nuint8_t *f(void) { return (void *)((uint64_t)unk_2000 + 1024); }', { ...options, ...engine, readBytes: bytes });
    const at = copied(out.text, 'unk_2000');
    assert.deepEqual(table.map((_, i) => at(1024 + i)), table);
  });

  test(`REG-UNK-TABLE-EXTENT: ${name} copies the whole width of a constant read`, () => {
    for (const [statement, end] of [
      ['return *(uint32_t *)((uint64_t)unk_2000 + 24);', 28],
      ['return ((uint64_t *)unk_2000)[40];', 328],
      // REG-OWORD-STRIDE: 32 elements precede the 16-byte read.
      ['return ((_OWORD *)unk_2000)[32];', 528],
      ['return *((_OWORD *)unk_2000 + 32);', 528],
      ['return ((unsigned __int128 *)unk_2000)[32];', 528],
      ['return ((signed __int128 *)unk_2000)[32];', 528],
      ['return *((uint16_t *)unk_2000 + 300);', 602],
      ['return *(uint8_t *)unk_2000;', 1],
      ['v1 = *(unsigned __int128 *)((uint64_t)unk_2000 + 200);', 216],
      ['return a1 & *(uint32_t *)((uint64_t)unk_2000 + 24 + 8); /* unk_2000 */', 36],
      ['return *(_DWORD *)((uint64_t)unk_2000 + 60);', 64],
    ]) {
      const source = `extern unsigned char unk_2000[];\nuint64_t f(void) { ${statement} }`;
      // A zero first byte once looked like the end of a string.
      const out = materializeIrV2UnkGlobals(source, { ...options, ...engine, readBytes: (a, n) => readBytes(a, n).map((b, i) => (Number(a) + i) % 8 ? b : 0) });
      const at = copied(out.text, 'unk_2000');
      assert.notEqual(at(end - 1), undefined, statement);
      assert.equal(at(Number(END - PAGE) - 1), undefined, `${statement} must stay small`);
    }
  });

  test(`PR #10300: ${name} uses the typed offset for an escaping element address`, () => {
    const sections = [{ address: PAGE, size: 512 }, { address: PAGE + 512n, size: 512 }];
    for (const type of ['_OWORD', 'signed __int128', 'unsigned __int128']) {
      const source = `void *f(void) { return &((${type} *)unk_2000)[32]; }`;
      const out = materializeIrV2UnkGlobals(source, { ...engine, readBytes, sections });
      assert.equal(out.unresolvedUnkCount, 0);
      assert.equal(copied(out.text, 'unk_2000')(1023), value(PAGE + 1023n), type);
    }
  });

  test(`REG-UNK-TABLE-EXTENT: ${name} reaches the section behind the one that holds the page`, () => {
    const source = 'extern unsigned char unk_2000[];\nuint64_t f(uint64_t a1) { return *(uint64_t *)((uint64_t)unk_2000 + 1024 + ((a1 & 63) << 3)); }';
    const sections = [{ address: 0x1000n, size: 0x1400 }, { address: 0x2400n, size: 0x800 }];
    const out = materializeIrV2UnkGlobals(source, { ...engine, readBytes, sections });
    assert.equal(out.unresolvedUnkCount, 0);
    assert.equal(copied(out.text, 'unk_2000')(1024 + 511), value(0x2400n + 511n));
    sections[0].size = 0x1200; // a hole between the sections
    assert.equal(materializeIrV2UnkGlobals(source, { ...engine, readBytes, sections }).unresolvedUnkCount, 1);
  });

  test(`PR #10300: ${name} distinguishes direct unsigned indices from possibly negative expressions`, () => {
    const sections = [{ address: 0x1000n, size: 4096 }, { address: PAGE, size: 256 }];
    for (const [type, expr] of [
      ['uint8_t', '((uint8_t *)unk_2000)[a1]'],
      ['size_t', '*((uint8_t *)unk_2000 + a1)'],
      ['unsigned int', '((uint8_t *)unk_2000)[a1]'],
    ]) {
      const source = `uint8_t f(${type} a1) { return ${expr}; }`;
      const out = materializeIrV2UnkGlobals(source, { ...engine, readBytes, sections });
      assert.equal(out.unresolvedUnkCount, 0, source);
      const at = copied(out.text, 'unk_2000');
      for (let i = 0; i < 256; ++i) assert.equal(at(i), value(PAGE + BigInt(i)));
      assert.equal(at(-1), undefined);
    }
    for (const source of [
      'uint8_t f(int i) { return ((uint8_t *)unk_2000)[i]; }',
      'uint8_t f(uint8_t i) { return ((uint8_t *)unk_2000)[i - 16]; }',
      'uint8_t f(size_t i) { return *((uint8_t *)unk_2000 + (int)i); }',
      'uint8_t f(size_t i) { { int i = -1; return ((uint8_t *)unk_2000)[i]; } }',
    ]) {
      assert.equal(materializeIrV2UnkGlobals(source, { ...engine, readBytes, sections }).unresolvedUnkCount, 1, source);
    }
  });

  test(`PR #10300: ${name} declines unbounded reads into the preceding section`, () => {
    const source = 'uint8_t f(int a1) { return *((uint8_t *)unk_2000 + ((a1 & 15) - 16)); }';
    const sections = [{ address: 0x1000n, size: 4096 }, { address: PAGE, size: 256 }];
    const out = materializeIrV2UnkGlobals(source, { ...engine, readBytes, sections });
    assert.equal(out.unresolvedUnkCount, 1);
    assert.equal(out.text, source);
  });

  test(`REG-UNK-TABLE-EXTENT: ${name} claims nothing when the section is over the 64 KiB limit`, () => {
    const source = 'extern unsigned char unk_2000[];\nvoid *f(void) { return (void *)((uint64_t)unk_2000 + 1024); }';
    for (const sections of [[{ address: PAGE, size: 65537 }], [{ address: PAGE - 0x1000n, size: 65537 }]]) {
      const out = materializeIrV2UnkGlobals(source, { ...engine, readBytes, sections });
      assert.equal(out.unresolvedUnkCount, 1);
      assert.equal(out.text, source);
    }
  });
}

test('REG-UNK-TABLE-EXTENT: live storage is bound by address, whatever the size of its section', () => {
  // BringUpBench gemm -O0: matrices in a 100 KB .bss, far behind its start.
  const file = new Uint8Array(64 + 56), view = new DataView(file.buffer);
  file.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  for (const [at, v] of [[16, 2], [18, 183], [52, 64], [54, 56], [56, 1], [58, 64]]) view.setUint16(at, v, true);
  view.setBigUint64(32, 64n, true);
  view.setUint32(64, 1, true); view.setUint32(68, 6, true); // one writable PT_LOAD, zero filled
  view.setBigUint64(64 + 16, 0x20000n, true); view.setBigUint64(64 + 40, 100000n, true);
  const source = 'extern unsigned char unk_30000[];\ndouble f(uint64_t a1) { return *(double *)((uint64_t)unk_30000 + 568 + ((32ULL * a1) << 3)); }';
  const sections = [{ name: '.bss', address: 0x20000n, size: 100000 }];
  const out = materializeIrV2UnkGlobals(source, { fileBytes: file, linkedImageStorage: true, sections });
  assert.equal(out.unresolvedUnkCount, 0);
  assert.match(out.text, /__hex_live_30000\[\] __asm__\("unk_30000"\)/);
  // PR #10300: even the first page has 100 KB of writable storage after it.
  const indexed = 'extern unsigned char unk_20000[];\ndouble f(uint64_t a1) { return ((double *)unk_20000)[a1]; }';
  for (const [, engine] of engines) {
    const opts = { ...engine, fileBytes: file, linkedImageStorage: true, sections };
    const first = materializeIrV2UnkGlobals(indexed, opts);
    assert.equal(first.unresolvedUnkCount, 0);
    assert.match(first.text, /__hex_live_20000\[\] __asm__\("unk_20000"\)/);
    assert.equal(materializeIrV2UnkGlobals(indexed, { ...opts, linkedImageStorage: false }).unresolvedUnkCount, 1);
    const tls = new Uint8Array(64 + 112);
    tls.set(file);
    const ph = new DataView(tls.buffer);
    ph.setUint16(56, 2, true);
    ph.setUint32(120, 7, true);
    ph.setBigUint64(136, 0x35000n, true);
    ph.setBigUint64(160, 16n, true);
    assert.equal(materializeIrV2UnkGlobals(indexed, { ...opts, fileBytes: tls }).unresolvedUnkCount, 1);
  }
});

test('REG-UNK-TABLE-EXTENT: display keeps the table external, with and without a symbol', () => {
  // and x0,x0,#63; adrp x1,2000; add x1,x1,#0x400; ldr x0,[x1,x0,lsl #3]; ret
  const words = [[0x92401400, 'and', 'x0, x0, #0x3f'], [0xb0000001, 'adrp', 'x1, #0x2000'], [0x91100021, 'add', 'x1, x1, #0x400'],
    [0xf8607820, 'ldr', 'x0, [x1, x0, lsl #3]'], [0xd65f03c0, 'ret', '']];
  const raw = words.map(([word, mn, ops], row) => ({ row, address: 0x1000n + BigInt(4 * row), mn, ops, word }));
  for (const symbolFor of [() => null, (a) => (BigInt(a) === 0x2400n ? 'tab' : null)]) {
    const show = (globalDataDisplay) => {
      const model = buildSemanticModel(raw, { startRow: 0, endRow: 4, addr: 0x1000n, arch: 'arm64', name: 'f',
        rowOfAddress: (a) => raw.find((r) => r.address === BigInt(a))?.row ?? null, addrOfRow: (row) => raw[row]?.address ?? null, symbolFor });
      raw.forEach((r, i) => { model.instructions[i].word = r.word; });
      Object.assign(model, { arch: 'arm64', name: 'f' });
      delete model.blockOfRow;
      return decompile(model, { name: 'f', addr: 0x1000n, arch: 'arm64', ...options, symbolFor, globalDataDisplay });
    };
    const shown = show(true).pseudocode;
    assert.match(shown, symbolFor(0x2400n) ? /extern unsigned char tab\[\];/ : /extern unsigned char unk_2[04]00\[\];/);
    assert.doesNotMatch(shown, /0x[0-9a-f]{2}, 0x/);
    const at = copied(show(false).pseudocode, 'unk_2000');
    for (let i = 0; i < 512; i += 1) assert.equal(at(0x400 + i), value(0x2400n + BigInt(i)));
  }
});

// REG-UNK-Q-EXTENT. AArch64 LDR Q copies 16 bytes even if byte zero
// looks like a terminator. Passing the address to a different helper or
// keeping it for another use still requires the complete backing.
const qHeader = `#include <stdint.h>
#ifndef HEX_A64_Q_COPY
#define HEX_A64_Q_COPY
static inline unsigned __int128 __hex_a64_load_q(const void* p) {
    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;
}
static inline void __hex_a64_store_q(void* p, unsigned __int128 v) {
    __builtin_memcpy(p, &v, 16);
}
#endif
`;
for (const [name, engine] of engines) {
  test(`REG-UNK-Q-EXTENT: ${name} bounds constant Q reads in a large section`, () => {
    const sections = [{ address: PAGE, size: 100000 }];
    const bytes = (a, n) => readBytes(a, n).map((b, i) => i % 16 ? b : 0);
    const run = source => materializeIrV2UnkGlobals(source, { ...engine, readBytes: bytes, sections });
    const load = off => `__hex_a64_load_q((void*)((uint64_t)unk_2000 + ${off}))`;
    const source = qHeader + `extern unsigned char unk_2000[];
unsigned __int128 f(void)
{
    unsigned __int128 v1;
    v1 = ${load(384)};
    return ${load(80)};
}`;
    const out = run(source);
    assert.equal(out.unresolvedUnkCount, 0);
    const at = copied(out.text, 'unk_2000');
    for (const off of [80, 384]) {
      for (let i = 0; i < 16; ++i) assert.equal(at(off + i), i ? value(PAGE + BigInt(off + i)) : 0);
    }
    assert.equal(at(448), undefined);
    // End the mapping at the final byte, then remove exactly that byte.
    for (const size of [400, 399]) {
      const limited = materializeIrV2UnkGlobals(source, { ...engine, readBytes: bytes, sections: [{ address: PAGE, size }] });
      assert.equal(limited.unresolvedUnkCount, size === 400 ? 0 : 1);
      if (size === 400) assert.equal(copied(limited.text, 'unk_2000')(399), value(PAGE + 399n));
      else assert.equal(limited.text, source);
    }
    for (const bad of [
      source.replace('p, 16', 'p, 32'), source.replace(qHeader, ''),
      source.replace('    v1 =', '    consume(unk_2000);\n    v1 ='),
      source.replace('+ 384', '+ 384 + i'), source.replace('+ 384', '+ 65528'),
      source.replace('    v1 =', '    unsigned __int128 (*__hex_a64_load_q)(void*) = other;\n    v1 ='),
      source.replace('#endif', '#endif\n#define __hex_a64_load_q other'),
    ]) {
      const rejected = run(bad);
      assert.equal(rejected.unresolvedUnkCount, 1, bad);
      assert.equal(rejected.text, bad);
    }
  });
}
