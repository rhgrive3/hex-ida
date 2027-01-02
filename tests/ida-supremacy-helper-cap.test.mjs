import test from 'node:test';
import assert from 'node:assert/strict';
import { postprocessWasmGeneralC } from '../js/core/hex-engine-bridge.js';
import { liftReexecutableText } from '../js/decompiler/ida-style.js';
import { decompile } from '../js/decompile.js';

/**
 * Build a minimal valid 64-bit little-endian ELF buffer containing a `.text`
 * section at vaddr `textAddr` with raw ARM64 instruction words, plus an
 * optional `.symtab` / `.strtab` mapping function addresses to sizes and names.
 */
function buildMinimalArm64Elf({ textAddr = 0x1000n, textWords, symbols = [] }) {
  const textOffset = 0x100;
  const textSize = textWords.length * 4;
  // Build .strtab
  const strChunks = [0];
  const symNameOffsets = [];
  for (const sym of symbols) {
    symNameOffsets.push(strChunks.length);
    for (let i = 0; i < sym.name.length; i += 1) strChunks.push(sym.name.charCodeAt(i));
    strChunks.push(0);
  }
  const strtabOffset = (textOffset + textSize + 15) & ~15;
  const strtabBytes = Uint8Array.from(strChunks);

  // Build .symtab (null entry + symbols, 24 bytes each)
  const symtabOffset = (strtabOffset + strtabBytes.length + 15) & ~15;
  const symCount = 1 + symbols.length;
  const symtabSize = symCount * 24;

  // Build .shstrtab
  const shNames = ['', '.text', '.strtab', '.symtab', '.shstrtab'];
  const shNameOffsets = [];
  const shstrChunks = [];
  for (const name of shNames) {
    shNameOffsets.push(shstrChunks.length);
    for (let i = 0; i < name.length; i += 1) shstrChunks.push(name.charCodeAt(i));
    shstrChunks.push(0);
  }
  const shstrOffset = (symtabOffset + symtabSize + 15) & ~15;
  const shstrBytes = Uint8Array.from(shstrChunks);

  // Section header table (5 entries * 64 bytes)
  const shoff = (shstrOffset + shstrBytes.length + 15) & ~15;
  const totalSize = shoff + 5 * 64;
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);

  // ELF64 header
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46; // \x7fELF
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  dv.setUint16(16, 3, true); // ET_DYN
  dv.setUint16(18, 183, true); // EM_AARCH64
  dv.setUint32(20, 1, true);
  dv.setBigUint64(40, BigInt(shoff), true); // e_shoff
  dv.setUint16(52, 64, true); // e_ehsize
  dv.setUint16(58, 64, true); // e_shentsize
  dv.setUint16(60, 5, true);  // e_shnum
  dv.setUint16(62, 4, true);  // e_shstrndx

  // Write .text words
  for (let i = 0; i < textWords.length; i += 1) {
    dv.setUint32(textOffset + i * 4, textWords[i] >>> 0, true);
  }
  // Write .strtab
  buf.set(strtabBytes, strtabOffset);
  // Write .symtab
  for (let i = 0; i < symbols.length; i += 1) {
    const sym = symbols[i];
    const p = symtabOffset + (i + 1) * 24;
    const bind = sym.global ? 1 : 0; // STB_GLOBAL : STB_LOCAL
    dv.setUint32(p, symNameOffsets[i], true);
    buf[p + 4] = (bind << 4) | 2; // STT_FUNC
    dv.setUint16(p + 6, 1, true); // .text shndx
    dv.setBigUint64(p + 8, BigInt(sym.addr), true);
    dv.setBigUint64(p + 16, BigInt(sym.size), true);
  }
  // Write .shstrtab
  buf.set(shstrBytes, shstrOffset);

  const writeSh = (idx, nameOff, type, flags, addr, offset, size, link, entsize) => {
    const p = shoff + idx * 64;
    dv.setUint32(p, nameOff, true);
    dv.setUint32(p + 4, type, true);
    dv.setBigUint64(p + 8, BigInt(flags), true);
    dv.setBigUint64(p + 16, BigInt(addr), true);
    dv.setBigUint64(p + 24, BigInt(offset), true);
    dv.setBigUint64(p + 32, BigInt(size), true);
    dv.setUint32(p + 40, link, true);
    dv.setBigUint64(p + 56, BigInt(entsize), true);
  };
  writeSh(0, shNameOffsets[0], 0, 0n, 0n, 0, 0, 0, 0);
  writeSh(1, shNameOffsets[1], 1, 0x6n, textAddr, textOffset, textSize, 0, 0); // .text SHT_PROGBITS AX
  writeSh(2, shNameOffsets[2], 3, 0n, 0n, strtabOffset, strtabBytes.length, 0, 0); // .strtab
  writeSh(3, shNameOffsets[3], 2, 0n, 0n, symtabOffset, symtabSize, 2, 24); // .symtab
  writeSh(4, shNameOffsets[4], 3, 0n, 0n, shstrOffset, shstrBytes.length, 0, 0); // .shstrtab

  return buf;
}

test('postprocessWasmGeneralC: inlines small static helper (<= 64 insns) and caps huge helper (> 64 insns) to extern', () => {
  // Layout in .text @ 0x1000:
  //   0x1000: small_helper (2 insns): add x0, x0, #1; ret
  //   0x1008: huge_helper (80 insns): 79x (add x0, x0, #1) + ret
  const ADD_X0_X0_1 = 0x91000400;
  const RET = 0xd65f03c0;
  const smallWords = [ADD_X0_X0_1, RET];
  const hugeWords = [...Array(79).fill(ADD_X0_X0_1), RET];
  const textWords = [...smallWords, ...hugeWords];
  const smallAddr = 0x1000n;
  const hugeAddr = 0x1008n;

  const fileBytes = buildMinimalArm64Elf({
    textAddr: 0x1000n,
    textWords,
    symbols: [
      { name: 'small_helper', addr: smallAddr, size: smallWords.length * 4, global: false },
      { name: 'huge_helper', addr: hugeAddr, size: hugeWords.length * 4, global: false },
    ],
  });
  const symbolFor = (addr) => {
    if (addr === hugeAddr) return 'huge_helper';
    return null;
  };

  const callerC = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_1000 (__HEX_ANY_ARGS);',
    'uint64 sub_1008 (__HEX_ANY_ARGS);',
    'uint64 caller_fn(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    x0 = sub_1000(/* arguments unknown */);',
    '    x0 = sub_1008(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(callerC, {
    baseAddr: 0x2000n,
    fileBytes,
    symbolFor,
    allowHelperInlining: true,
  });

  // Small helper should still be inlined as static sub_1000
  assert.match(res.text, /^static int64_t sub_1000\(uint64_t a1\)\n\{\n    return a1 \+ 1;\n\}/m, 'small helper should be inlined');
  assert.match(res.text, /x0 = \(uint64\)sub_1000\(x0\);\n    x0 = huge_helper\(x0\);/);
  assert.doesNotMatch(res.text, /^static\s+\S+\s+huge_helper\(/m);
  // Huge helper (> 64 insns) must NOT be inlined; should emit clean extern prototype instead
  assert.doesNotMatch(res.text, /^static\s+\S+\s+sub_1008\(/m, 'huge helper must not be inlined');
  assert.match(res.text, /^extern\s+uint64\s+huge_helper\(uint64\);$/m, 'huge helper should get extern prototype');
  assert.doesNotMatch(res.text, /arguments unknown/, 'all calls must be resolved');
  assert.equal(res.hasUnprovenCallArgs, false, 'capped helper arg-reg scan keeps call proven');

  // Calling a second time on the same fileBytes should hit the per-binary memoization cache cleanly
  const res2 = postprocessWasmGeneralC(callerC, {
    baseAddr: 0x2100n,
    fileBytes,
    symbolFor,
    allowHelperInlining: true,
  });
  assert.equal(res2.text, res.text, 'memoized second caller must produce identical output');
});

test('applyFunctionPrototypeToC: targets LAST (main) function when static helpers precede it', () => {
  const inputC = [
    'typedef __UINT64_TYPE__ uint64;',
    'static uint64 sub_1000(uint64 a1)',
    '{',
    '    return a1 + 1;',
    '}',
    '',
    'uint64 target_fn(uint64 a1, uint64 a2)',
    '{',
    '    return sub_1000(a1) + a2;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(inputC, {
    functionPrototype: {
      name: 'target_fn',
      returnType: 'int',
      params: [
        { name: 'left', type: 'int' },
        { name: 'right', type: 'int' },
      ],
    },
  });

  assert.match(res.text, /^static uint64 sub_1000\(uint64 a1\)$/m, 'prepended static helper must remain untouched');
  assert.match(res.text, /^int target_fn\(int left, int right\)$/m, 'main target function must receive prototype');
  assert.match(res.text, /return sub_1000\(left\) \+ right;/, 'main body params must be renamed');
});

test('applyFunctionPrototypeToC: supports K&R single-line `{` headers and ignores unnamed void(void) placeholder', () => {
  const knrShort = [
    'typedef __INT32_TYPE__ int32;',
    'typedef __UINT64_TYPE__ uint64;',
    'int32 process_short(uint64 a1, uint64 a2) {',
    '  return a2 + a1;',
    '}',
  ].join('\n');

  const resShort = postprocessWasmGeneralC(knrShort, {
    functionPrototype: {
      name: 'process_short',
      returnType: 'short',
      params: [
        { name: 'a', type: 'short' },
        { name: 'b', type: 'short' },
      ],
    },
  });
  assert.match(resShort.text, /^short process_short\(short a, short b\) \{$/m);
  assert.match(resShort.text, /return b \+ a;/);

  // Incomplete DWARF concrete DIE `{ name: null, params: [], returnType: 'void' }` must not clobber `int32`
  const knrConst = [
    'typedef __INT32_TYPE__ int32;',
    'int32 call_memcpy(void) {',
    '  return 90;',
    '}',
  ].join('\n');
  const resConst = postprocessWasmGeneralC(knrConst, {
    functionPrototype: {
      name: null,
      returnType: 'void',
      params: [],
    },
  });
  assert.match(resConst.text, /^int32 call_memcpy\(void\) \{$/m);
  assert.match(resConst.text, /return 90;/);
});

test('decompile: preserves SXTH in IR v2 and lifts typed K&R functions without uint64 xN declarations', () => {
  // ARM64: add w0, w1, w0; sxth w0, w0; ret
  const insns = [
    { address: 0x7ecn, word: 0x0b000020, mnemonic: 'add', opStr: 'w0, w1, w0' },
    { address: 0x7f0n, word: 0x13003c00, mnemonic: 'sxth', opStr: 'w0, w0' },
    { address: 0x7f4n, word: 0xd65f03c0, mnemonic: 'ret', opStr: '' },
  ];
  const model = {
    architecture: 'arm64',
    name: 'process_short',
    address: 0x7ecn,
    instructions: insns,
    functionPrototype: {
      name: 'process_short',
      returnType: 'short',
      params: [
        { name: 'a', type: 'short' },
        { name: 'b', type: 'short' },
      ],
    },
  };
  const out = decompile(model);
  assert.ok(out && typeof out.pseudocode === 'string');
  // #9903: IR v2 bypasses legacy prototype substitution. An unverified
  // model annotation cannot change the native ABI or discard the SXTH.
  assert.equal(out.engine, 'wasm');
  // #10314: Display's signed carrier interpretation is inferred from SXTH,
  // not the unverified short prototype. WS-1 deep-audit-wasm-10swarm keeps
  // the exact uint32_t Recompile signature and checks 65,536 raw observations.
  assert.match(out.pseudocode, /^int32_t process_short\(uint64_t a1, uint64_t a2\)\n\{\n    return \(int16_t\)\(a2 \+ a1\);/m);
  const typed = decompile(model, { functionPrototype: model.functionPrototype });
  assert.match(typed.pseudocode, /^short process_short\(uint64_t a1, uint64_t a2\)\n\{\n    return \(int16_t\)\(a2 \+ a1\);/m);

  const legacy = postprocessWasmGeneralC('int32 process_short(uint64 a1, uint64 a2) {\n  return a2 + a1;\n}', {
    functionPrototype: model.functionPrototype,
  });
  const { code } = liftReexecutableText(legacy.text);
  assert.match(code, /^short process_short\(short a, short b\)\n\{/m, 'K&R header should be lifted to Allman style with DWARF short prototype');
  assert.match(code, /return b \+ a;/);
  assert.doesNotMatch(code, /int32 process_short/);
  assert.doesNotMatch(out.pseudocode, /int32 process_short/, 'stale int32 signature must be replaced');
});

test('automatic helper expansion cannot reuse a manual display plan from a previous engine', async () => {
  const { getHexEngineExports, resetHexEngineForTest } = await import('../js/core/hex-engine-wasm.js');
  const fileBytes = buildMinimalArm64Elf({ textWords: [0x91000400, 0xd65f03c0] });
  const caller = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 sub_1000 (__HEX_ANY_ARGS);',
    'uint64 caller_fn(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    x0 = sub_1000(/* arguments unknown */);',
    '    return x0;',
    '}',
  ].join('\n');
  const opts = { fileBytes, baseAddr: 0x2000n };
  const Native = WebAssembly.Instance;
  resetHexEngineForTest();
  try {
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return { exports: { ...ex, hex_ida_cleanup(...a) {
        return a[4] === 24 ? -1 : ex.hex_ida_cleanup(...a);
      } } };
    };
    assert.ok(getHexEngineExports());
    const definition = /^static\s+\S+\s+sub_1000\(/m;
    assert.match(postprocessWasmGeneralC(caller, opts).text, definition);
    assert.doesNotMatch(postprocessWasmGeneralC(caller, { ...opts, autoWasm: true }).text, definition);
    assert.match(postprocessWasmGeneralC(caller, opts).text, definition);
  } finally {
    WebAssembly.Instance = Native;
    resetHexEngineForTest();
  }
});
