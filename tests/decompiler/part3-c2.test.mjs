// #10201: Run node scripts/build-wasm.mjs before local tests. The bundled WASM may lag this source revision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { callAbi, objcStubAbi } from '../fixtures/call-abi.mjs';
import { classifyInsn, decodeRegUsage, INSN_CLASS } from '../../js/analysis/arm64-insn-bits.js';
import { getHexEngineExports } from '../../js/core/hex-engine-wasm.js';
import {
  scanArm64EntryArgRegs, inferCallerDefinedArgRegs, parseFormatSpecifiers,
  classifySectionWasm, lookupCallAbiWasm, postprocessWasmGeneralC, replaceVoidTailReturn, getWasmCallCount,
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

// The register scans and ABI lookup have no JS implementation. Check every
// fixture against its expected result below and verify disabled mode separately.
function registerScan(run) {
  const prev = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'wasm';
    const before = getWasmCallCount('analysis');
    const result = run();
    assert.equal(getWasmCallCount('analysis'), before + 1);
    globalThis.HEX_ENGINE = 'js';
    assert.equal(run(), null);
    assert.equal(getWasmCallCount('analysis'), before + 1);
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
  assert.deepEqual(registerScan(() => scanArm64EntryArgRegs(code)),
    { intCount: 32 - Math.clz32(gp), fpCount: 32 - Math.clz32(fp), isTailThunk: false });
}

test('C2-001 single-source opcodes and conditional compare immediates are not Rm or Rd', () => {
  for (const w of [0xdac00c41, 0x5ac01041, 0xdac00041]) scan([w], 4); // REV, CLZ, RBIT
  scan([0xdac00d01], 0); // REV X1,X8 must also have zero arguments in the bridge.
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

test('#10201 LDR literal and LSE decode agree with the ARM64 entry scanner', () => {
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

test('REG-AUTH-WB LDRAA/B pre-index and LDAPR post-index update the X0 base', () => {
  for (const w of [0xf8201c01, 0xf8a01c01, 0xd9c00801, 0x99c00801]) {
    assert.equal(decodeRegUsage(w).retWriteKind, 2);
    assert.equal(decodeRegUsage(w & ~1).retWriteKind, 0);
    scan([w], 1);
  }
  assert.equal(decodeRegUsage(0xf8201401).retWriteKind, 0);
});

function abi(name, expected, descriptor = callAbi.get(name)) {
  const result = registerScan(() => lookupCallAbiWasm(name));
  assert.deepEqual(result, expected === null ? null : descriptor, name);
  assert.deepEqual(result && [result.retKind, result.fixedIntArgs, result.fixedFpArgs,
    result.flags, result.formatArgIdx], expected, name);
}

test('C2-004 AAPCS64 complex HFA arguments and first FP return register', () => {
  for (const base of ['ccos', 'cexp', 'clog', 'conj', 'cpow', 'cproj', 'csin', 'csqrt', 'ctan']) {
    for (const suffix of ['', 'f', 'l']) abi(base + suffix, [3, 0, base === 'cpow' ? 4 : 2, 8, -1]);
  }
  for (const name of ['cacos', 'cacosh', 'casin', 'casinh', 'catan', 'catanh', 'ccosh', 'csinh', 'ctanh']) {
    for (const suffix of ['f', 'l']) {
      abi(name + suffix, [3, 0, 2, 8, -1]);
      abi('_' + name + suffix, [3, 0, 2, 8, -1], callAbi.get(name + suffix));
    }
    abi(name, [3, 0, 2, 8, -1]);
  }
  abi('calloc', [2, 2, 0, 40, -1]);
});

test('C2-005 printf-like functions and fixed argument counts', () => {
  abi('_asprintf', [2, 2, 0, 11, 1], callAbi.get('asprintf'));
  abi('syslog@GLIBC_2.17', [1, 2, 0, 19, 1], callAbi.get('syslog'));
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
  const before = getWasmCallCount('analysis');
  assert.deepEqual(parseFormatSpecifiers('%1$d %1$d', 'scanf', 0), {
    regs: ['x1'], args: ['(void *)(uintptr_t)x1'], needUintptr: true,
  });
  assert.equal(getWasmCallCount('analysis'), before + 1);
});

test('C2-007 ELF data requires SHF_ALLOC', () => {
  const prev = globalThis.HEX_ENGINE;
  try {
    for (const mode of ['wasm', 'js', 'auto']) {
      globalThis.HEX_ENGINE = mode;
      for (const [name, flags, expected, mask] of [['.debug_info', 0n, false, 0], ['.comment', 0n, false, 0],
        ['.custom', 2n, true, 2], ['.custom', 3n, false, 4], ['.text', 6n, false, 0]]) {
        const before = getWasmCallCount('analysis');
        const cls = classifySectionWasm({ name, type: 1, flags }, true);
        assert.equal(Boolean(cls & HEX_SEC_CLASS_RODATA), expected, name);
        assert.equal(cls, mask, name);
        assert.equal(getWasmCallCount('analysis'), before + 1, mode);
      }
    }
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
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
    assert.deepEqual(registerScan(() => inferCallerDefinedArgRegs([line], 0, 'foo()')),
      { intCount, fpCount: 0, found: true }, line);
  }
});

test('#10201 raw ABI lookup rejects punctuation before dropping x1', () => {
  for (const [sel, stub] of [['foo—bar', false], ['foo-bar', false], ['🚀:', false],
    ['a\u0301:', true], ['\u0301a:', false], ['𐐀:', true], ['foo:１:', false], ['foo:bar', false], ['foo:2bar:', false],
    ['foo2:', true], ['foo::', true], ['foo', true], ['日本語:', true]]) {
    const symbol = '_objc_msgSend$' + sel;
    const result = registerScan(() => lookupCallAbiWasm(symbol));
    assert.deepEqual(result, stub ? objcStubAbi : null, symbol);
    assert.equal(Boolean(result?.isObjcMsgSendStub), stub, symbol);
    scratch((ptr, buf) => {
      const len = buf.write(symbol);
      assert.equal(ex.hex_lookup_call_abi(ptr, len, ptr + 512), Number(stub), symbol);
      if (stub) assert.equal(buf[512 + 6], 64);
    });
  }
  for (const bytes of [[0xc0, 0xaf], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]]) {
    scratch((ptr, buf) => {
      const n = buf.write('_objc_msgSend$foo');
      buf.set(bytes, n);
      assert.equal(ex.hex_lookup_call_abi(ptr, n + bytes.length, ptr + 512), 0);
    });
  }
});

test('C2-CAND-001 selector stub supplies x1, caller supplies receiver x0', () => {
  for (const prefix of ['', 'imp___stubs__']) {
    abi(prefix + '_objc_msgSend$foo:', [2, 1, 0, 64, -1], objcStubAbi);
    abi(prefix + '_objc_msgSend$', null);
    abi(prefix + '_objc_msgSend$foo@GLIBC_2.17', null);
    abi(prefix + '_objc_msgSend', [2, 2, 0, 33, -1], callAbi.get('objc_msgSend'));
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
  ]) {
    const before = getWasmCallCount('analysis');
    assert.equal(replaceVoidTailReturn(src, 'foo()', 'bar()', tail), expected);
    assert.equal(getWasmCallCount('analysis'), before + 1);
  }
});

test('#10201 C2-CAND-001: selector stubs supply x1 without removing other caller uses', () => {
  const previous = globalThis.HEX_ENGINE;
  try {
    for (const [symbol, stub] of [
      ['imp___stubs___objc_msgSend$foo:', true],
      ['_objc_msgSend$foo:', true],
      ['imp___stubs__objc_msgSendSuper2$foo:', true],
      ['imp___stubs___objc_msgSend', false],
      ['imp___stubs___objc_msgSend$foo@GLIBC_2.17', false],
      ['imp___stubs___objc_msgSend$', false],
      ['imp___stubs___objc_msgSend$foo:bar', false],
      ['imp___stubs___objc_msgSend$foo:2bar:', false],
      ['imp___stubs___objc_msgSend$fo\u00a0o:', false],
      ['imp___stubs___objc_msgSend$日本語:', true],
    ]) {
      const result = registerScan(() => lookupCallAbiWasm(symbol));
      const plain = symbol === 'imp___stubs___objc_msgSend';
      assert.deepEqual(result, stub ? objcStubAbi : plain ? callAbi.get('objc_msgSend') : null, symbol);
      assert.equal(!!result?.isObjcMsgSendStub, stub);
      for (const mode of ['wasm', 'auto']) {
        globalThis.HEX_ENGINE = mode;
        for (const setup of ['x1 = 2;\n  x2 = 3;', 'x2 = x1;', 'x1 += 2;\n  x2 = 3;']) {
          const source = [
            'uint64 f(uint64 a1, uint64 a2)', '{',
            '  x0 = 1;', '  ' + setup,
            '  x0 = sub_100020000(/* arguments unknown */);',
            '  return x0;', '}',
          ].join('\n');
          const { text } = postprocessWasmGeneralC(source, { symbolFor: () => symbol });
          const context = mode + ' ' + symbol + '\n' + text;
          assert.ok(text.includes(stub ? '(x0, x2);' : '(x0, x1, x2);'), context);
          assert.ok(text.includes(stub ? '(uint64, uint64);' : '(uint64, uint64, uint64);'), context);
          assert.match(text, /uint64 x1 = a2;/, context);
        }
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('#10201 multiline comments preserve ordinary call arguments without contributing writes', () => {
  for (const prefix of [
    ['x0 = a1;', '/* notes', 'consume(); x7 = 7;', '*/'],
    ['x0 = a1; /* notes', 'x7 = 7; */ '],
    ['/* notes', ...Array(15).fill('x7 = 7;'), '*/ x0 = a1;'],
  ]) {
    const lines = [...prefix, 'worker_fn();'];
    const actual = registerScan(() => inferCallerDefinedArgRegs(lines, lines.length - 1, 'worker_fn()'));
    assert.deepEqual(actual, { intCount: 1, fpCount: 0, found: true });
  }
});

test('#10201 only completed register writes precede a call, never its own result', () => {
  for (const [prefix, intCount, receiverWritten] of [
    ['x0 = ', 0, false],
    ['x0 = (uint64) ', 0, false],
    ['if (a1)\nx0 = 1; side = 2; ', 0, false],
    ['if (a1)\nx0 = 1; x2 = 2; ', 3, false],
    ['if (a1)\nx2 = 2; x0 = 1; ', 1, true],
    ['x0 = /* result */ ', 0, false],
    ['x0 /* result */ = ', 0, false],
    ['x0 = getObject();\nx2 = 3; x3 = 4;\nx0 = ', 4, true],
    ['x0 = getObject();\nconsume(); x2 = 3; x3 = 4;\nx0 = ', 4, false],
    ['x0 = getObject();\ncallbacks[i](); x2 = 3;\nx0 = ', 3, false],
    ['x0 = getObject();\n(cb)(); x2 = 3;\nx0 = ', 3, false],
    ['x0 = a1; (cb)(); x2 = 3; x0 = ', 3, false],
    ['x0 = a1; callbacks[i](); x2 = 3;\nx0 = ', 3, false],
    ['x0 = getObject();\nx2 = 3; L1:\nx0 = ', 0, false],
    ['x0 = getObject();\nx2 = 3; default:\nx0 = ', 0, false],
    ['x0 = callbacks[i](); x2 = 3;\nx0 = ', 3, true],
    ['x0 = getObject();\nx2 = 3; x3 = a2; // saved\nx0 = ', 4, true],
    ['x0 = a1;\nx2 = 3; x3 = x2 + 1;\nx0 = ', 4, true],
    ['x0 = a1;\nx2 = 3; x3 = consume();\nx0 = ', 0, false],
    ['x0 = a1; /* note\nconsume(); x7 = 7;\n*/ x2 = 3; x0 = ', 3, true],
    ['if (a1) { x0 = a1; } x2 = 3;\nx0 = ', 3, false],
    ['if (a1) { x0 = a1; } x2 = 3; x0 = ', 3, false],
    ['if (a1) {\n  x0 = a1; }\nx0 = ', 0, false],
    ['x2 = ({\n  if (a1) {\n    x0 = a1;\n  }\n  3;\n});\nx0 = ', 0, false],
    ['x2 = ({\n  x0 = a1;\n  ', 1, true],
    ['x2 = ({ x0 = a1; ', 1, true],
    ['x2 = ({ x0 = a1;\n  ', 1, true],
    ['x2 = ({ x0 = a1;\n  x2 = 3; x3 = x2 + 1; ', 4, true],
    ['x2 = ({\n  x0 = a1;\n  consume();\n  ', 0, false],
    ['x2 = ({\n  if (a1) { x0 = a1;\n   ', 1, true],
    ['x2 = ({\n  if (a1) { x0 = a1; } x0 = a2;\n  ', 1, true],
    ['x2 = ({\n  if (a1) goto done;\n  x0 = a1;\n  done: 3;\n});\nx0 = ', 0, false],
    ['x2 = ({\n  if (a1) {\n    x0 = a1;\n  }\n  3;\n});\nx0 = a2; x0 = ', 1, true],
    ['if (a1) { x0 = a1; } x0 = a2;\nx0 = ', 1, true],
    ['if (a1) goto L1;\nx0 = a1;\nL1: x2 = 3; x3 = x2 + 1;\nx0 = ', 4, false],
    ['x0 = a1; L1: x2 = 3; x0 = ', 3, false],
    ['x0 = a1;\ncase 1: x2 = 3;\nx0 = ', 3, false],
    ['x0 = a1;\ndefault: x2 = 3;\nx0 = ', 3, false],
    ['L1: x0 = a1; x2 = 3;\nx0 = ', 3, true],
    ['x0 = a1;\nx2 = a2 ? 1 : 2; x3 = 4;\nx0 = ', 4, true],
    ['x0 =\n  ', 0, false],
    ['x2 = ', 0, false],
    ['d0 = ', 0, false],
    ['x2 = 3; x0 = ', 3, false],
    ['x0 = a1; x0 = ', 1, true],
    ['x0 = a1;\nx2 = 7;\nsizeof(({ consume(); 3; }));\n', 3, true],
    ['x0 = a1; x2 = ({ ({ 3; }); 4; }); ', 3, true],
    ['x0 = a1; x2 = ({ ({ consume(); 3; }); 4; }); ', 3, false],
    ['x2 = ({ ({ consume(); x0 = a1; 3; }); 4; }); ', 3, true],
    ['typedef uint64 Status;\nx0 = a1;\nx1 = 1 + (Status)(a2);\n', 2, true],
    ['/* typedef uint64 Status; */\nx0 = a1;\nx1 = 1 + (Status)(a2);\n', 0, false],
    ['typedef uint64 Status;\n{ int (*Status)(int); x0 = a1; x1 = 1 + (Status)(a2); ', 0, false],
    ['typedef uint64 Status;\n{ int (*const Status)(int) = cb; x0 = a1; x1 = 1 + (Status)(a2); ', 0, false],
    ['typedef uint64 Status;\n{ int (*const (Status))(int) = cb; x0 = a1; x1 = 1 + (Status)(a2); ', 0, false],
    ['typedef uint64 Status;\n{ int ((*const Status))(int) = cb; x0 = a1; x1 = 1 + (Status)(a2); ', 0, false],
    ['typedef uint64 Status;\n{ int (\n*const Status)(int) = cb; x0 = a1; x1 = 1 + (Status)(a2); ', 0, false],
    ['typedef uint64 Status;\nextern void bar(int (\n*const Status)(int)); x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['x0 = a1;\nconsume(\n  a1);\n', 0, false],
    ['x0 = a1;\nextern void bar(int);\n', 1, true],
    ['typedef int Status; typedef int\nStatus; x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Status; '.repeat(2) + 'x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    [Array.from({ length: 31 }, (_, i) => 'typedef int T' + i + '; ').join('') +
      'typedef int Status; '.repeat(2) + 'x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Unused; '.repeat(32) + 'typedef int Status; x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Status; s->\nStatus = 0; x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Status; s. /* field */\nStatus = 0; x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Status; s.Status = 0; x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Status; s-> /* field */ Status = 0; x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Status; tmp = ({ typedef int Status; 3; }); x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef int Status; { Callback Status = cb; tmp = ({ typedef int Status; x0 = a1; x1 = 1 + (Status)(a2); 3; }); ', 2, true],
    ['typedef int (*Callback)(int);\ntypedef int Status;\ntmp = ({ Callback Status = cb; x0 = a1; x1 = 1 + (Status)(a2); 3; });\n', 0, false],
    ['typedef int (*Callback)(int);\ntypedef int Status;\n{ Callback Status = cb; }\nx0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef uint64 Status;\ntmp = ({ int (*const Status)(int) = cb; x0 = a1; x1 = 1 + (Status)(a2); 3; });\n', 0, false],
    ['typedef uint64 Status;\nx0 = a1;\nextern void bar(int (\n*const Status)(int));\n', 1, true],
    ['typedef uint64 Status;\nextern void bar(int (*const (Status))(int)); x0 = a1; x1 = 1 + (Status)(a2); ', 2, true],
    ['typedef uint64 Status;\n{ int (*const volatile Status)(int) = cb; x0 = a1; x1 = 1 + (Status)(a2); ', 0, false],
    ['{ typedef uint64 Status; }\nx0 = a1;\nx1 = 1 + (Status)(a2);\n', 0, false],
    ['typedef uint64 Status;\nx0 = a1;\nx1 = 1 + (Status)(consume());\n', 0, false],
    ['x0 = getObject(); x0 = ', 1, true],
    ['x0 = getObject();\n  x0 = ', 1, true],
    ['x0 = a1; consume(); x0 = ', 0, false],
    ['x0 = a1; if (ready()) ', 0, false],
    ['x0 = getObject(); // prior result\n  x0 = ', 1, true],
  ]) {
    const lines = (prefix + 'foo();').split('\n');
    const actual = registerScan(() => inferCallerDefinedArgRegs(lines, lines.length - 1, 'foo()', true));
    assert.deepEqual(actual, { intCount, fpCount: 0, found: !!intCount, contiguous: true, receiverWritten }, prefix);
  }
});

test('#10201 propagate statement expression writes only on guaranteed paths', () => {
  const previous = globalThis.HEX_ENGINE;
  try {
    for (const [setup, direct] of [
      ['x2 = ({\n  x0 = a1;\n  3;\n});', true],
      ['x2 = /* value */ ({\n  x0 = a1;\n  3;\n});', true],
      ['x0 = a1;\ntmp = ({\n  3;\n});', true],
      // A call clobbers the earlier receiver even when arithmetic follows.
      // The closing }) must not replay that call after a later write.
      ['tmp = ({ x0 = a1; side = consume() + 1; 3; });', false],
      ['tmp = ({\n  x0 = a1;\n  side = 2 * (nested(consume()) + 1);\n  3;\n});', false],
      ['tmp = ({ x0 = a1; side = (consume() + 1) * 2; 3; });', false],
      ['tmp = ({ x0 = a1; side = callbacks[i]() + 1; 3; });', false],
      ['tmp = ({ x0 = a1; side = ((cb))(a1) + 1; 3; });', false],
      ['tmp = ({ x0 = a1; side = (cb)( /* empty */ ) + 1; 3; });', false],
      ['tmp = ({ x0 = a1; side = ((int (*)(int))a1)(1) + 1; 3; });', false],
      ['tmp = ({ x0 = a1; side = consume /* note */ (")") + (a1); 3; });', false],
      ['tmp = ({ x0 = a1; side = consume() + __hex_u32_to_f32(a1); 3; });', false],
      ['tmp = ({ x0 = a1; side = __hex_u32_to_f32(a1) + consume(); 3; });', false],
      ['tmp = ({ x0 = a1; side = __hex_u32_to_f32(consume()); 3; });', false],
      ['tmp = ({ x0 = a1; side = (uint64_t)(consume()) + 1; 3; });', false],
      ['tmp = ({ x0 = a1; side = sizeof(consume()) + 1; 3; });', true],
      // #10201: sizeof an element skips its subscript, sizeof a VLA runs its bound.
      ['int values[8]; x0 = a1; side = sizeof values[consume()] + 1;', true],
      ['x0 = a1; side = sizeof /* note */ values [a[consume()]][nested()] + 1;', true],
      ['x0 = a1; side = sizeof callbacks[i](consume()) + 1;', true],
      ['x0 = a1; side = sizeof state.values[consume()] + 1;', true],
      ['tmp = ({ x0 = a1; side = sizeof (state).values[consume()] + 1; 3; });', true],
      ['x0 = a1; side = sizeof *pointer() + 1;', true],
      ['x0 = a1; side = sizeof * /* ptr */ pointer(consume()) + other();', false],
      ['x0 = a1; side = sizeof **get_ptrs()[consume()];', true],
      ['x0 = a1; side = sizeof (*p).items[consume()] + nested();', false],
      ['x0 = a1; side = sizeof (callbacks[i])(consume()) + 1;', true],
      ['x0 = a1; side = sizeof !consume() + 1;', true],
      ['x0 = a1; side = sizeof state -> data[0].values[consume()] + 1;', true],
      ['x0 = a1; side = sizeof state.values[consume()] + other();', false],
      ['x0 = a1; side = sizeof values[consume()] + nested();', false],
      ['x0 = a1; side = sizeof(values[consume()]) + 1;', true],
      ['x0 = a1; side = sizeof(int[consume()]) + 1;', false],
      ['x0 = a1;\nsizeof(({ consume(); 3; }));', true],
      ['x0 = a1; sizeof(({\n consume();\n 3; }));', true],
      ['x0 = a1; sizeof(({ consume(); 3; })) + other();', false],
      ['x0 = a1; sizeof(({ // body\n consume(); 3; })) + other();', false],
      ['sizeof(({ x0 = a1; 3; }));', false],
      ['x0 = a1; sizeof(int[({ consume(); 3; })]);', false],
      ['x0 = a1; x2 = ({ ({ consume(); 3; }); 4; });', false],
      ['x2 = ({ a1 && ({ x0 = a1; 1; }); 4; });', false],
      ['x0 = a1; side = sizeof(struct Entry[consume()]);', false],
      ['x0 = a1; side = sizeof(union Value[consume()]);', false],
      ['x0 = a1; side = sizeof(enum Kind[consume()]);', false],
      ['x0 = a1; side = sizeof(_Float16[consume()]);', false],
      ['x0 = a1; side = sizeof(uint32_t[2][consume()]) + 1;', false],
      ['x0 = a1; side = sizeof(int[sizeof(consume())]) + 1;', true],
      ['tmp = ({ x0 = a1; side = sizeof(nested(consume())); 3; });', true],
      ['tmp = ({ x0 = a1; side = sizeof /* note */ nested(consume()) + 1; 3; });', true],
      ['tmp = ({ x0 = a1; side = sizeof nested(a1) + consume() + 1; 3; });', false],
      ['tmp = ({ x0 = a1; side = __hex_u32_to_f32(a1) + 1; 3; });', true],
      ['tmp = ({ x0 = a1; side = "consume()"[0] + /* consume() */ 1; 3; });', true],
      ['tmp = ({ x0 = a1; side = (uint64_t)(a1) + 1; 3; });', true],
      ['tmp = ({ x0 = a1; side = (Status)(a1) + 1; 3; });', true],
      ['typedef uint64 Status;\nx0 = a1;\nside = 1 + (Status)(a1);', true],
      ['typedef uint64 Status;\nx0 = a1;\nside = 1 + (cb)(a1);', false],
      ['tmp = ({ x0 = a1; side = (void (* const)(int))(a1) != 0; 3; });', true],
      ['tmp = ({ x0 = a1; side = consume() + 1; x0 = a1; 3; });', true],
      ['tmp = ({ x0 = consume() + 1; 3; });', true],
      ['x0 = a1; side = consume() + 1;', false],
      ['x0 = a1; side = consume() + ({ 3; });', false],
      // #10201: only a size-dependent bound evaluates its calls. A
      // parameter declaration inside a function prototype never does.
      ['x0 = a1; side = sizeof(*((int (*)[consume()])p));', false],
      ['x0 = a1; side = sizeof(*(((int (*)[consume()])p)));', false],
      ['x0 = a1; side = sizeof(int (*[2])[consume()]) + 1;', true],
      ['x0 = a1; side = sizeof(int (*[2])[consume()]) + consume();', false],
      ['x0 = a1; side = (int ((*))(char a[consume()]))a1;', true],
      ['x0 = a1; int (*fp)(char a[consume()]) = a1;', true],
      ['x0 = a1; int ( /* name */ *fp)(char a[consume()]) = a1;', true],
      ['x0 = a1; int (*fp[consume()])(void);', false],
      // #10201: scan evaluated bounds even on pointer-to-array types.
      ...['4', 'sizeof(consume())', 'consume()'].flatMap(bound => [
        [`x0 = a1; int (*p)[${bound}];`, bound !== 'consume()'],
        [`x0 = a1; side = (int (*)[${bound}])a2;`, bound !== 'consume()'],
      ]),
      ['x0 = a1; side = id(*p)[4];', false],
      ['x0 = a1; side = /* note */ id(*p)(a2);', false],
      ['x0 = a1; id (*p)[4];', true],
      ['x0 = a1; side = ops->id(*p);', false],
      ['x0 = a1; side = ops->id(*p)(a2);', false],
      ['x0 = a1; side = ops. /* note */ id(*p)(a2);', false],
      ['x0 = a1; if (a2) (*p) = a3;', true],
      ['x0 = a1; if (consume()) (*p) = a3;', false],
      ['x0 = a1; side = (hex_ret_gp2_t (*)(uint64_t))v22;', true],
      ['x0 = a1; int (*fp)(char a[consume()]) = get_callback();', false],
      ['x0 = a1; side = __alignof__ p[consume()] + 1;', true],
      ['x0 = a1; side = __alignof__ p[consume()] + consume();', false],
      ['x0 = a1; side = __builtin_constant_p(consume()) + 1;', true],
      ['x0 = a1; side = __builtin_constant_p(consume()) + consume();', false],
      ['x0 = a1; side = _Generic(consume(), int: 1, default: 2) + 1;', true],
      ['x0 = a1; side = _Generic(nested(a, consume()), int: 1, default: 2);', true],
      ['x0 = a1; side = _Generic(1, int: consume(), default: 2);', false],
      ['x0 = a1; side = sizeof(_Atomic(int) * const[consume()]);', false],
      ['x0 = a1; side = sizeof(int (*[consume()])(int));', false],
      ['x0 = a1; side = sizeof(int (* const[consume()])(int));', false],
      ['x0 = a1; side = sizeof(int (*[2][consume()])(void));', false],
      ['x0 = a1; side = sizeof(int (*[sizeof(consume())])(void));', true],
      ['x0 = a1; side = sizeof(int (*[2])(char a[consume()]));', true],
      ['x0 = a1; side = sizeof(int (*[consume()])[5]);', false],
      ['x0 = a1; side = sizeof(int (*)[consume()]);', true],
      ['x0 = a1; side = sizeof(*(int (*)[consume()])p);', false],
      ['x0 = a1; side = sizeof((int (*)[consume()])p);', true],
      ['x0 = a1; side = (int (*)(char a[consume()]))a1;', true],
      ['x0 = a1; side = (int (*)(char a[consume()]))consume();', false],
      ['x0 = a1; side = sizeof(_Atomic(int)[consume()]);', false],
      ['x0 = a1; side = sizeof(_Atomic(int)[sizeof(consume())]);', true],
      ['x0 = a1; side = sizeof(_Atomic(unsigned long) *[consume()]);', false],
      ['x0 = a1; side = (int (*)(int (*)(int)))a1;', true],
      ['x0 = a1; side = (int (*)(int (*)(int)))(a1);', true],
      ['x0 = a1; side = (int (*)(int (*)(int)))consume();', false],
      ['x0 = a1; side = ((int (*)(int (*)(int)))a1)(a2);', false],
      ['x0 = a1; side = (_Atomic(int))a1;', true],
      ['x0 = a1; side = (_Atomic(int))(a1);', true],
      ['x0 = a1; side = (_Atomic(int))consume();', false],
      ['x0 = a1; side = ({ 2; }) + consume() + ({ 3; });', false],
      ['x0 = a1; side = consume(({ 2; })) + ({ 3; });', false],
      ['x0 = a1; side = consume()' + ' + ({ 3; })'.repeat(1024) + ';', false],
      ['x0 = a1; side = consume(({\n  3;\n}));', false],
      ['x0 = a1; side = consume(({\n  3;\n})); x0 = a2;', true],
      ['x0 = a1; side = consume(({ 3; }));', false],
      ['x0 = a1; side = consume() + ({ 3; }); x0 = a2;', true],
      ['x0 = a1; consume(), x0 = a2;', true],
      ['consume(),\n  x0 = a2;', true],
      ['(*callback)(a, b), x0 = a2;', true],
      ['if (flag) consume(), x0 = a2;', false],
      ['if (flag)\n  consume(), x0 = a2;', false],
      ['if (flag) consume(),\n  x0 = a2;', false],
      // Only the outer assignment is guaranteed in the middle operand of ?:.
      ['x3 = a1 ? consume(), x0 = a2 : 0;', false],
      ['x3 = a1 ? b ? consume(), x0 = a2 : 2, x0 = a3 : 0;', false],
      ['x3 = a1 ? consume(), x0 = a2 : 0, x0 = a4;', true],
      ['x0 = ({\n  x0 = a1;\n  3;\n}), consume();', false],
      ['x0 = ({\n  x0 = a1;\n  3;\n}), side = 2;', true],
      ['x0 = ({\n  x0 = a1;\n  3;\n}), x0 = getObject();', true],
      ['tmp = ({ 3; }), x0 = getObject(), consume();', false],
      ['tmp = ({ 3; }), x0 = getObject(), consume(a1, a1);', false],
      ['tmp = ({ 3; }), x0 = getObject(a1, a1);', true],
      ['tmp = ({ 3; }), x0 = getObject(), x0 = getObject(a1, a1);', true],
      ['tmp = ({ 3; }), x0 = getObject(), consume(); x0 = a1;', true],
      ['x0 = callbacks[i, j]();', true],
      ['x0 = callbacks[i, j](), consume();', false],
      ['x0 = getObject(), /* note */ x0 = getObject();', true],
      ['tmp = getObject(), x0 = getObject();', true],
      ['if (a1) tmp = getObject(), x0 = getObject();', false],
      ['if (a1)\n  tmp = getObject(), x0 = getObject();', false],
      ['if (a1)\n  x0 = getObject(), x0 = getObject();', false],
      ['if (a1)\n  tmp = getObject(), x0 = getObject(); x0 = a1;', true],
      ['x0 /* result */ = getObject(), x0 = getObject();', true],
      ['tmp /* result */ = getObject(), x0 /* receiver */ = getObject();', true],
      ['tmp = getObject(),\n  tmp = getObject(), x0 = getObject();', true],
      ['tmp = getObject(),\n  x0 = getObject();', true],
      ['if (a1)\n  tmp = getObject(),\n  tmp = getObject(), x0 = getObject();', false],
      ['tmp = getObject(),\n  x0 = getObject(), consume();', false],
      ['tmp = ({ x0 = a1; 1; }), (consume());', false],
      ['tmp = ({ x0 = a1; 1; }), ((consume(a1, a2)));', false],
      ['tmp = ({ x0 = a1; 1; }), (a1);', true],
      ['tmp = ({ x0 = a1; 1; }), (sizeof(a1));', true],
      ['x0 = a1;\n(sizeof(consume()));', true],
      ['x0 = a1;\n(sizeof(nested(consume())) + consume());', false],
      ['x0 = (a1, getObject());', true],
      ['x0 = (a1,\n  getObject());', true],
      ['x0 = (a1,\n  getObject()), consume();', false],
      ['x0 = (a1,\n  getObject());' + '\n// filler'.repeat(15), false],
      ['if (a1)\n  x0 = (a1,\n  getObject());', false],
      ['x0 = a1;\n(__hex_u32_to_f32(x2));', true],
      ['x0 = a1;\n((__hex_u32_to_f32(consume())));', false],
      ['x0 = a1;\n(__hex_u32_to_f32(x2), consume());', false],
      ['x0 /* saved */ = (a1, getObject(a1, a2));', true],
      ['x0 = (a1, getObject()); consume();', false],
      ['tmp = ({ x0 = a1; 1; }), ((uint64_t)(a1));', true],
      ...[
        ['tmp = (a1,', true], ['tmp = (getObject(),', true],
        ['tmp = getObject(a1,', false], ['tmp = (a1) + getObject(a1,', false],
      ].flatMap(([prefix, grouped]) => [
        [prefix + '\n  x0 = getObject());', grouped],
        [prefix + '\n  x0 = getObject(), consume());', false],
        [prefix + '\n  x0 = getObject(a1, a2), consume(a1, a2)); x0 = a1;', true],
      ]),
      ['tmp = getObject(a1,\n  x0 = getObject());', false],
      ['tmp = getObject(nested(a1),\n  x0 = getObject());', false],
      ['tmp = getObject(a1, a1),\n  x0 = getObject();', true],
      ...[12, 13, 14].map(n => ['tmp = ({\n  x0 = a1;\n  3;\n}), consume();' + '\n// filler'.repeat(n), false]),
      ['case 1:\n  x0 = a1;', true],
      ['case 1:\n  x0 = a1;' + '\n  // filler'.repeat(15), true],
      ['L1:\n  x0 = a1;' + '\n  // filler'.repeat(15), true],
      ['if (a1)\nL1:\n  x0 = a1;' + '\n  // filler'.repeat(15), false],
      ['if (a1)\n  x0 = 1; side = 2;', false],
      ['if (a1)\n  x0 = 1;', false],
      ['if (a1)\n  /* guard */\n  x0 = getObject(); side = 2;', false],
      ['if (a1)\nL:\n  x0 = 1; side = 2;', false],
      ['while (a1)\n  x0 = 1; side = 2;', false],
      ['if (a1)\n  side = 2; x0 = 1;', true],
      ['if (a1)\n  x0 = 1; x0 = a1;', true],
      ['x0 = a1;\nif (a1)\n  x0 = 1; side = 2;', true],
      ['if (a1)\nL:\n  x2 = ({ x0 = a1; 3; });', false],
      ['if (a1)\nL:\nM:\n  x2 = ({ x0 = a1; 3; });', false],
      ['if (a1)\n  x2 = ({ x0 = a1; 3; });', false],
      ['if (a1)\n  x0 = ({ if (a1) side = 1; a1; });', false],
      ['if (a1)\n  x0 = ({ 3; });', false],
      ['if (a1)\nL:\n  x0 = ({ 3; });', false],
      ['if (a1)\n /* note */\n  x2 = ({\n  x0 = a1;\n  3;\n});', false],
      ['x2 = a1 && ({\n  x0 = a1;\n  3;\n});', false],
      ['x2 = a1 || ({\n  x0 = a1;\n  3;\n});', false],
      ['x2 = a1 ? ({\n  x0 = a1;\n  3;\n}) : 0;', false],
    ]) {
      const lines = [...setup.split('\n'), 'x0 = sub_10100(/* arguments unknown */);'];
      const written = registerScan(() => inferCallerDefinedArgRegs(lines, lines.length - 1, 'sub_10100(', true)).receiverWritten;
      assert.equal(written, direct, setup);
      for (const mode of ['wasm', 'auto']) {
        globalThis.HEX_ENGINE = mode;
        const out = postprocessWasmGeneralC(['uint64 f(uint64 a1)', '{', ...lines, 'return x0;', '}'].join('\n'),
          { symbolFor: () => 'imp___stubs___objc_msgSend$title' });
        assert.equal(out.hasUnprovenCallArgs, !direct, mode + '\n' + out.text);
        assert.equal(/_title\(x0\)/.test(out.text), direct, out.text);
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('#10201 grouped register writes survive through a selector with arguments', () => {
  const previous = globalThis.HEX_ENGINE;
  try {
    for (const [setup, selector, args] of [
      ['x0 = (a1,\n  x2 = 7);', 'foo:', 'x0, x2'],
      ['x0 = (a1, x2 = 7);', 'foo:', 'x0, x2'],
      ['x0 = (a1,\n  x2 = getObject());', 'foo:', 'x0, x2'],
      ['x0 = (a1,\n  x2 = 7,\n  x3 = 8);', 'foo:bar:', 'x0, x2, x3'],
      ['x0 = (a1, x2 = 7, x3 = 8);', 'foo:bar:', 'x0, x2, x3'],
      ['x0 = (a1,\n  x2 = 7, consume());', 'foo:', null],
      ['x0 = (a1, x2 = 7, consume() + 1);', 'foo:', null],
      ['x0 = (a1, x2 = 7, 1 + consume(a1) * 2);', 'foo:', null],
      ['x0 = (a1, x2 = 7, callbacks[i]() + 1);', 'foo:', null],
      ['x0 = (a1, x2 = 7, (*cb)() + 1);', 'foo:', null],
      ['x0 = (a1, x2 = 7, (cb)() + 1);', 'foo:', null],
      ['x0 = (a1, x2 = 7, (cb)(a1) + 1);', 'foo:', null],
      ['x0 = (a1, x2 = 7, (ops->consume)(a1) + 1);', 'foo:', null],
      ['x0 = (a1, x2 = 7, sizeof(consume()) + 1);', 'foo:', 'x0, x2'],
      ['x0 = (a1, x2 = 7, __hex_u32_to_f32(a1) + 1);', 'foo:', 'x0, x2'],
      ['x0 = (a1, x2 = 7, __hex_u32_to_f32(consume()) + 1);', 'foo:', null],
      ['x0 = (a1, x2 = 7, (uint64_t)(a1) + 1);', 'foo:', 'x0, x2'],
      // Exercise the scalar spellings emitted by CPrinter, including
      // half precision and the size alias, in both enabled modes.
      ...['_Float16', '__fp16', 'float', 'double', 'bool', 'int', 'unsigned int',
        'int8_t', 'int16_t', 'int32_t', 'int64_t', '__int128', 'unsigned __int128',
        'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t', '__SIZE_TYPE__', 'uintptr_t',
        'int128_t', 'uint128_t', '__int128_t', '__uint128_t', 'ptrdiff_t', 'ssize_t',
        'const uint64_t', 'volatile unsigned int', 'const volatile uint64_t', 'uint64_t const',
        'uint64_t * const', 'const Status', 'enum State', '_DWORD', 'BOOL',
      ].map(type => [`x2 = 7;\nx0 = (a1, (${type})(a1) + 1);`, 'foo:', 'x0, x2']),
      ['x2 = 7;\nx0 = (a1, (_Float16)(consume()) + 1);', 'foo:', null],
      ['x2 = 7;\nx0 = (a1, (_Float16_cb)(a1) + 1);', 'foo:', null],
      ['x2 = 7;\nx0 = (a1, (id -> cb)(a1) + 1);', 'foo:', null],
      ['x2 = 7;\nx0 = (a1, (const uint64_t)(consume()) + 1);', 'foo:', null],
      ['x0 = (a1, x2 = consume() + 1);', 'foo:', 'x0, x2'],
      ['x0 = (a1 ? consume(), 1 : 0, x2 = 7);', 'foo:', 'x0, x2'],
      ['x0 = (a1 ? b ? consume(), 1 : 0, 2 : 3, x2 = 7);', 'foo:', 'x0, x2'],
      ['x0 = (a1 ? consume(), x2 = 7 : 0, 3);', 'foo:', null],
      ['consume(), x2 = 7, x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = consume() + 1; x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = consume() + 1, side = 0; x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = a1 ? consume(), 1 : 0; x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = a1 ? b ? consume(), c : 2, 1 : 0, side = 0; x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = consume() + 1,\n side = 0; x0 = a1;', 'foo:', 'x0, x2'],
      ['tmp = 1, x2 = consume() + 1, side = 0, x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = consume() + 1, x3 = 2, side = 0; x0 = a1;', 'foo:bar:', 'x0, x2, x3'],
      ['x2 = consume() + 1, side = later(); x0 = a1;', 'foo:', null],
      ['x2 = consume(a1, a2) + 1, side = data[i, j]; x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = consume() + 1, side = a ? b, c : d; x0 = a1;', 'foo:', 'x0, x2'],
      ['x2 = consume();\nx0 = a1;', 'foo:', 'x0, x2'],
      ['x3 = consume() + 1; x2 = a2; x0 = a1;', 'foo:bar:', 'x0, x2, x3'],
      ['x2 = consume() + 1; other(); x0 = a1;', 'foo:', null],
      ['x0 = (a1, consume() + 1, x2 = 7);', 'foo:', 'x0, x2'],
      ['x0 = (consume(),\n  x2 = 7);', 'foo:', 'x0, x2'],
      ['x0 = (a1,\n  x2 == 7);', 'foo:', null],
      ['x0 = (a1,\n  a1 && (x2 = 7));', 'foo:', null],
      ['x0 = (a1,\n  getObject(a1, x2 = 7));', 'foo:', null],
    ]) {
      const lines = [...setup.split('\n'), 'x0 = sub_10100(/* arguments unknown */);'];
      const info = registerScan(() => inferCallerDefinedArgRegs(lines, lines.length - 1, 'sub_10100(', true));
      assert.equal(info.receiverWritten, true, setup);
      assert.equal(info.intCount, args ? args.split(', ').length + 1 : 1, setup);
      for (const mode of ['wasm', 'auto']) {
        globalThis.HEX_ENGINE = mode;
        const out = postprocessWasmGeneralC(['uint64 f(uint64 a1)', '{', ...lines, 'return x0;', '}'].join('\n'),
          { symbolFor: () => 'imp___stubs___objc_msgSend$' + selector });
        assert.equal(out.hasUnprovenCallArgs, !args, mode + '\n' + out.text);
        if (args) assert.ok(out.text.includes(selector.replaceAll(':', '_') + '(' + args + ')'), out.text);
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('#10201 selector stubs retain forwarded parameter copies and never infer zero receivers', () => {
  const previous = globalThis.HEX_ENGINE;
  try {
    for (const mode of ['wasm', 'auto']) {
      globalThis.HEX_ENGINE = mode;
      const render = (setup, selector = 'foo:', preamble = '') => postprocessWasmGeneralC([
        preamble + 'uint64 f(uint64 a1, uint64 a2, uint64 a3)', '{',
        '  uint64 x0 = a1;', setup,
        '  x0 = sub_100020000(/* arguments unknown */);',
        '  return x0;', '}',
      ].join('\n'), { symbolFor: () => 'imp___stubs___objc_msgSend$' + selector });
      const forwarded = render('  uint64 x2 = a3;');
      assert.match(forwarded.text, /imp___stubs___objc_msgSend_foo_\(x0, x2\);/);
      // #10201: discarding x7() kills the old receiver. Capturing
      // its return is positive evidence, and x7 must still be a function.
      const discarded = render('  x7();\n  x2 = 3; // d7', 'foo:', 'extern uint64 x7(void);\n');
      assert.equal(discarded.hasUnprovenCallArgs, true);
      assert.doesNotMatch(discarded.text, /_foo_\(x0, x2\)|(?:uint64 x7|double d7)\s*=/);
      const called = render('  x0 = x7();\n  x2 = 3; // d7', 'foo:', 'extern uint64 x7(void);\n');
      assert.match(called.text, /imp___stubs___objc_msgSend_foo_\(x0, x2\);/);
      assert.doesNotMatch(called.text, /(?:uint64 x7|double d7)\s*=/);
      for (const prior of ['consume(); // prior call\n', 'consume(); /* prior call */\n', 'consume(")"); /* prior call */']) {
        const stale = render('  x2 = 3;\n  ' + prior + '  x0 = a1;');
        assert.equal(stale.hasUnprovenCallArgs, true, mode + '\n' + stale.text);
        assert.match(stale.text, /imp___stubs___objc_msgSend_foo_\(x0\);/);
      }
      for (const setup of [
        'x0 = a1;\nx2 = ({\n  3;\n});',
        'x0 = ({ a1; }); x2 = ({ 3; });',
        'x0 = ({ Local: a1; }); x2 = 3;',
        'x0 = ({ if (a1) side = 1; a1; }); x2 = 3;',
        'x0 = ({ if (a1) side = 1; a1; });\nx2 = 3;',
        'x0 = ({ Local: a1; });\nx2 = 3;',
        'tmp = ({ x0 = a1; 1; });\nx2 = ({ 3; });',
      ]) {
        const expr = render(setup, 'foo:');
        assert.match(expr.text, /_foo_\(x0, x2\);/, mode + '\n' + expr.text);
      }
      const unknown = render('  uint64 x2 = 0;');
      assert.match(unknown.text, /imp___stubs___objc_msgSend_foo_\(x0\);/);
      assert.equal(unknown.hasUnprovenCallArgs, true);
      const absent = postprocessWasmGeneralC('uint64 f(void)\n{\n  return sub_10100(/* arguments unknown */);\n}',
        { symbolFor: () => 'imp___stubs___objc_msgSend$title' });
      assert.equal(absent.hasUnprovenCallArgs, true);
      assert.doesNotMatch(absent.text, /uint64 x0 = 0/);
      const assigned = postprocessWasmGeneralC('uint64 f(void)\n{\n  x0 = sub_10100(/* arguments unknown */);\n  return x0;\n}',
        { symbolFor: () => 'imp___stubs___objc_msgSend$title' });
      assert.equal(assigned.hasUnprovenCallArgs, true, mode + '\n' + assigned.text);
      assert.doesNotMatch(assigned.text, /uint64 x0 = 0|_title\(x0\)/);
      for (const setup of [
        'if (a1) { x0 = a1; } x2 = 3;',
        'x2 = a1 && ({ x0 = 7; 1; });',
        'x2 = a1 || ({ x0 = 7; 1; });',
        'x2 = a1 ? ({ x0 = 7; 1; }) : 0;',
        'x2 = a1 && ({\n    x0 = 7;\n    1;\n  });',
        'x0 = a1;\n  x2 = ({ consume(); 1; });',
        'x2 = ({\n    if (a1) {\n      x0 = a1;\n    }\n    3;\n  });',
        'if (a1) goto L1;\n  x0 = a1;\n  L1: x2 = 3; x3 = x2 + 1;',
      ]) {
        const branch = postprocessWasmGeneralC([
          'uint64 f(uint64 a1)', '{', '  ' + setup,
          '  x0 = sub_10100(/* arguments unknown */);', '  return x0;', '}',
        ].join('\n'), { symbolFor: () => 'imp___stubs___objc_msgSend$title' });
        assert.equal(branch.hasUnprovenCallArgs, true, mode + '\n' + branch.text);
        assert.doesNotMatch(branch.text, /_title\(x0\)/);
      }
      const inside = postprocessWasmGeneralC([
        'uint64 f(uint64 a1)', '{', '  x2 = ({', '    x0 = a1;',
        '    sub_10100(/* arguments unknown */);', '    3;', '  });', '  return x2;', '}',
      ].join('\n'), { symbolFor: () => 'imp___stubs___objc_msgSend$title' });
      assert.equal(inside.hasUnprovenCallArgs, false, mode + '\n' + inside.text);
      assert.match(inside.text, /_title\(x0\)/);
      const mixed = render('  d0 = 1.5;\n  x2 = 3;', 'setRatio:count:');
      assert.equal(mixed.hasUnprovenCallArgs, true);
      assert.doesNotMatch(mixed.text, /\(x0, x2, d0\)/);
      const title = render('  x1 = 2;\n  x2 = 3;', 'title');
      assert.match(title.text, /imp___stubs___objc_msgSend_title\(x0\);/);
      assert.match(title.text, /uint64 x1 = a2;/);
      assert.match(title.text, /uint64 x2 = a3;/);
      assert.equal(render('  x2 = 3;', 'foo:bar:').hasUnprovenCallArgs, true);
      const gap = render('  x3 = 4;', 'foo:bar:');
      assert.equal(gap.hasUnprovenCallArgs, true);
      assert.doesNotMatch(gap.text, /x2 = 0|\(x0, x2, x3\)/);
      const repeated = render('  x2 = 3;\n  x0 = sub_100020000(/* arguments unknown */);');
      assert.equal(repeated.hasUnprovenCallArgs, true);
      assert.doesNotMatch(repeated.text, /\(x0, x2\)/);
      assert.equal(render('  x2 = 3;\n  x0 = sub_100020000(/* arguments unknown */);\n  x2 = 5;').hasUnprovenCallArgs, false);
      assert.equal(render('  x2 = 3;\n  x3 = 4;', 'foo:bar:').hasUnprovenCallArgs, false);
    }
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('REG-MSVC-NAMED-ARG the unified engine distinguishes class names from type depth', () => {
  const decode = sym => {
    const bytes = new TextEncoder().encode(sym);
    const input = ex.hex_demangle_in_buf_ptr(), output = ex.hex_demangle_out_buf_ptr();
    const length = ex.hex_demangle_out_len_ptr();
    new Uint8Array(ex.memory.buffer, input, bytes.length).set(bytes);
    const status = ex.hex_demangle_symbol(input, bytes.length, output, ex.hex_demangle_out_buf_cap(), length);
    const size = new DataView(ex.memory.buffer).getUint32(length, true);
    return { status, text: new TextDecoder().decode(new Uint8Array(ex.memory.buffer, output, size)) };
  };
  const name = 'P'.repeat(160);
  assert.deepEqual(decode('?f@@YAXV' + name + '@@@Z'), {status:0, text:'void __cdecl f(class ' + name + ')'});
  assert.equal(decode('?f@@YAXU' + name + '@@' + 'PA'.repeat(33) + 'H@Z').status, 3); // HEX_ERR_RESOURCE_LIMIT
});
