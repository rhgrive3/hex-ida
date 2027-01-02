import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import {
  HEX_OK,
  postprocessWasmGeneralC,
  wasmDecompileArm64Function,
  resetHexEngineForTest,
} from '../js/core/hex-engine-bridge.js';

function encodeWords(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

function runEmu(ex, words, { initRegs = {}, mutateState = null, stackInit = null } = {}) {
  const base = ex.hex_deobf_scratch_ptr();
  const statePtr = base;
  const codePtr = (base + 0x1138 + 7) & ~7;
  const codeBytes = encodeWords(words);
  new Uint8Array(ex.memory.buffer).set(codeBytes, codePtr);

  const entryVa = 0x10000n;
  const initSt = ex.hex_arm64_emu_init(statePtr, entryVa, entryVa, codeBytes.length, 64);
  assert.equal(initSt, HEX_OK);

  const dv = new DataView(ex.memory.buffer);
  for (const [reg, val] of Object.entries(initRegs)) {
    const idx = Number(reg);
    if (idx === 31) {
      dv.setBigUint64(statePtr + 0xf8, BigInt.asUintN(64, BigInt(val)), true);
    } else {
      dv.setBigUint64(statePtr + idx * 8, BigInt.asUintN(64, BigInt(val)), true);
    }
  }
  if (stackInit) {
    const stackOff = statePtr + 0x138;
    for (const [off, byteVal] of stackInit) {
      dv.setUint8(stackOff + off, byteVal & 0xff);
    }
  }
  if (mutateState) mutateState(dv, statePtr);

  const runSt = ex.hex_arm64_emu_run(statePtr, codePtr, codeBytes.length);
  return {
    status: runSt,
    x0: dv.getBigUint64(statePtr + 0, true),
    x1: dv.getBigUint64(statePtr + 8, true),
    sp: dv.getBigUint64(statePtr + 0xf8, true),
    faultCode: dv.getUint32(statePtr + 0x114, true),
    stackBytes: new Uint8Array(ex.memory.buffer, statePtr + 0x138, 0x1000).slice(),
  };
}

test('WASM artifact invariants: 0 external imports', () => {
  const wasmBytes = fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url));
  const mod = new WebAssembly.Module(wasmBytes);
  assert.deepEqual(WebAssembly.Module.imports(mod), []);
});

test('mini_arm64_emu: sign-extending loads unified across unsigned-offset, pre/post-index, and register-offset', () => {
  const ex = getHexEngineExports();
  assert.ok(ex, 'WASM exports must be available');
  const STACK_BASE = 0x00007fff0000f000n;
  const RET = 0xd65f03c0;

  // Stack data at offset 0x00: 0x80 (-128), 0x00, 0xFE, 0xFF (-2 as i16), 0xFC, 0xFF, 0xFF, 0xFF (-4 as i32)
  const stackInit = [
    [0, 0x80], [1, 0x00],
    [2, 0xfe], [3, 0xff],
    [4, 0xfc], [5, 0xff], [6, 0xff], [7, 0xff],
  ];

  // 1. Unsigned offset: LDRSH W0, [SP, #2] (size=1, opc=3, imm12=1 -> 0x79C007E0)
  {
    const insn = (1 << 30) | 0x39000000 | (3 << 22) | (1 << 10) | (31 << 5) | 0;
    const r = runEmu(ex, [insn, RET], { initRegs: { 31: STACK_BASE }, stackInit });
    assert.equal(r.faultCode, 1);
    assert.equal(r.x0, 0xfffffffen); // 32-bit sign-extended -2 zero-extended to X0
  }

  // 2. Pre-index: LDRSW X0, [X1, #4]! (size=2, opc=2, imm9=4, mode=3 -> 0xB8804C20)
  {
    const insn = (2 << 30) | 0x38000c00 | (2 << 22) | (4 << 12) | (1 << 5) | 0;
    const r = runEmu(ex, [insn, RET], { initRegs: { 1: STACK_BASE }, stackInit });
    assert.equal(r.faultCode, 1);
    assert.equal(r.x0, 0xfffffffffffffffcn); // 64-bit sign-extended -4
    assert.equal(r.x1, STACK_BASE + 4n);
  }

  // 3. Post-index: LDRSB W0, [X1], #1 (size=0, opc=3, imm9=1, mode=1 -> 0x38C01420)
  {
    const insn = (0 << 30) | 0x38000400 | (3 << 22) | (1 << 12) | (1 << 5) | 0;
    const r = runEmu(ex, [insn, RET], { initRegs: { 1: STACK_BASE }, stackInit });
    assert.equal(r.faultCode, 1);
    assert.equal(r.x0, 0xffffff80n); // 32-bit sign-extended -128
    assert.equal(r.x1, STACK_BASE + 1n);
  }

  // 4. Register offset: LDRSH W0, [SP, X2] (size=1, opc=3, Rm=2, opt=3(LSL), S=0, Rn=31, Rt=0)
  {
    const insn = (1 << 30) | 0x38200800 | (3 << 22) | (2 << 16) | (3 << 13) | (31 << 5) | 0;
    const r = runEmu(ex, [insn, RET], { initRegs: { 31: STACK_BASE, 2: 2n }, stackInit });
    assert.equal(r.faultCode, 1);
    assert.equal(r.x0, 0xfffffffen);
  }

  // 5. Reject unallocated (size=2, opc=3) and PRFM (size=3, opc=2) with UNSUPPORTED_INSN (5)
  {
    const unalloc = (2 << 30) | 0x39000000 | (3 << 22) | (31 << 5) | 0;
    const r1 = runEmu(ex, [unalloc, RET], { initRegs: { 31: STACK_BASE } });
    assert.equal(r1.faultCode, 5);

    const prfmPre = (3 << 30) | 0x38000c00 | (2 << 22) | (1 << 5) | 0;
    const r2 = runEmu(ex, [prfmPre, RET], { initRegs: { 1: STACK_BASE } });
    assert.equal(r2.faultCode, 5);
  }
});

test('mini_arm64_emu: STP prevents partial write on OOB, LDP blocks wraparound, and stack_top corruption cannot OOB', () => {
  const ex = getHexEngineExports();
  const STACK_BASE = 0x00007fff0000f000n;
  const STACK_TOP = 0x00007fff00010000n;
  const RET = 0xd65f03c0;

  // 1. STP X0, X1, [SP, #0] when SP = STACK_TOP - 8 (1st word in bounds, 2nd word OOB)
  // Must fault MEM_OOB (4) AND leave the last 8 bytes of stack untouched (0xAA sentinel)
  const stpX0X1Sp = 0xa90007e0; // stp x0, x1, [sp]
  const sentinelInit = Array.from({ length: 8 }, (_, i) => [0xff8 + i, 0xaa]);
  const rStp = runEmu(ex, [stpX0X1Sp, RET], {
    initRegs: { 0: 0x1122334455667788n, 1: 0x99aabbccddeeff00n, 31: STACK_TOP - 8n },
    stackInit: sentinelInit,
  });
  assert.equal(rStp.faultCode, 4, 'STP straddling stack_top must fault MEM_OOB');
  for (let i = 0; i < 8; i += 1) {
    assert.equal(rStp.stackBytes[0xff8 + i], 0xaa, `byte ${i} must not be partially overwritten`);
  }

  // 2. LDP X0, X1, [X2, #0] when X2 = 0xFFFFFFFFFFFFFFFC (addr + width wraps around 64-bit)
  const ldpX0X1X2 = 0xa9400440; // ldp x0, x1, [x2]
  const rLdp = runEmu(ex, [ldpX0X1X2, RET], { initRegs: { 2: 0xfffffffffffffffcn } });
  assert.equal(rLdp.faultCode, 4, 'LDP with 64-bit wraparound must fault MEM_OOB');

  // 3. Corrupted stack_top > stack_base + 4096 must NOT allow OOB write beyond s->stack[4096]
  const strX0X1 = 0xf9000020; // str x0, [x1]
  const rCorrupt = runEmu(ex, [strX0X1, RET], {
    initRegs: { 0: 0xdeadbeefn, 1: STACK_BASE + 0x1000n },
    mutateState: (dv, statePtr) => {
      dv.setBigUint64(statePtr + 0x130, STACK_BASE + 0x4000n, true); // corrupt stack_top
    },
  });
  assert.equal(rCorrupt.faultCode, 4, 'Corrupted stack_top must be clamped by HEX_ARM64_EMU_STACK_SIZE');
});

test('swift_demangle_wasm: handles valid symbols and adversarial/oversized inputs safely without trapping', () => {
  const ex = getHexEngineExports();
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function callDemangle(sym) {
    const bytes = enc.encode(sym);
    const inPtr = ex.hex_demangle_in_buf_ptr() >>> 0;
    const inCap = ex.hex_demangle_in_buf_cap() >>> 0;
    const outPtr = ex.hex_demangle_out_buf_ptr() >>> 0;
    const outCap = ex.hex_demangle_out_buf_cap() >>> 0;
    const outLenPtr = ex.hex_demangle_out_len_ptr() >>> 0;
    const writeLen = Math.min(bytes.length, inCap);
    new Uint8Array(ex.memory.buffer, inPtr, writeLen).set(bytes.subarray(0, writeLen));
    const status = ex.hex_demangle_symbol(inPtr, bytes.length, outPtr, outCap, outLenPtr);
    const outLen = new DataView(ex.memory.buffer).getUint32(outLenPtr, true);
    const text = outLen > 0 ? dec.decode(new Uint8Array(ex.memory.buffer, outPtr, outLen)) : '';
    return { status, text };
  }

  // Valid Swift symbol
  const ok = callDemangle('$s4main3fooyyF');
  assert.equal(ok.status, HEX_OK);
  assert.match(ok.text, /main\.foo\(\)/);

  // Oversized Swift symbol (> kMaxSwiftInputLen = 2048) -> clean error, no trap
  const oversized = '$s' + 'A'.repeat(2500);
  const resOver = callDemangle(oversized);
  assert.notEqual(resOver.status, HEX_OK);

  // Deeply nested / malformed Swift mangled input -> clean return, no trap or infinite loop
  const malformed = '$s' + 'Say'.repeat(200) + 'G'.repeat(200);
  const resBad = callDemangle(malformed);
  assert.ok(typeof resBad.status === 'number');
});

test('ASRV under JS parity mode emits signed arithmetic right shift (not unsigned SHR)', () => {
  resetHexEngineForTest();
  // add x0, x0, #1 (0x91000400); asrv x0, x0, x1 (0x9AC12800); ret (0xD65F03C0)
  // (3 words so it exercises arm64_general_emit rather than #9767's 2-word stub JS-parity fallback)
  const res = wasmDecompileArm64Function({
    words: [0x91000400, 0x9ac12800, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'asr_test',
  });
  assert.ok(res && typeof res.pseudocode === 'string', 'ASRV decompile should succeed via arm64_general_emit');
  assert.match(res.pseudocode, /\bint64_t\b/, 'ASRV must use signed int64_t type for arithmetic right shift');
  assert.match(res.pseudocode, />>/, 'ASRV must emit right shift');
});

test('wasmDecompileArm64Function: propagates rawLossFlags & 2 (unknown-call-arguments) and handles the 32768-word boundary', () => {
  const ex = getHexEngineExports();

  // 1. Direct WASM boundary check: 32768 words accepted, 32769 words -> HEX_ERR_RESOURCE_LIMIT (3).
  // REG-LARGE-FUNCTION-LINEAR moved the limit from 8192 (docs/ARCH_CONSOLIDATION_LEDGER.md).
  ex.hex_engine_scratch_reset();
  const nOk = 32768;
  const ptrOk = ex.hex_engine_scratch_alloc(nOk * 4);
  assert.ok(ptrOk);
  const viewOk = new Uint32Array(ex.memory.buffer, ptrOk, nOk);
  viewOk.fill(0xd503201f); // NOP
  viewOk[nOk - 1] = 0xd65f03c0; // RET
  const stOk = ex.hex_engine_decompile_arm64(ptrOk, nOk, 0x1000n, 0, 0, 1);
  assert.equal(stOk, HEX_OK, '32768-word function must succeed');

  ex.hex_engine_scratch_reset();
  const nOver = 32769;
  const ptrOver = ex.hex_engine_scratch_alloc(nOver * 4);
  assert.ok(ptrOver);
  const viewOver = new Uint32Array(ex.memory.buffer, ptrOver, nOver);
  viewOver.fill(0xd503201f);
  viewOver[nOver - 1] = 0xd65f03c0;
  const stOver = ex.hex_engine_decompile_arm64(ptrOver, nOver, 0x1000n, 0, 0, 1);
  assert.equal(stOver, 3, '32769-word function must return HEX_ERR_RESOURCE_LIMIT (3)');

  // 2. Indirect call / external BL triggers rawLossFlags & 2 (unknown-call-arguments)
  // bl #0x2000 (pc=0x1000 -> delta=+0x1000 -> imm26=0x400 -> 0x94000400); ret
  const resCall = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x910003fd, 0x94000400, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'caller_loss_test',
  });
  assert.ok(resCall && typeof resCall.pseudocode === 'string');
  assert.equal((resCall.lossFlags & 2) !== 0, true, 'lossFlags bit 2 must be set for unknown call args');
  assert.ok(resCall.lossReasons.includes('unknown-call-arguments'));
});

test('findRodataSlice: R_AARCH64_RELATIVE relocation with addend >= 2^63 does not throw RangeError', () => {
  // Build a minimal valid ELF64 LE file with .shstrtab, .rodata, and .rela.dyn containing addend = 0x8000000000001000n
  const totalSize = 0x500;
  const elf = new Uint8Array(totalSize);
  const dv = new DataView(elf.buffer);

  // ELF64 header
  elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0); // EI_MAG, ELFCLASS64, ELFDATA2LSB, EV_CURRENT
  dv.setUint16(16, 3, true); // ET_DYN
  dv.setUint16(18, 183, true); // EM_AARCH64
  dv.setUint32(20, 1, true);
  dv.setBigUint64(40, 0x300n, true); // e_shoff
  dv.setUint16(52, 64, true); // e_ehsize
  dv.setUint16(58, 64, true); // e_shentsize
  dv.setUint16(60, 4, true); // e_shnum (NULL, .shstrtab, .rodata, .rela.dyn)
  dv.setUint16(62, 1, true); // e_shstrndx

  // .shstrtab at 0x100
  const shstr = '\0.shstrtab\0.rodata\0.rela.dyn\0';
  const shstrBytes = new TextEncoder().encode(shstr);
  elf.set(shstrBytes, 0x100);

  // .rodata at 0x200, va=0x20000, size=64
  // .rela.dyn at 0x280, size=24 (1 Elf64_Rela entry)
  dv.setBigUint64(0x280, 0x20000n, true); // r_offset inside .rodata
  dv.setBigUint64(0x288, 1027n, true); // R_AARCH64_RELATIVE
  dv.setBigUint64(0x290, 0x8000000000001000n, true); // r_addend >= 2^63

  // Section headers at 0x300 (4 * 64 bytes)
  const writeShdr = (idx, nameOff, type, addr, off, size, entsize = 0n) => {
    const base = 0x300 + idx * 64;
    dv.setUint32(base + 0, nameOff, true);
    dv.setUint32(base + 4, type, true);
    dv.setBigUint64(base + 16, addr, true);
    dv.setBigUint64(base + 24, off, true);
    dv.setBigUint64(base + 32, size, true);
    dv.setBigUint64(base + 56, entsize, true);
  };
  writeShdr(1, 1, 3, 0n, 0x100n, BigInt(shstrBytes.length)); // .shstrtab (SHT_STRTAB)
  writeShdr(2, 11, 1, 0x20000n, 0x200n, 64n); // .rodata (SHT_PROGBITS)
  dv.setBigUint64(0x388, 2n, true); // SHF_ALLOC
  writeShdr(3, 19, 4, 0x20280n, 0x280n, 24n, 24n); // .rela.dyn (SHT_RELA)

  // Function with indirect branch (`br x0`) so wasmDecompileArm64Function invokes findRodataSlice
  const res = wasmDecompileArm64Function({
    words: [0xd61f0000],
    baseAddr: 0x1000n,
    funcName: 'reloc_high_addend_test',
    fileBytes: elf,
  });
  assert.ok(res && typeof res.pseudocode === 'string', 'High-bit R_AARCH64_RELATIVE addend must not throw RangeError');
});

test('wasmDecompileArm64Function Track A: clears lossFlags & 2 when all call sites are resolved, preserves when unresolved', () => {
  // Known libc BL target (`puts@plt`) with concrete caller arg setup (mov x0, #1; bl +0x1000; ret)
  const resResolved = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0xd2800020, 0x94000400, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'caller_resolved_libc_test',
    symbolFor: (addr) => (addr === 0x2008n ? 'puts@plt' : null),
  });
  assert.ok(resResolved && typeof resResolved.pseudocode === 'string');
  // `puts` is in the native known-signature table, so both emitters bind its
  // one argument from a declared prototype rather than a guess.
  assert.equal((resResolved.lossFlags & 2), 0, 'resolved libc call must clear lossFlags & 2');
  assert.equal(resResolved.completeness, 'complete');
  if (resResolved.emitterId === 1) assert.match(resResolved.pseudocode, /\bputs\(1\)/);

  // Resolved external symbol with concrete caller arg setup (Stage 1c Priority 3 with cName && foundCaller)
  const resExtWithArgs = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0xd2800020, 0x94000400, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'caller_resolved_ext_args_test',
    symbolFor: (addr) => (addr === 0x2008n ? 'PyLong_FromLong@plt' : null),
  });
  assert.ok(resExtWithArgs && typeof resExtWithArgs.pseudocode === 'string');
  if (resExtWithArgs.emitterId === 1) {
    // IR v2 bypasses postprocessWasmGeneralC; an arity inferred from the caller's
    // register setup is a guess, so the call stays fail-closed.
    assert.equal((resExtWithArgs.lossFlags & 2) !== 0, true, 'IR v2 without native protos must remain fail-closed on guessed call args');
    assert.equal(resExtWithArgs.completeness, 'partial');
  } else {
    assert.equal((resExtWithArgs.lossFlags & 2), 0, 'resolved external symbol with caller-set args must clear lossFlags & 2');
    assert.equal(resExtWithArgs.completeness, 'complete');
  }

  // Unresolved unnamed symbol with no callee bytes must preserve lossFlags & 2 (fail-closed)
  const resUnresolved = wasmDecompileArm64Function({
    words: [0xa9bf7bfd, 0x94000400, 0xa8c17bfd, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'caller_unresolved_fail_closed',
  });
  assert.ok(resUnresolved && typeof resUnresolved.pseudocode === 'string');
  assert.equal((resUnresolved.lossFlags & 2) !== 0, true, 'unresolved call must preserve lossFlags & 2');
});

test('wasmDecompileArm64Function Track A: preserves lossFlags & 2 for 0-arg external .plt (!foundCaller) and commentless rawLossFlags & 2', () => {
  // Named external .plt symbol with zero caller-set arg registers (cName && !foundCaller) -> fail-closed lossFlags & 2
  const resZeroArgExt = wasmDecompileArm64Function({
    words: [0xd10043ff, 0x94000400, 0x52800000, 0x910043ff, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'caller_zero_arg_ext_plt_test',
    symbolFor: (addr) => (addr === 0x2004n ? 'PyEval_SaveThread@plt' : null),
  });
  assert.ok(resZeroArgExt && typeof resZeroArgExt.pseudocode === 'string');
  assert.equal(resZeroArgExt.lossFlags & 2, 2, 'a symbol alone never proves zero arguments');
  const legacy = postprocessWasmGeneralC('uint64 f(void)\n{\n  return sub_2004(/* arguments unknown */);\n}',
    { symbolFor: () => 'PyEval_SaveThread@plt' });
  assert.equal(legacy.hasUnprovenCallArgs, true);
  assert.match(legacy.text, /arguments unknown/);

  // Commentless rawLossFlags & 2 path (arm64_global_thunk_emit.cpp:237: mov w1, #1; b #0x1000ed8bc) -> fail-closed lossFlags & 2
  const resThunk = wasmDecompileArm64Function({
    words: [0x52800021, 0x17ffffcc],
    baseAddr: 0x1000ed98cn,
    funcName: 'sub_1000ed98c',
  });
  assert.ok(resThunk && typeof resThunk.pseudocode === 'string');
  assert.equal(resThunk.pseudocode.includes('/* arguments unknown */'), false);
  assert.equal((resThunk.lossFlags & 2) !== 0, true, 'commentless rawLossFlags & 2 must remain fail-closed');
});

test('REG-IR-RODATA: only read immutable sections as external jump tables', () => {
  const words = [0xd61f0000]; // br x0 requests a candidate read-only window
  const bytes = encodeWords([0x1028, 0, 0x1020, 0]);
  for (const writable of [true, false, undefined]) {
    let reads = 0;
    const result = wasmDecompileArm64Function({
      words, baseAddr:0x1000n, funcName:'dispatch',
      sections:[{ name:'.rodata', address:0x2008n, size:16n, writable }],
      readBytes(addr, length) {
        if (addr !== 0x2008n || length !== 16) return null;
        reads++;
        return bytes;
      },
    });
    assert.ok(result?.pseudocode);
    assert.equal(reads, writable === false ? 1 : 0);
    if (writable !== false) assert.doesNotMatch(result.pseudocode, /\bswitch\s*\(/);
  }
});

test('B10-002: invalid IR probes reject before committing dynamic pages', () => {
  const module = new WebAssembly.Module(fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url)));
  const ex = new WebAssembly.Instance(module).exports;
  assert.equal(ex.hex_engine_init(), HEX_OK);
  const p = ex.hex_engine_scratch_alloc(4);
  assert.ok(p);
  const before = ex.memory.buffer.byteLength;
  for (const [ptr, n, stage] of [[0, 0x100000, 1], [p, 0, 1], [p, 32769, 8]]) {
    assert.equal(ex.hex_engine_decompile_arm64_ir_v2_probe(ptr, n, 0x1000, 0), stage);
    assert.equal(ex.memory.buffer.byteLength, before);
  }
  new Uint32Array(ex.memory.buffer, p, 1)[0] = 0xd65f03c0;
  assert.equal(ex.hex_engine_decompile_arm64_ir_v2_probe(p, 1, 0x1000, 0), 0);
});

test('A64W-R3-002: large low-pressure functions do not commit the maximum scratch tier', () => {
  const module = new WebAssembly.Module(fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url)));
  const ex = new WebAssembly.Instance(module).exports;
  assert.equal(ex.hex_engine_init(), HEX_OK);
  const p = ex.hex_engine_scratch_alloc(8192 * 4);
  assert.ok(p);
  const before = ex.memory.buffer.byteLength;
  for (const n of [4096, 8192]) {
    const words = new Uint32Array(ex.memory.buffer, p, n);
    words.fill(0xd503201f);
    words[n - 1] = 0xd65f03c0;
    assert.equal(ex.hex_engine_decompile_arm64(p, n, 0x1000n, 0, 0, 1), HEX_OK);
    assert.equal(ex.hex_engine_decompile_get_emitter_id(), 1);
    // Up to 8 MiB shared scratch, 4 MiB emit, 18 MiB dynamic scratch.
    assert.ok(ex.memory.buffer.byteLength - before <= 30 * 1024 * 1024);
  }
});

test('A64W-R3-003: displayed FCMP/CSET preserves every NZCV outcome including unordered', () => {
  const module = new WebAssembly.Module(fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url)));
  const ex = new WebAssembly.Instance(module).exports;
  assert.equal(ex.hex_engine_init(), HEX_OK);
  const p = ex.hex_engine_scratch_alloc(12);
  assert.ok(p);
  // FCMP has exactly four outcomes for both widths. Derive ConditionHolds
  // directly from N,Z,C,V and compare to the actual C operator selected.
  const outcomes = [[1, 1, 6], [1, 2, 8], [2, 1, 2], [NaN, 1, 3]];
  const operators = {
    '==': (a, b) => a === b, '!=': (a, b) => a !== b,
    '<': (a, b) => a < b, '>': (a, b) => a > b,
    '<=': (a, b) => a <= b, '>=': (a, b) => a >= b,
  };
  const functions = [];
  const checks = [];
  // Test actual C, not just the printed spelling. A negated ordered predicate
  // and an NZCV-mask lookup can both implement an unordered-inclusive result.
  const extra = [
    ['-0.0', '+0.0', 6], ['-INFINITY', 'INFINITY', 8], ['INFINITY', '-INFINITY', 2],
    ['INFINITY', 'INFINITY', 6], ['1.0', 'NAN', 3], ['NAN', 'NAN', 3],
  ];
  for (const fcmp of [0x1e212000, 0x1e612000]) {
    for (let cc = 0; cc < 14; cc++) {
      const cset = 0x1a9f07e0 | ((cc ^ 1) << 12);
      new Uint32Array(ex.memory.buffer, p, 3).set([fcmp, cset, 0xd65f03c0]);
      assert.equal(ex.hex_engine_decompile_arm64(p, 3, 0x1000n, 0, 0, 0), HEX_OK);
      const text = Buffer.from(ex.memory.buffer, ex.hex_engine_decompile_get_text_ptr(),
        ex.hex_engine_decompile_get_text_len()).toString();
      const conditionHolds = nzcv => {
        const [n, z, c, v] = [8, 4, 2, 1].map(bit => Boolean(nzcv & bit));
        const positive = [z, c, n, v, c && !z, n === v, !z && n === v][cc >> 1];
        return positive !== Boolean(cc & 1);
      };
      const expected = outcomes.map(([, , nzcv]) => conditionHolds(nzcv));
      const op = Object.keys(operators).find(key =>
        outcomes.every(([a, b], i) => operators[key](a, b) === expected[i]));
      if (op) {
        assert.ok(text.includes(`fa1 ${op} fa2`), text);
        assert.doesNotMatch(text, />>|\?/);
      }
      const name = `fcmp_${fcmp.toString(16)}_${cc}`;
      assert.match(text, /\bsub_1000\(/);
      functions.push(text.replace(/\bsub_1000\(/, `${name}(`));
      for (const [a, b, flags] of [...outcomes, ...extra]) {
        const cLiteral = value => Number.isNaN(value) ? 'NAN' : String(value);
        checks.push(`if (${name}(${cLiteral(a)}, ${cLiteral(b)}) != ${+conditionHolds(flags)}u) return __LINE__;`);
      }
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-fcmp-cset-'));
  try {
    const exe = path.join(dir, 'fcmp-cset');
    const source = ['#include <math.h>', '#include <stdio.h>', ...functions, 'static int check(void) {',
      ...checks, 'return 0; }', 'int main(void) { int line = check(); if (line) fprintf(stderr, "failed source line %d\\n", line); return line != 0; }'].join('\n');
    const build = spawnSync('cc', ['-std=c11', '-O2', '-fno-fast-math', '-x', 'c', '-', '-o', exe],
      { input:source, encoding:'utf8', timeout:30000 });
    assert.equal(build.status, 0, build.error?.message || build.stderr);
    const run = spawnSync(exe, [], { encoding:'utf8', timeout:3000 });
    assert.equal(run.status, 0, run.error?.message || run.stderr);
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});
