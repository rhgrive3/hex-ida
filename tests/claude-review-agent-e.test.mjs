import test from 'node:test';
import { requireCCompilers } from '../tools/ci/c-compilers.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseDebugInfo, extractFunctionPrototypes } from '../js/analysis/debug/dwarf.js';
import assert from 'node:assert/strict';

import { analysisFromBinaryImage } from '../js/platform/analysis-result.js';
import { SymbolIndex } from '../js/symbols.js';
import { decompile } from '../js/decompile.js';
import { postprocessWasmGeneralC, wasmDecompileArm64Function } from '../js/core/hex-engine-bridge.js';

// ---------------------------------------------------------------------------
// Minimal DWARF4 builder for unit tests
// ---------------------------------------------------------------------------
function u16le(v) { return [v & 0xff, (v >> 8) & 0xff]; }
function u32le(v) { return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff]; }
function u64le(v) {
  const b = BigInt(v);
  const out = [];
  for (let i = 0; i < 8; i += 1) out.push(Number((b >> BigInt(i * 8)) & 0xffn));
  return out;
}
function cstr(s) { return [...Buffer.from(s, 'utf8'), 0]; }

function buildMinimalDwarf4({ fnAddr = 0x1000n, fnName = 'identity_int', retTypeName = 'int', paramName = 'x', paramTypeName = 'int', location = null } = {}) {
  const witnessed = location !== null;
  // Abbrev table:
  // 1: DW_TAG_compile_unit (0x11), has_children=1, DW_AT_language
  // 2: DW_TAG_base_type (0x24), has_children=0, DW_AT_name (0x03, string 0x08), DW_AT_byte_size (0x0b, data1 0x0b), DW_AT_encoding (0x3e, data1 0x0b)
  // 3: DW_TAG_subprogram (0x2e), has_children=1, DW_AT_name (0x03, string 0x08), DW_AT_low_pc (0x11, addr 0x01), DW_AT_type (0x49, ref4 0x13)
  // 4: DW_TAG_formal_parameter (0x05), has_children=0, DW_AT_name (0x03, string 0x08), DW_AT_type (0x49, ref4 0x13)
  const debug_abbrev = new Uint8Array([
    1, 0x11, 1, ...(witnessed ? [0x13, 0x05] : []), 0, 0,
    2, 0x24, 0, 0x03, 0x08, 0x0b, 0x0b, 0x3e, 0x0b, 0, 0,
    3, 0x2e, 1, 0x03, 0x08, 0x11, 0x01, 0x49, 0x13, ...(witnessed ? [0x12, 0x0b, 0x27, 0x19] : []), 0, 0, // high_pc, prototyped
    4, 0x05, 0, 0x03, 0x08, 0x49, 0x13, ...(witnessed ? [0x02, 0x18] : []), 0, 0, // location (exprloc)
    0,
  ]);

  // Build CU body (header is 11 bytes: unit_length(4) + version(2) + abbrev_off(4) + addr_size(1))
  const body = [];
  // DIE 1: compile_unit (offset 11)
  body.push(1);
  if (witnessed) body.push(...u16le(2)); // DW_LANG_C
  // DIE 2: ret base_type
  const retTypeOff = 11 + body.length;
  body.push(2, ...cstr(retTypeName), 4, 5); // DW_ATE_signed = 5
  // DIE 3: param base_type (if different)
  let paramTypeOff = retTypeOff;
  if (paramTypeName !== retTypeName) {
    paramTypeOff = 11 + body.length;
    body.push(2, ...cstr(paramTypeName), 4, 5);
  }
  // DIE 4: subprogram
  body.push(3, ...cstr(fnName), ...u64le(fnAddr), ...u32le(retTypeOff));
  if (witnessed) body.push(4); // four-byte PC range
  // Child: formal_parameter
  body.push(4, ...cstr(paramName), ...u32le(paramTypeOff));
  if (witnessed) body.push(1, location);
  // End children of subprogram
  body.push(0);
  // End children of compile_unit
  body.push(0);

  const unitLength = 2 + 4 + 1 + body.length;
  const debug_info = new Uint8Array([
    ...u32le(unitLength),
    ...u16le(4), // DWARF v4
    ...u32le(0), // abbrev offset
    8,           // address size = 8
    ...body,
  ]);

  return { debug_info, debug_abbrev };
}

function makeArm64Model(words, { baseAddr = 0x1000n, name = 'func0', symbolFor = null } = {}) {
  const insns = words.map((w, row) => ({
    row,
    address: baseAddr + BigInt(row * 4),
    size: 4,
    length: 4,
    word: w >>> 0,
    arch: 'arm64',
  }));
  return {
    arch: 'arm64',
    name,
    instructions: insns,
    symbolFor,
  };
}

// ---------------------------------------------------------------------------
// Bug #5: DWARF product connection + SymbolIndex.functionPrototypeAt + ret-only identity
// ---------------------------------------------------------------------------
test('Bug #5: analysisFromBinaryImage extracts DWARF funcPrototypes and SymbolIndex.functionPrototypeAt resolves them', () => {
  const dwarfSections = buildMinimalDwarf4({
    fnAddr: 0x401000n,
    fnName: 'identity_int',
    retTypeName: 'int',
    paramName: 'val',
    paramTypeName: 'int',
  });

  const fakeImage = {
    format: 'elf',
    arch: 'arm64',
    endian: 'little',
    symbols: [{ defined: true, address: 0x401000n, name: 'identity_int', exported: true }],
    exports: [],
    imports: [],
    functions: [{ address: 0x401000n, exactFunctionStart: true, source: 'symtab', confidence: 1 }],
    sections: [],
  };

  const result = analysisFromBinaryImage(fakeImage, { dwarfSections });
  assert.ok(result.funcPrototypes, 'funcPrototypes should be present on analysis result');
  const proto = result.funcPrototypes[String(0x401000n)];
  assert.ok(proto, 'prototype for 0x401000 should be extracted');
  assert.equal(proto.returnType, 'int');
  assert.equal(proto.dwarfRetX0, undefined);
  assert.deepEqual(proto.params, [{ name: 'val', type: 'int' }]);
  assert.equal(proto.signature, 'int identity_int(int val)');

  const symbols = new SymbolIndex(result);
  assert.deepEqual(symbols.functionPrototypeAt(0x401000n), proto);
  assert.deepEqual(symbols.functionPrototypeAt('0x401000'), proto);
  assert.deepEqual(symbols.functionPrototypeAt(Number(0x401000n)), proto);
  assert.equal(symbols.functionPrototypeAt(0x402000n), null);
});

test('Bug #5: Mach-O __DWARF in-memory sections are parsed by analysisFromBinaryImage', () => {
  const { debug_info, debug_abbrev } = buildMinimalDwarf4({
    fnAddr: 0x100004000n,
    fnName: 'pass_through',
    retTypeName: 'long',
    paramName: 'ptr',
    paramTypeName: 'long',
  });
  const fakeMacho = {
    format: 'macho',
    arch: 'arm64',
    endian: 'little',
    symbols: [],
    exports: [],
    imports: [],
    functions: [{ address: 0x100004000n, exactFunctionStart: true, source: 'function-starts', confidence: 1 }],
    sections: [
      { segment: '__DWARF', name: '__debug_info', bytes: debug_info },
      { segment: '__DWARF', name: '__debug_abbrev', bytes: debug_abbrev },
    ],
  };
  const result = analysisFromBinaryImage(fakeMacho);
  const symbols = new SymbolIndex(result);
  const proto = symbols.functionPrototypeAt(0x100004000n);
  assert.ok(proto);
  assert.equal(proto.returnType, 'long');
  assert.equal(proto.params[0].name, 'ptr');
});

// REG-DWARF-ARM64-RET-X0 (#10195). A name and type alone do not locate
// the result. Require an actual DWARF location and exact range on this RET.
test('Bug #5: only a witnessed DWARF X0 argument restores a RET identity via WASM', () => {
  const name = 'identity_fn', addr = 0x1000n;
  const model = makeArm64Model([0xd65f03c0], { baseAddr: addr, name });
  const prototypeAt = location => extractFunctionPrototypes(parseDebugInfo(
    buildMinimalDwarf4({ fnName: name, fnAddr: addr, location }), undefined, { endian: 'little' },
  ))[String(addr)];
  const proto = prototypeAt(0x50); // DW_OP_reg0
  assert.equal(proto.signature, 'int identity_fn(int x)');
  assert.deepEqual(proto.dwarfRetX0, { address: String(addr), type: 'int', paramName: 'x' });
  const run = functionPrototype => decompile(model, { addr, name, functionPrototype, autoWasm: true });
  const withProto = run(proto);
  assert.equal(withProto.wasmAccelerated, true);
  assert.match(withProto.pseudocode, /int identity_fn\(int32_t x\)\s*\{\s*return x;\s*\}/);
  const other = prototypeAt(0x51); // DW_OP_reg1
  assert.equal(other.signature, proto.signature);
  assert.equal(other.dwarfRetX0, undefined);
  assert.doesNotMatch(run(other).pseudocode, /return x;/);
  const stripped = run(null);
  assert.equal(stripped.wasmAccelerated, true);
  assert.match(stripped.pseudocode, /void identity_fn\(uint64_t a1\)\s*\{\s*\}/);
});

// WO-1 E17 (#9903, #10195). IR v2 owns its text. Exercise the legacy
// formatter separately on its input dialect, never on IR v2 output.
function legacyAdd(name) {
  return `typedef __UINT64_TYPE__ uint64;\nuint64 ${name}(uint64 a1, uint64 a2)\n{\n    return (a1 + a2) + 1;\n}\n`;
}

function assertCompilesClean(code, label) {
  const res = spawnSync('cc', ['-x', 'c', '-fsyntax-only', '-Wall', '-Werror', '-'], {
    input: code, encoding: 'utf8',
  });
  assert.equal(res.status, 0, `${label} failed cc -Wall -Werror:\n${res.stderr}\n--- CODE ---\n${code}`);
}

function checkPrototype(request, legacyInput) {
  const native = wasmDecompileArm64Function(request);
  assert.equal(native?.emitterId, 1);
  assert.equal(native.partial, false);
  assert.ok(native.pseudocode.includes(request.funcName + '('));
  const stripped = wasmDecompileArm64Function({ ...request, functionPrototype: null });
  assert.equal(native.pseudocode, stripped.pseudocode, 'no legacy type inference on IR v2');
  assertCompilesClean(native.pseudocode, request.funcName);
  if (request.words.length === 1) {
    assert.match(native.pseudocode, /void \w+\(uint64_t a1\)\s*\{\s*return;\s*\}/);
  } else {
    assert.match(native.pseudocode, /uint32_t \w+\(uint64_t a1, uint64_t a2\)\s*\{\s*return \(uint32_t\)a1 \+ \(uint32_t\)a2 \+ 1;\s*\}/);
  }
  return postprocessWasmGeneralC(legacyInput, { emitterId: 0, functionPrototype: request.functionPrototype }).text;
}

// ---------------------------------------------------------------------------
// Bug #7: ObjC 3 C++ patterns + general ObjC allowGeneralObjcWasm + OBJC_IVAR resolution
// ---------------------------------------------------------------------------
test('Bug #7: IR v2 ObjC display binds receiver, selector and the exact ivar address', () => {
  const resConst = wasmDecompileArm64Function({
    words: [
      0xD10043FF, // sub sp, sp, #16
      0xF90007E0, // str x0, [sp, #8]
      0xF90003E1, // str x1, [sp]
      0x52800028, // mov w8, #1
      0x2A0803E0, // mov w0, w8
      0x910043FF, // add sp, sp, #16
      0xD65F03C0, // ret
    ],
    baseAddr: 0x100004000n,
    funcName: '-[MyView isEnabled]',
    allowGeneralObjcWasm: true,
    globalDataDisplay: true,
  });
  assert.equal(resConst?.emitterId, 1);
  assert.match(resConst.pseudocode, /uint32_t -\[MyView isEnabled\]\(uint64_t self, uint64_t _cmd\)/);
  assert.match(resConst.pseudocode, /sv_8 = self;\s*sv_16 = _cmd;\s*return 1;/);
  assert.doesNotMatch(resConst.pseudocode, /\b(?:a[12]|var_\w+)\b/);
  assert.doesNotMatch(resConst.pseudocode, /uint64_t (?:self|_cmd);/);

  const ivarAddr = 0x100005010n;
  const symbolFor = (addr) => (BigInt(addr) === ivarAddr ? '_OBJC_IVAR_$_Player._score' : null);
  const resGetter = wasmDecompileArm64Function({
    words: [
      0xD10043FF, // sub sp, sp, #16
      0xF90007E0, // str x0, [sp, #8]
      0xF90003E1, // str x1, [sp]
      0xF94007E8, // ldr x8, [sp, #8]
      0xB0000009, // adrp x9, +1 page (0x100005000)
      0xB9801129, // ldrsw x9, [x9, #0x10]
      0x8B090108, // add x8, x8, x9
      0xB9400100, // ldr w0, [x8]
      0x910043FF, // add sp, sp, #16
      0xD65F03C0, // ret
    ],
    baseAddr: 0x100004000n,
    funcName: '-[Player score]',
    symbolFor,
    allowGeneralObjcWasm: true,
    globalDataDisplay: true,
  });
  assert.equal(resGetter?.emitterId, 1);
  // #10308: unlike the constant method, the getter uses the receiver
  // as an address. There is no source prototype in this fixture. Both
  // 64-bit views preserve X0; a pointer must be converted, not truncated.
  const signature = resGetter.pseudocode.match(/uint32_t -\[Player score\]\((uint64_t|void\*) self, uint64_t _cmd\)/);
  assert.ok(signature);
  const receiverIsPointer = signature[1] === 'void*';
  const originalSlot = 'extern unsigned char _OBJC_IVAR___Player__score[];';
  assert.ok(resGetter.pseudocode.includes(originalSlot));
  const getterBody = resGetter.pseudocode.slice(resGetter.pseudocode.indexOf(signature[0]) + signature[0].length);
  assert.match(getterBody, receiverIsPointer ? /sv_8 = \(uint64_t\)self;\s*sv_16 = _cmd;/ : /sv_8 = self;\s*sv_16 = _cmd;/);
  assert.match(getterBody, /sv_16 = _cmd;\s*return \*\(uint32_t\*\)\(sv_8 \+ \(uint64_t\)\*\(int32_t\*\)_OBJC_IVAR___Player__score\);/);
  assert.doesNotMatch(resGetter.pseudocode, /\b(?:a[12]|unk_\w+|var_\w+)\b/);
  assert.doesNotMatch(resGetter.pseudocode, /uint64_t (?:self|_cmd);/);

  // The display method name is not a C identifier, and the linked ivar
  // symbol denotes an int32_t offset, not storage declared as char[].
  // Adapt only those two display declarations. Execute both emitted
  // bodies verbatim; observe receiver vs selector, both signs of the
  // offset, unchanged caller storage, and all 32 bits of the return.
  const name = 'fixture_score';
  const getter = resGetter.pseudocode.replace(originalSlot,
    '#define _OBJC_IVAR___Player__score ((unsigned char *)(void *)&fixture_offset)')
    .replace('-[Player score]', name);
  assert.ok(getter.endsWith(getterBody));
  const constant = resConst.pseudocode.replace('-[MyView isEnabled]', 'fixture_enabled');
  const program = `#include <stdint.h>
#include <string.h>
static int32_t fixture_offset;
${constant}
${getter}
int main(int argc, char **argv) {
  (void)argv;
  uint32_t values[] = {0xdcbafedc, 7, 0x80000000, 0, 0xffffffff};
  uint32_t selectors[] = {31, 32, 33, 34, 35}, before[5], saved[5];
  memcpy(before, values, sizeof before); memcpy(saved, selectors, sizeof saved);
  const int32_t offsets[] = {-8, -4, 0, 4, 8};
  const uint64_t cmd = (uint64_t)(uintptr_t)&selectors[2];
  for (unsigned i = 0; i < 5; ++i) {
    fixture_offset = offsets[i];
    if (fixture_enabled((uint64_t)(uintptr_t)&values[2], cmd) != 1u) return 1;
    uint32_t got = ${name}(${receiverIsPointer ? '&values[2]' : '(uint64_t)(uintptr_t)&values[2]'}, cmd);
    if (got != (before[i] ^ (argc > 1 ? 1u : 0u))) return 2;
    if (fixture_offset != offsets[i] || memcmp(before, values, sizeof values) ||
        memcmp(saved, selectors, sizeof selectors)) return 3;
  }
  return 0;
}`;
  const dir = mkdtempSync(join(process.env.HEX_NATIVE_TEST_WORK_DIR || tmpdir(), 'hex-objc-score-'));
  try {
    const exe = join(dir, 'check');
    for (const compiler of requireCCompilers()) {
      const cc = spawnSync(compiler, ['-std=c11', '-O2', '-Wall', '-Werror', '-Wno-unused-but-set-variable',
        '-x', 'c', '-', '-o', exe], { input: program, encoding: 'utf8' });
      assert.equal(cc.status, 0, compiler + ': ' + (cc.error?.message || cc.stderr));
      const run = args => spawnSync(exe, args, { timeout: 5000 }).status;
      assert.equal(run([]), 0, compiler);
      assert.equal(run(['flip-expected-bit']), 2, compiler + ': wrong return bit must be detected');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Default (without allowGeneralObjcWasm) on non-fast-pattern ObjC method still falls back (differential parity)
  const defaultGeneral = wasmDecompileArm64Function({
    words: [0x0b010000, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: '-[MyClass doThing:]',
  });
  assert.equal(defaultGeneral, null, 'default ObjC general method must still fall back for parity');
});

// ---------------------------------------------------------------------------
// Decompiler Readability: Magic constant division recovery
// ---------------------------------------------------------------------------
// REG-IR-QUOTIENT (#9903). SSA can retain the full product alongside
// a quotient. Execute the emitted C, including negative operands for which
// zero-extending a W result differs from sign-extending it.
function checkQuotient(result, name, divisor, liveProduct = false) {
  assert.equal(result.emitterId, 1);
  assert.equal(result.partial, false);
  const dir = mkdtempSync(join(tmpdir(), 'hex-quotient-'));
  try {
    const exe = join(dir, 'check');
    const input = `${result.pseudocode}
int main(void) {
  const int32_t cases[] = {INT32_MIN, INT32_MIN+1, -22, -21, -20, -8, -7, -6, -1,
                           0, 1, 6, 7, 8, 20, 21, 22, INT32_MAX-1, INT32_MAX};
  for (unsigned i = 0; i < sizeof(cases)/sizeof(cases[0]); ++i) {
    int32_t x = cases[i];
    uint64_t expected = (uint32_t)(x / ${divisor});
    ${liveProduct ? 'expected += (uint64_t)((int64_t)x * 1431655766);' : ''}
    if ((uint64_t)${name}(x) != expected) return i + 1;
  }
  return 0;
}`;
    const compiled = spawnSync('cc', ['-x', 'c', '-std=c11', '-O2', '-', '-o', exe], { input, encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr);
    const run = spawnSync(exe, [], { timeout: 5000 });
    assert.equal(run.status, 0, `${name} failed case ${run.status}\n${result.pseudocode}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The proven add-x pattern uses the dividend's sign (native regression
// test_ir_expr_naming_native.cpp 3e). Keep executing the original shifted
// quotient sign variant too, which the current matcher does not admit.
function checkDiv7(request) {
  const original = wasmDecompileArm64Function(request);
  assert.match(original.pseudocode, /uint32_t \w+\(int32_t a1\)/);
  checkQuotient(original, request.funcName, 7);
  const words = request.words.slice();
  const sign = words.indexOf(0x0b487d00);
  assert.ok(sign >= 0);
  words[sign] = 0x0b407d00; // add w0, w8, w0, lsr #31
  const folded = wasmDecompileArm64Function({ ...request, words });
  assert.match(folded.pseudocode, /uint32_t \w+\(int32_t a1\)\s*\{\s*return [^;]*\(a1 \/ 7\);/);
  checkQuotient(folded, request.funcName, 7);
}

test('Decompiler readability: signed / 10, overflow-corrected / 7 and unsigned / 10', () => {
  // 1. 32-bit signed x0 / 10:
  // movz w9, #0x6667; movk w9, #0x6666, lsl #16; smull x8, w0, w9; asr x8, x8, #34; add w0, w8, w8, lsr #31; ret
  const sdiv10Words = [
    0x528CCCE9, // movz w9, #0x6667
    0x72ACCCC9, // movk w9, #0x6666, lsl #16
    0x9B297C08, // smull x8, w0, w9
    0x9362FD08, // asr x8, x8, #34
    0x0B487D00, // add w0, w8, w8, lsr #31
    0xD65F03C0, // ret
  ];
  const sdiv10Framed = [
    0xA9BF7BFD, // stp x29, x30, [sp, #-16]!
    0x910003FD, // mov x29, sp
    ...sdiv10Words.slice(0, 5),
    0xA8C17BFD, // ldp x29, x30, [sp], #16
    0xD65F03C0, // ret
  ];
  const resS10 = wasmDecompileArm64Function({
    words: sdiv10Framed,
    baseAddr: 0x2000n,
    funcName: 'div_s32_10',
  });
  assert.ok(resS10, 'sdiv10 should decompile via WASM');
  assert.match(resS10.pseudocode, /uint32_t div_s32_10\(int32_t a1\)\s*\{\s*return [^;]*\(a1 \/ 10\);/, `expected / 10, got:\n${resS10.pseudocode}`);

  // 2. 32-bit unsigned x0 / 10:
  // movz w9, #0xCCCD; movk w9, #0xCCCC, lsl #16; umull x8, w0, w9; lsr x0, x8, #35; ret
  const udiv10Framed = [
    0xA9BF7BFD, // stp x29, x30, [sp, #-16]!
    0x910003FD, // mov x29, sp
    0x529999A9, // movz w9, #0xCCCD
    0x72B99989, // movk w9, #0xCCCC, lsl #16
    0x9BA97C08, // umull x8, w0, w9
    0xD363FD00, // lsr x0, x8, #35
    0xA8C17BFD, // ldp x29, x30, [sp], #16
    0xD65F03C0, // ret
  ];
  const resU10 = wasmDecompileArm64Function({
    words: udiv10Framed,
    baseAddr: 0x2100n,
    funcName: 'div_u32_10',
  });
  assert.ok(resU10, 'udiv10 should decompile via WASM');
  assert.match(resU10.pseudocode, /int64_t div_u32_10\(uint32_t a1\)\s*\{\s*return [^;]*\ba1 \/ 10;/, `expected unsigned / 10, got:\n${resU10.pseudocode}`);

  // 3. 32-bit signed x0 / 7 (overflow-corrected magic 0x92492493):
  // movz w9, #0x2493; movk w9, #0x9249, lsl #16; smull x8, w0, w9; asr x8, x8, #32; add w8, w8, w0; asr w8, w8, #2; add w0, w8, w8, lsr #31
  const sdiv7Framed = [
    0xA9BF7BFD, // stp x29, x30, [sp, #-16]!
    0x910003FD, // mov x29, sp
    0x52849269, // movz w9, #0x2493
    0x72B24929, // movk w9, #0x9249, lsl #16
    0x9B297C08, // smull x8, w0, w9
    0x9360FD08, // asr x8, x8, #32
    0x0B000108, // add w8, w8, w0
    0x13027D08, // asr w8, w8, #2
    0x0B487D00, // add w0, w8, w8, lsr #31
    0xA8C17BFD, // ldp x29, x30, [sp], #16
    0xD65F03C0, // ret
  ];
  checkDiv7({
    words: sdiv7Framed,
    baseAddr: 0x2200n,
    funcName: 'div_s32_7',
  });

  // 4. Negative check: non-magic constant 0x66666666 must NOT simplify to / 10
  const badMagicFramed = [
    0xA9BF7BFD,
    0x910003FD,
    0x528CCCC9, // movz w9, #0x6666 (off by 1!)
    0x72ACCCC9, // movk w9, #0x6666, lsl #16
    0x9B297C08, // smull x8, w0, w9
    0x9362FD08, // asr x8, x8, #34
    0x0B487D00, // add w0, w8, w8, lsr #31
    0xA8C17BFD,
    0xD65F03C0,
  ];
  const resBad = wasmDecompileArm64Function({
    words: badMagicFramed,
    baseAddr: 0x2300n,
    funcName: 'not_div_10',
  });
  assert.ok(resBad);
  assert.equal(resBad.partial, false);
  assert.match(resBad.pseudocode, /\breturn [^;]+;/);
  assert.doesNotMatch(resBad.pseudocode, /\//, 'off-by-1 magic constant must NOT simplify to / 10');
});

test('Bug #7: arm64_32 ObjC getter and setter preserve 32-bit arguments and access the same ivar', () => {
  // 1. IvarGetter (exact 12-word arm64_32-objc pattern)
  const getterWords = [
    0xD10043FF, 0xAA0003E8, 0xB9000FE8, 0xAA0103E8,
    0xB9000BE8, 0xB9400FE8, 0x90000009, 0xB9800129,
    0x8B090108, 0xB9400100, 0x910043FF, 0xD65F03C0,
  ];
  const gRes = wasmDecompileArm64Function({
    words: getterWords,
    baseAddr: 0x20n,
    funcName: '-[Foo count]',
    allowGeneralObjcWasm: true,
    globalDataDisplay: true,
    symbolFor: (a) => (BigInt(a) === 0n ? '_OBJC_IVAR_$_Foo._count' : null),
  });
  assert.equal(gRes?.emitterId, 1);
  assert.match(gRes.pseudocode, /uint32_t -\[Foo count\]\(uint32_t self, uint32_t _cmd\)/);
  assert.match(gRes.pseudocode, /sv_4 = self;\s*sv_8 = _cmd;/);
  assert.match(gRes.pseudocode, /return \*\(uint32_t\*\)\(\(uint64_t\)sv_4 \+ \(uint64_t\)\*\(int32_t\*\)_OBJC_IVAR___Foo__count\);/);
  assert.doesNotMatch(gRes.pseudocode, /\b(?:a[12]|var_\w+|unk_\w+)\b/);

  // 2. IvarSetter (exact 14-word arm64_32-objc pattern)
  const setterWords = [
    0xD10043FF, 0xAA0003E8, 0xB9000FE8, 0xAA0103E8,
    0xB9000BE8, 0xB90007E2, 0xB94007E8, 0xB9400FE9,
    0x9000000A, 0xB980014A, 0x8B0A0129, 0xB9000128,
    0x910043FF, 0xD65F03C0,
  ];
  const sRes = wasmDecompileArm64Function({
    words: setterWords,
    baseAddr: 0x50n,
    funcName: '-[Foo setCount:]',
    allowGeneralObjcWasm: true,
    globalDataDisplay: true,
    symbolFor: (a) => (BigInt(a) === 0n ? '_OBJC_IVAR_$_Foo._count' : null),
  });
  assert.equal(sRes?.emitterId, 1);
  assert.match(sRes.pseudocode, /void __Foo_setCount__\(uint32_t a1, uint32_t a2, uint32_t a3\)/);
  assert.match(sRes.pseudocode, /sv_4 = a1;\s*sv_8 = a2;\s*sv_12 = a3;/);
  assert.match(sRes.pseudocode, /\*\(uint32_t\*\)\(\(uint64_t\)sv_4 \+ \(uint64_t\)\*\(int32_t\*\)_OBJC_IVAR___Foo__count\) = sv_12;/);
  assert.doesNotMatch(sRes.pseudocode, /\b(?:var_\w+|unk_\w+|return)\b/);
  for (const result of [gRes, sRes]) {
    assert.match(result.pseudocode, /extern unsigned char _OBJC_IVAR___Foo__count\[\];/);
    assert.doesNotMatch(result.pseudocode, /uint(?:32|64)_t (?:self|a2);/);
  }
});

test('Bug #7: legacy ObjC formatting declares id and SEL and resolves only known ivars', () => {
  const format = symbolFor => postprocessWasmGeneralC(
    'id method(uint64 a1, uint64 a2, uint64 a3)\n{\n    *(uint32 *)(a1 + global_5010) = a3;\n    return a1;\n}\n',
    { emitterId: 0, emitterKind: 'simple', allowGeneralObjcWasm: true, rawName: '-[Foo setCount:]', symbolFor },
  ).text;
  const setter = format(addr => addr === 0x5010n ? '_OBJC_IVAR_$_Foo._count' : null);
  assert.match(setter, /typedef void \* id;/);
  assert.match(setter, /typedef void \* SEL;/);
  assert.match(setter, /id -\[Foo setCount:\]\(id self, SEL _cmd, uint64 a3\)/);
  assert.match(setter, /OBJC_IVAR_\$_Foo\._count/);
  assert.doesNotMatch(setter, /\ba[12]\b|global_5010/);
  assert.match(format(() => null), /global_5010/);
});

// ---------------------------------------------------------------------------
// Gate 2 R1 Regressions: Bug #5 body param substitution & typedefs, Magic div LSR>32 & live intermediate reg
// ---------------------------------------------------------------------------
test('Bug #5 regression: applyFunctionPrototypeToC rewrites body param names (a1/a2 -> lhs/rhs) and adds missing stdint typedefs', () => {
  // add w0, w0, w1; add w0, w0, #1; ret
  const addOneWords = [0x0B010000, 0x11000400, 0xD65F03C0];
  const res = checkPrototype({
    words: addOneWords,
    baseAddr: 0x1000n,
    funcName: 'add_one',
    functionPrototype: {
      name: 'add_one',
      returnType: 'int',
      params: [
        { name: 'lhs', type: 'int' },
        { name: 'rhs', type: 'int' },
      ],
      signature: 'int add_one(int lhs, int rhs)',
    },
  }, legacyAdd('add_one'));
  assert.match(res, /int add_one\(int lhs, int rhs\)/);
  assert.match(res, /\(lhs \+ rhs\) \+ 1/);
  assert.doesNotMatch(res, /\ba1\b/, `a1 must not remain in body:\n${res}`);
  assert.doesNotMatch(res, /\ba2\b/, `a2 must not remain in body:\n${res}`);

  // Standard-width typedef completion when DWARF prototype uses int32_t / uint64_t
  const resStdint = checkPrototype({
    words: addOneWords,
    baseAddr: 0x1000n,
    funcName: 'add_one_std',
    functionPrototype: {
      name: 'add_one_std',
      returnType: 'int32_t',
      params: [
        { name: 'lhs', type: 'int32_t' },
        { name: 'rhs', type: 'uint64_t' },
      ],
      signature: 'int32_t add_one_std(int32_t lhs, uint64_t rhs)',
    },
  }, legacyAdd('add_one_std'));
  assert.ok(resStdint.includes('typedef __INT32_TYPE__ int32_t;'), `missing int32_t typedef:\n${resStdint}`);
  assert.ok(resStdint.includes('typedef __UINT64_TYPE__ uint64_t;'), `missing uint64_t typedef:\n${resStdint}`);
  assert.match(resStdint, /\(lhs \+ rhs\) \+ 1/);
});

test('Magic div regression: 32-bit signed SMULL + LSR #34 (sh > 32) must NOT fold to / 10', () => {
  // movz w9, #0x6667; movk w9, #0x6666, lsl #16; smull x8, w0, w9; lsr x8, x8, #34; add w0, w8, w8, lsr #31; ret
  const lsr34Framed = [
    0xA9BF7BFD, // stp x29, x30, [sp, #-16]!
    0x910003FD, // mov x29, sp
    0x528CCCE9, // movz w9, #0x6667
    0x72ACCCC9, // movk w9, #0x6666, lsl #16
    0x9B297C08, // smull x8, w0, w9
    0xD362FD08, // lsr x8, x8, #34  (logical shift > 32 breaks signed semantics!)
    0x0B487D00, // add w0, w8, w8, lsr #31
    0xA8C17BFD, // ldp x29, x30, [sp], #16
    0xD65F03C0, // ret
  ];
  const res = wasmDecompileArm64Function({
    words: lsr34Framed,
    baseAddr: 0x2400n,
    funcName: 'sdiv10_bad_lsr34',
  });
  assert.ok(res, 'should decompile via WASM');
  assert.equal(res.partial, false);
  assert.match(res.pseudocode, /\breturn [^;]+;/);
  assert.doesNotMatch(res.pseudocode, /\//, `LSR #34 must NOT simplify to / 10:\n${res.pseudocode}`);
});

test('Magic div regression: live intermediate product x9 survives alongside the folded quotient', () => {
  // movz w8, #0x5556; movk w8, #0x5555, lsl #16 (magic for signed / 3, shift 32)
  // smull x9, w0, w8; asr x10, x9, #32; add w0, w10, w10, lsr #31; add x0, x0, x9; ret
  const liveX9Framed = [
    0xA9BF7BFD, // stp x29, x30, [sp, #-16]!
    0x910003FD, // mov x29, sp
    0x528AAAC8, // movz w8, #0x5556
    0x72AAAAA8, // movk w8, #0x5555, lsl #16
    0x9B287C09, // smull x9, w0, w8
    0x9360FD2A, // asr x10, x9, #32
    0x0B4A7D40, // add w0, w10, w10, lsr #31
    0x8B090000, // add x0, x0, x9  <-- x9 is live!
    0xA8C17BFD, // ldp x29, x30, [sp], #16
    0xD65F03C0, // ret
  ];
  const resLive = wasmDecompileArm64Function({
    words: liveX9Framed,
    baseAddr: 0x2500n,
    funcName: 'sdiv3_live_x9',
  });
  assert.ok(resLive, 'should decompile via WASM');
  assert.match(resLive.pseudocode, /int64_t sdiv3_live_x9\(int32_t a1\)/);
  assert.match(resLive.pseudocode, /(\w+) = \(uint64_t\)a1 \* 0x55555556;\s*return [^;]*\(a1 \/ 3\)\) \+ \(uint64_t\)\1;/);
  checkQuotient(resLive, 'sdiv3_live_x9', 3, true);

  // Without the final add the product must disappear.
  const deadX9Framed = [
    0xA9BF7BFD,
    0x910003FD,
    0x528AAAC8,
    0x72AAAAA8,
    0x9B287C09,
    0x9360FD2A,
    0x0B4A7D40,
    0xA8C17BFD,
    0xD65F03C0,
  ];
  const resDead = wasmDecompileArm64Function({
    words: deadX9Framed,
    baseAddr: 0x2600n,
    funcName: 'sdiv3_dead_x9',
  });
  assert.ok(resDead, 'control sdiv3 should decompile via WASM');
  assert.match(resDead.pseudocode, /uint32_t \w+\(int32_t a1\)\s*\{\s*return [^;]*\(a1 \/ 3\);/, `expected / 3 when x9 is dead:\n${resDead.pseudocode}`);
  assert.doesNotMatch(resDead.pseudocode, /0x55555556/);
  checkQuotient(resDead, 'sdiv3_dead_x9', 3);
});

test('Bug #5 R2 regression: non-void DWARF return type with unknown target falls back to uint64 and unsafe C++ names/types sanitize cleanly', () => {
  // C++ qualified names and non-C DWARF types cannot be copied into a C signature.
  const retOnly = new Uint32Array([0xd65f03c0]); // ret
  const res = checkPrototype({
    words: retOnly,
    baseAddr: 0x3000n,
    funcName: 'sub_3000',
    functionPrototype: {
      name: 'Foo::bar',
      returnType: 'unknown *',
      params: [
        { name: 'self', type: 'class Widget *' },
        { name: 'arr', type: 'int[]' },
        { name: 'anon', type: 'struct <anonymous>' },
      ],
    },
  }, 'void sub_3000(void)\n{\n    return;\n}\n');
  assert.ok(res, 'legacy prototype should be applied');
  assert.match(res, /void \* sub_3000\(void \* self, uint64 arr, uint64 anon\)/, `unexpected sanitized signature:\n${res}`);
  assert.doesNotMatch(res, /Foo::bar|int\[\]|<anonymous>|class Widget/, 'unsafe C++ / non-C tokens must not leak');
  assert.match(res, /return self;/, 'non-void ret-only identity should still emit return self;');
});

test('Magic div R2 regression: Pattern D/E with sd == cur_reg (lsr w8, w8, #31; add w0, w8, w8) must NOT fold to signed division', () => {
  // sub sp, sp, #16; movz w9, #0x5556; movk w9, #0x5555, lsl #16; smull x8, w0, w9; lsr x8, x8, #32;
  // lsr w8, w8, #31 (clobbers cur_reg w8!); add w0, w8, w8; add sp, sp, #16; ret
  const badPatternD = new Uint32Array([
    0xd10043ff, // sub sp, sp, #16
    0x528aaac9, // movz w9, #0x5556
    0x72aaaaa9, // movk w9, #0x5555, lsl #16
    0x9b297c08, // smull x8, w0, w9
    0xd360fd08, // lsr x8, x8, #32
    0x531f7d08, // lsr w8, w8, #31  (sd=8 == cur_reg=8!)
    0x0b080100, // add w0, w8, w8
    0x910043ff, // add sp, sp, #16
    0xd65f03c0, // ret
  ]);
  const res = wasmDecompileArm64Function({
    words: badPatternD,
    baseAddr: 0x3100n,
    funcName: 'bad_pattern_d',
  });
  assert.ok(res && res.pseudocode, 'WASM decompile should succeed');
  assert.equal(res.partial, false);
  assert.match(res.pseudocode, /\breturn [^;]+;/);
  assert.doesNotMatch(res.pseudocode, /\//, `sd == cur_reg must NOT fold to / 3:\n${res.pseudocode}`);

  // Positive control: distinct sd (w10) in Pattern D MUST fold to / 3
  const goodPatternD = new Uint32Array([
    0xd10043ff, // sub sp, sp, #16
    0x528aaac9, // movz w9, #0x5556
    0x72aaaaa9, // movk w9, #0x5555, lsl #16
    0x9b297c08, // smull x8, w0, w9
    0xd360fd08, // lsr x8, x8, #32
    0x531f7d0a, // lsr w10, w8, #31 (sd=10 != cur_reg=8)
    0x0b0a0100, // add w0, w8, w10
    0x910043ff, // add sp, sp, #16
    0xd65f03c0, // ret
  ]);
  const resGood = wasmDecompileArm64Function({
    words: goodPatternD,
    baseAddr: 0x3140n,
    funcName: 'good_pattern_d',
  });
  assert.ok(resGood && resGood.pseudocode, 'control Pattern D should succeed');
  assert.match(resGood.pseudocode, /uint32_t \w+\(int32_t a1\)\s*\{\s*return [^;]*\(a1 \/ 3\);/, `control Pattern D must fold to / 3:\n${resGood.pseudocode}`);
});

test('Magic div R3 regression: clobbering div_reg (prod_reg == div_reg) must NOT fold overflow-add to / 7', () => {
  // sub sp, sp, #16; movz w9, #0x2493; movk w9, #0x9249, lsl #16 (0x92492493 for signed / 7);
  // smull x0, w0, w9 (clobbers x0 == div_reg!); asr x8, x0, #32;
  // add w8, w8, w0 (adds low 32 bits of product, NOT original w0!);
  // asr w8, w8, #2; add w0, w8, w8, lsr #31; add sp, sp, #16; ret
  const clobberDivReg = new Uint32Array([
    0xd10043ff, // sub sp, sp, #16
    0x52849269, // movz w9, #0x2493
    0x72b24929, // movk w9, #0x9249, lsl #16
    0x9b297c00, // smull x0, w0, w9  (prod_reg=0 == div_reg=0!)
    0x9360fc08, // asr x8, x0, #32
    0x0b000108, // add w8, w8, w0
    0x13027d08, // asr w8, w8, #2
    0x0b487d00, // add w0, w8, w8, lsr #31
    0x910043ff, // add sp, sp, #16
    0xd65f03c0, // ret
  ]);
  const res = wasmDecompileArm64Function({
    words: clobberDivReg,
    baseAddr: 0x3200n,
    funcName: 'clobber_div_reg',
  });
  assert.ok(res && res.pseudocode, 'WASM decompile should succeed');
  assert.equal(res.partial, false);
  assert.match(res.pseudocode, /\breturn [^;]+;/);
  assert.doesNotMatch(res.pseudocode, /\//, `clobbered div_reg must NOT fold to / 7:\n${res.pseudocode}`);

  // Positive control: non-clobbering prod_reg (x8 != x0) MUST fold to / 7
  const goodDiv7 = new Uint32Array([
    0xd10043ff, // sub sp, sp, #16
    0x52849269, // movz w9, #0x2493
    0x72b24929, // movk w9, #0x9249, lsl #16
    0x9b297c08, // smull x8, w0, w9  (prod_reg=8 != div_reg=0)
    0x9360fd08, // asr x8, x8, #32
    0x0b000108, // add w8, w8, w0
    0x13027d08, // asr w8, w8, #2
    0x0b487d00, // add w0, w8, w8, lsr #31
    0x910043ff, // add sp, sp, #16
    0xd65f03c0, // ret
  ]);
  checkDiv7({
    words: goodDiv7,
    baseAddr: 0x3240n,
    funcName: 'good_div_7',
  });
});

test('Bug #5 R3 regression: partial DWARF prototype with fewer params preserves body-referenced trailing params', () => {
  // add w0, w0, w1; add w0, w0, #1; ret
  const addTwo = new Uint32Array([
    0x0b010000, // add w0, w0, w1
    0x11000400, // add w0, w0, #1
    0xd65f03c0, // ret
  ]);
  const res = checkPrototype({
    words: addTwo,
    baseAddr: 0x3300n,
    funcName: 'sub_3300',
    functionPrototype: {
      name: 'add_two',
      returnType: 'int',
      params: [],
    },
  }, legacyAdd('sub_3300'));
  assert.ok(res, 'legacy prototype should be applied');
  assert.match(res, /int add_two\([^)]*\ba1\b[^)]*\ba2\b[^)]*\)/, `expected a1 and a2 preserved in signature:\n${res}`);
  assert.doesNotMatch(res, /int add_two\(void\)/, 'must not drop referenced parameters into (void)');
});

test('Bug #5 R3 regression: DWARF subprogram with DW_AT_type pointing to unknown DIE falls back to uint64 (not void)', () => {
  // Minimal DWARF v4 .debug_abbrev + .debug_info with DW_TAG_subprogram whose DW_AT_type references DW_TAG_unspecified_type
  const abbrev = new Uint8Array([
    1, 0x11, 1, 0, 0,                             // abbrev 1: DW_TAG_compile_unit, has_children=1
    2, 0x2e, 0,                                   // abbrev 2: DW_TAG_subprogram, has_children=0
      0x03, 0x08,                                 //   DW_AT_name (DW_FORM_string)
      0x11, 0x01,                                 //   DW_AT_low_pc (DW_FORM_addr)
      0x49, 0x13,                                 //   DW_AT_type (DW_FORM_ref4)
      0, 0,
    3, 0x3b, 0, 0, 0,                             // abbrev 3: DW_TAG_unspecified_type, has_children=0
    0,
  ]);
  const infoBytes = [];
  const pushU32 = (v) => infoBytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  const pushU64 = (v) => { pushU32(Number(v & 0xffffffffn)); pushU32(Number((v >> 32n) & 0xffffffffn)); };
  const pushStr = (s) => { for (const ch of s) infoBytes.push(ch.charCodeAt(0)); infoBytes.push(0); };
  // CU header: unit_length(4), version(2)=4, abbrev_offset(4)=0, addr_size(1)=8 -> 11 bytes
  pushU32(0); // placeholder for unit_length
  infoBytes.push(4, 0); // version = 4
  pushU32(0); // abbrev_offset = 0
  infoBytes.push(8); // addr_size = 8
  infoBytes.push(1); // abbrev 1: compile_unit (offset 11)
  // subprogram starts at offset 12: abbrev(1) + "mystery\0"(8) + low_pc(8) + ref4(4) = 21 bytes -> ends at 33
  const typeDieOffset = 33;
  infoBytes.push(2); // abbrev 2: subprogram
  pushStr('mystery');
  pushU64(0x4000n);
  pushU32(typeDieOffset);
  infoBytes.push(3); // abbrev 3: unspecified_type at offset 33
  infoBytes.push(0); // end children of compile_unit
  const unitLen = infoBytes.length - 4;
  infoBytes[0] = unitLen & 0xff;
  infoBytes[1] = (unitLen >>> 8) & 0xff;
  infoBytes[2] = (unitLen >>> 16) & 0xff;
  infoBytes[3] = (unitLen >>> 24) & 0xff;

  const parsed = parseDebugInfo({
    debug_info: new Uint8Array(infoBytes),
    debug_abbrev: abbrev,
  }, undefined, { endian: 'little' });
  const protos = extractFunctionPrototypes(parsed);
  const proto = protos?.['16384'];
  assert.ok(proto, 'expected prototype at 0x4000 (16384)');
  assert.equal(proto.name, 'mystery');
  assert.equal(proto.returnType, 'uint64', `non-void DW_AT_type resolving to unknown must fall back to uint64, got ${proto.returnType}`);
});

test('Audit #5 regression: DWARF prototype sanitization, pointer casts, param collision, and return normalization pass cc -fsyntax-only -Wall -Werror', () => {
  // 1. Undefined/incomplete DWARF types + ssize_t / uint8 / int8 / uint16 / int16
  const addTwo = new Uint32Array([0x0b010000, 0x11000400, 0xd65f03c0]); // add w0,w0,w1; add w0,w0,#1; ret
  const r1 = checkPrototype({
    words: addTwo,
    baseAddr: 0x4100n,
    funcName: 'dwarf_types_test',
    functionPrototype: {
      name: 'dwarf_types_test',
      returnType: 'ssize_t',
      params: [
        { name: 'pt', type: 'struct Point' },
        { name: 'ptr', type: 'struct Point *' },
        { name: 'col', type: 'enum Color' },
        { name: 'h', type: 'MyHandle' },
        { name: 'b', type: 'base' },
        { name: 'cv', type: 'const void' },
      ],
    },
  }, legacyAdd('dwarf_types_test'));
  assert.match(r1, /ssize_t dwarf_types_test\(uint64 pt, void \* ptr, uint64 col, uint64 h, uint64 b, uint64 cv\)/);
  assert.doesNotMatch(r1, /struct Point|enum Color|MyHandle|\bbase\b|const void/);
  assertCompilesClean(r1, 'Audit #5 Case 1 (undefined/incomplete types + ssize_t)');

  // 2. Pointer DWARF params & return type against general WASM uint64 locals/returns
  const r2 = checkPrototype({
    words: addTwo,
    baseAddr: 0x4200n,
    funcName: 'ptr_proto_test',
    functionPrototype: {
      name: 'ptr_proto_test',
      returnType: 'const char *',
      params: [
        { name: 'dst', type: 'void *' },
        { name: 'src', type: 'int *' },
      ],
    },
  }, legacyAdd('ptr_proto_test'));
  assert.ok(r2);
  assert.match(r2, /const char \* ptr_proto_test\(void \* dst, int \* src\)/);
  assert.match(r2, /uintptr_t/);
  assertCompilesClean(r2, 'Audit #5 Case 2 (pointer params & return)');

  // 3. Partial DWARF param named a2 colliding with trailing original param a2
  const r3 = checkPrototype({
    words: addTwo,
    baseAddr: 0x4300n,
    funcName: 'param_collision_test',
    functionPrototype: {
      name: 'param_collision_test',
      returnType: 'int',
      params: [{ name: 'a2', type: 'int' }],
    },
  }, legacyAdd('param_collision_test'));
  assert.match(r3, /int param_collision_test\(int a2_arg, uint64 a2\)\s*\{\s*return \(a2_arg \+ a2\) \+ 1;/);
  const sigLine = r3.split('\n').find((l) => l.includes('param_collision_test('));
  assert.ok(sigLine, 'missing signature line');
  assert.equal((sigLine.match(/\ba2\b/g) || []).length, 1, `duplicate a2 in signature: ${sigLine}`);
  assertCompilesClean(r3, 'Audit #5 Case 3 (partial param a2 collision)');

  // 4a. Non-void ret-only with 0 params -> must return 0 (no bare return;)
  const retOnly = new Uint32Array([0xd65f03c0]);
  const r4a = checkPrototype({
    words: retOnly,
    baseAddr: 0x4400n,
    funcName: 'ret_only_zero_params',
    functionPrototype: {
      name: 'ret_only_zero_params',
      returnType: 'int',
      params: [],
    },
  }, 'void ret_only_zero_params(void)\n{\n    return;\n}\n');
  assert.ok(r4a);
  assert.match(r4a, /int ret_only_zero_params\(void\)\s*\{\s*return 0;\s*\}/);
  assert.doesNotMatch(r4a, /\breturn\s*;/);
  assertCompilesClean(r4a, 'Audit #5 Case 4a (non-void ret-only 0 params)');

  // 4b. void DWARF return type on value-returning body -> must not emit return <expr>;
  const r4b = checkPrototype({
    words: addTwo,
    baseAddr: 0x4500n,
    funcName: 'void_ret_override',
    functionPrototype: {
      name: 'void_ret_override',
      returnType: 'void',
      params: [
        { name: 'x', type: 'int' },
        { name: 'y', type: 'int' },
      ],
    },
  }, legacyAdd('void_ret_override'));
  assert.match(r4b, /\(void\)\(\(x \+ y\) \+ 1\);\s*return;/);
  assert.match(r4b, /void void_ret_override\(int x, int y\)/);
  assert.doesNotMatch(r4b, /\breturn\s+[^;]+;/);
  assertCompilesClean(r4b, 'Audit #5 Case 4b (void return override)');
});
