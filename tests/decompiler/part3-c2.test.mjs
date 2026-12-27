import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyInsn, decodeRegUsage, INSN_CLASS } from '../../js/analysis/arm64-insn-bits.js';
import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';
import {
  scanArm64EntryArgRegs, inferCallerDefinedArgRegs, parseFormatSpecifiers,
  classifySectionWasm, lookupCallAbiWasm, replaceVoidTailReturn, getWasmCallCount,
  HEX_SEC_CLASS_RODATA,
} from '../../js/core/hex-engine-bridge.js';

const ex = getHexEngineExports({ _engine: 'wasm' });
assert.ok(ex);
function both(run) {
  const prev = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'wasm';
    const before = getWasmCallCount('analysis');
    const result = run();
    assert.equal(getWasmCallCount('analysis'), before + 1);
    globalThis.HEX_ENGINE = 'js';
    assert.deepEqual(run(), result);
    return result;
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
  }
}

function scratch(run) {
  ex.hex_engine_scratch_reset();
  const ptr = ex.hex_engine_scratch_alloc(1024);
  assert.ok(ptr);
  try {
    const buf = Buffer.from(ex.memory.buffer, ptr, 1024);
    run(ptr, buf.fill(0));
  } finally {
    ex.hex_engine_scratch_reset();
  }
}

function scan(words, gp, fp = 0) {
  const code = Buffer.alloc(4 * (words.length + 1));
  [...words, 0xd65f03c0].forEach((w, i) => code.writeUInt32LE(w, i * 4));
  // Counts alone cannot expose a bogus x0 read when x2 is live.
  scratch((ptr, buf) => {
    code.copy(buf);
    assert.equal(ex.hex_scan_arm64_entry_arg_regs(ptr, code.length) >>> 0,
      0x80000000 + (fp << 8) + gp, words.map(w => w.toString(16)).join(' '));
  });
  assert.deepEqual(both(() => scanArm64EntryArgRegs(code)),
    { intCount: 32 - Math.clz32(gp), fpCount: 32 - Math.clz32(fp), isTailThunk: false });
}

test('C2-001 single-source opcodes and conditional compare immediates are not Rm or Rd', () => {
  for (const w of [0xdac00c41, 0x5ac01041, 0xdac00041]) scan([w], 4); // REV, CLZ, RBIT
  scan([0xdac00d01], 0); // REV X1,X8 must also have zero arguments in JS.
  for (const w of [0xfa430820, 0x3a430820]) {
    scan([w], 2); // CCMP/CCMN R1, #3, #0, eq
    scan([w, 0x91000400], 3); // NZCV=0 must not kill x0
  }
  scan([0xfa430020, 0x91000400], 11); // CCMP X1, X3, #0, eq
  scan([0x9ac30821], 10); // UDIV X1, X1, X3
});

test('C2-002 bitfield insertion preserves destination bits', () => {
  for (const w of [0xb3740c40, 0x33010c40]) {
    scan([w], 5); // BFI X0, X2 / BFXIL W0, W2
    scan([0xd2800000, w], 4);
  }
  scan([0xd3410c40], 4); // UBFX
  // Reserved BFM width combinations cannot add X5 as an input.
  for (const w of [0x33200c45, 0xb3010c45, 0x33018c45]) scan([w], 4);
  scan([0x33010c45], 36);
});

test('C2 manual instruction classes and CCMP sources match the native decode cases', () => {
  assert.equal(decodeRegUsage(0xfa430820).gpRead, 2);
  assert.equal(decodeRegUsage(0xfa430020).gpRead, 10);
  for (const w of [0x58000080, 0x1c000080, 0xf8210040, 0xf8e10040]) {
    assert.equal(classifyInsn(w), INSN_CLASS.LOAD);
  }
  assert.equal(classifyInsn(0xf821005f), INSN_CLASS.STORE);
  assert.equal(classifyInsn(0xdac00c41), INSN_CLASS.BITWISE);
  for (const w of [0xd8000080, 0xdc000080, 0x5ac00c00, 0xf8219040]) {
    assert.equal(classifyInsn(w), INSN_CLASS.OTHER);
  }
});

test('C2-003 literal loads kill only their own bank and prefetch only reads its address', () => {
  const readX0 = 0x91000400, readD0 = 0x1e602800;
  for (const w of [0x18000080, 0x58000080, 0x98000080]) scan([w, readX0, readD0], 0, 1);
  for (const w of [0x1c000080, 0x5c000080, 0x9c000080]) scan([w, readX0, readD0], 1);
  scan([0xd8000080, readX0], 1);
  scan([0xf9800040, readX0], 5);
  scan([0xf89ff040, readX0], 5);
  scan([0xf8a36840, readX0], 13);
  for (const w of [0xf8200420, 0xf8a00420, 0xf8bfc020, 0xd9408020]) scan([w, readX0], 2);
  scan([0xd9008020], 3); // STLUR X0,[X1,#8]
  scan([0xf8e10040, readX0], 6); // LDADDAL X1,X0,[X2] reads X1 and writes X0
});

test('#10201 LDR literal and LSE decode agree with both ARM64 entry scanners', () => {
  // Route both banks through a later read so missing destination kills
  // are visible even when the load itself has no register inputs.
  const check = (w, gpRead, gpWrite, fpWrite) => {
    const { gpRead: gp, fpRead: fp, gpWrite: x, fpWrite: d } = decodeRegUsage(w);
    assert.equal(classifyInsn(w), INSN_CLASS.LOAD, w.toString(16));
    assert.deepEqual([gp, fp, x, d], [gpRead, 0, gpWrite, fpWrite], w.toString(16));
    scan([w, 0x91000400, 0x1e602800], gp | (1 & ~x), fp | (1 & ~d));
  };
  for (let size = 0; size < 3; size++) {
    check((0x18000080 | (size << 30)) >>> 0, 0, 1, 0);
    check((0x1c000080 | (size << 30)) >>> 0, 0, 0, 1);
  }
  for (let size = 0; size < 4; size++) {
    for (let ordering = 0; ordering < 4; ordering++) {
      for (let op = 0; op <= 8; op++) {
        const opBits = 0x38200000 | (size << 30) | (ordering << 22) | (op << 12);
        // JS reports the highest input. Rotate X7 through each role so a
        // missing source, base or destination kill changes that count.
        for (const [src, base, dst] of [[7, 2, 0], [1, 7, 0], [1, 2, 7]]) {
          const w = (opBits | (src << 16) | (base << 5) | dst) >>> 0;
          const reads = (1 << src) | (1 << base);
          const usage = decodeRegUsage(w);
          assert.equal(classifyInsn(w), INSN_CLASS.LOAD);
          assert.deepEqual([usage.gpRead, usage.gpWrite], [reads, 1 << dst]);
          scan([w, (0x91000400 | (dst << 5)) >>> 0], reads);
        }
      }
    }
  }
});

function abi(name, expected) {
  const result = both(() => lookupCallAbiWasm(name));
  assert.deepEqual(result && [result.retKind, result.fixedIntArgs, result.fixedFpArgs,
    result.flags, result.formatArgIdx], expected, name);
}

test('C2-004 AAPCS64 complex HFA arguments and first FP return register', () => {
  for (const base of ['ccos', 'cexp', 'clog', 'conj', 'cpow', 'cproj', 'csin', 'csqrt', 'ctan']) {
    for (const suffix of ['', 'f', 'l']) abi(base + suffix, [3, 0, base === 'cpow' ? 4 : 2, 8, -1]);
  }
  for (const name of ['cacos', 'cacosh', 'casin', 'casinh', 'catan', 'catanh', 'ccosh', 'csinh', 'ctanh']) {
    abi(name, [3, 0, 2, 8, -1]);
  }
  abi('calloc', [2, 2, 0, 40, -1]);
});

test('C2-005 printf-like functions and fixed argument counts', () => {
  abi('_asprintf', [2, 2, 0, 11, 1]);
  abi('syslog@GLIBC_2.17', [1, 2, 0, 19, 1]);
  abi('srandom', [1, 1, 0, 16, -1]);
  abi('openlog', [1, 3, 0, 16, -1]);
  abi('vasprintf', [2, 3, 0, 8, -1]);
});

test('C2-006 scanf positional slots, suppression, widths, scansets and status', () => {
  for (const [fmt, kinds, flags] of [
    ['%2$3[a-z] %*d %1$ld %2$s', [5, 5], 8], ['%1$d %1$d', [5], 8],
    ['%3$d', [2, 2, 5], 24], ['%1$d %s', [5], 10], ['%65$d', [], 14],
    ['%12d %*s %%', [5], 0], ['%1$', [], 1], ['%0$d', [], 10],
  ]) {
    scratch((p, buf) => {
      buf.write(fmt);
      const n = ex.hex_parse_format_specifiers(p, fmt.length, 1, p + 64, 64, p + 128, p + 132);
      assert.equal(buf.readUInt32LE(132), flags, fmt);
      assert.equal(buf.readUInt32LE(128), kinds.length);
      assert.equal(n, kinds.length);
      assert.deepEqual([...buf.subarray(64, 64 + n)], kinds);
    });
  }
  assert.deepEqual(both(() => parseFormatSpecifiers('%1$d %1$d', 'scanf', 0)).regs, ['x1']);
});

test('C2-007 ELF data requires SHF_ALLOC', () => {
  for (const [name, flags, expected] of [['.debug_info', 0n, false], ['.comment', 0n, false],
    ['.custom', 2n, true], ['.custom', 3n, false], ['.text', 6n, false]]) {
    assert.equal(Boolean(both(() => classifySectionWasm({ name, type: 1, flags }, true)) & HEX_SEC_CLASS_RODATA), expected);
  }
});

test('C2-008 inline statement boundaries ignore quoted braces, semicolons and comments', () => {
  for (const [line, intCount] of [
    ['x3 = 7; x0 = "{"; foo();', 4],
    [String.raw`x2 = 7; x0 = "\"{; x7 = 9;"; foo();`, 3],
    ["x1 = '{'; /* {; x6 = 1; */ foo();", 2],
    ['x7 = 7; if (b) { x0 = 1; foo();', 1],
    ['x7 = 7; bar("{;"); x0 = 1; foo();', 1],
    ['x7 = 7; bar(); x0 = "{"; foo();', 1],
  ]) {
    assert.deepEqual(both(() => inferCallerDefinedArgRegs([line], 0, 'foo()')),
      { intCount, fpCount: 0, found: true }, line);
  }
});

test('C2-CAND-001 selector stub supplies x1, caller supplies receiver x0', () => {
  for (const prefix of ['', 'imp___stubs__']) {
    abi(prefix + '_objc_msgSend$foo:', [2, 1, 0, 64, -1]);
    abi(prefix + '_objc_msgSend$', null);
    abi(prefix + '_objc_msgSend$foo@GLIBC_2.17', null);
    abi(prefix + '_objc_msgSend', [2, 2, 0, 33, -1]);
  }
});

test('C2-CAND-002 reject unaligned SCC buffers before any writes', () => {
  scratch((p, buf) => {
    const args = [2, p, p + 4, 1, p + 64, 512, p + 8, p + 16, p + 24];
    buf.writeUInt32LE(1, 4);
    const before = Buffer.from(buf);
    for (const idx of [1, 2, 4, 6, 7, 8]) {
      assert.equal(ex.hex_analyze_callgraph_scc_order(...args.map((x, i) => x + Number(i === idx))), 1);
      assert.deepEqual(buf, before);
    }
    assert.equal(ex.hex_analyze_callgraph_scc_order(...args), 0);
    assert.equal(buf.readUInt32LE(24), 2);
  });
});

test('C2-CAND-003 argument class conflicts are independent of edge order', () => {
  scratch((p, buf) => {
    function propagate(seed, a, b) {
      buf.fill(0);
      buf.writeUInt32LE(2, 4); // CSR [0,2]
      for (let i = 0; i < 2; i++) {
        buf.writeUInt32LE(i + 1, 8 + i * 16);
        buf.writeUInt32LE(0xfffffff0, 12 + i * 16); // x0 -> x0
      }
      [seed, a, b].forEach((v, i) => buf.writeUInt16LE(v, 40 + 16 * i + 12));
      assert.equal(ex.hex_propagate_sig_window(1, p, p + 8, 2, p + 40, 3, 0, 0, 0, 4), 0);
      return buf.readUInt16LE(52);
    }
    // Exhaust all defined class codes, including a caller with no original class.
    for (let seed = 0; seed <= 12; seed++) {
      for (let a = 0; a <= 12; a++) {
        for (let b = a + 1; b <= 12; b++) {
          assert.equal(propagate(seed, a, b), propagate(seed, b, a), [seed, a, b].join(','));
        }
      }
    }
    assert.equal(propagate(0, 4, 3), 3);
    assert.equal(propagate(0, 8, 7), 7);
    assert.equal(propagate(3, 8, 8), 3);
    assert.equal(propagate(8, 3, 9), 8);
    assert.equal(propagate(0, 9, 12), 9);
  });
});

test('C2-CAND-004 multiline void tail return and empty replacement tail', () => {
  for (const [src, tail, expected] of [
    ['  return\n    foo();', '', '  bar();'],
    ['  return foo();\n', '', '  bar();\n'],
    ['if (a) return\r\n foo();', 'return;', 'if (a) {\n  bar();\n  return;\n}'],
    ['// return foo();\n  return foo();', 'return;', '// return foo();\n  bar();\n  return;'],
  ]) assert.equal(both(() => replaceVoidTailReturn(src, 'foo()', 'bar()', tail)), expected);
});
