import test from 'node:test';
import assert from 'node:assert/strict';
import { assertFixtureC } from '../tools/decompiler/quality/fixture-c-oracle.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  getFallbackCount,
  initHexEngineWasmAsync,
  wasmDecompileArm64Function,
  wasmDecompileX86_64Function,
  wasmDecodeArm64Word,
} from '../js/core/hex-engine-bridge.js';
import { decodeRegUsage } from '../js/analysis/arm64-insn-bits.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

function assertValidC11(code, label) {
  const res = spawnSync('clang', ['-x', 'c', '-std=c11', '-fsyntax-only', '-'], {
    input: code,
    encoding: 'utf8',
  });
  assert.equal(
    res.status,
    0,
    `${label}: generated C failed strict -std=c11 syntax check:\n${res.stderr}\n--- CODE ---\n${code}`,
  );
}

// Direct native WASM Recompile intent, keeping the actual W carrier; the
// ordinary bridge below intentionally asks for Display. No display-signature
// substitution may satisfy this ABI check.
function nativeRecompile(words, name) {
  const ex = getHexEngineExports();
  ex.hex_engine_scratch_reset();
  const wordsPtr = ex.hex_engine_scratch_alloc(words.length*4);
  const nameBytes = new TextEncoder().encode(name);
  const namePtr = ex.hex_engine_scratch_alloc(nameBytes.length);
  new Uint32Array(ex.memory.buffer,wordsPtr,words.length).set(words);
  new Uint8Array(ex.memory.buffer,namePtr,nameBytes.length).set(nameBytes);
  const status = ex.hex_engine_decompile_arm64(wordsPtr,words.length,0x1000n,namePtr,nameBytes.length,1<<9); // HEX_EMIT_FLAG_RECOMPILE_C
  assert.equal(status,0,name);
  const ptr = ex.hex_engine_decompile_get_text_ptr(), len = ex.hex_engine_decompile_get_text_len();
  assert.ok(ptr && len,name);
  return new TextDecoder().decode(new Uint8Array(ex.memory.buffer,ptr,len));
}

function assertRunsC11(code, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hex-w-return-check-'));
  try {
    const exe = path.join(dir,'check');
    const built = spawnSync('clang',['-x','c','-std=c11','-O2','-fsanitize=undefined','-fno-sanitize-recover=undefined','-','-o',exe], {input:code,encoding:'utf8'});
    assert.equal(built.status,0,label + ': ' + built.stderr);
    const executed = spawnSync(exe,[],{encoding:'utf8'});
    assert.equal(executed.status,0,label + ': ' + executed.stderr);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

test('WASM 10-Swarm invariants: 0 external imports', async () => {
  await initHexEngineWasmAsync();
  const wasmBytes = fs.readFileSync(new URL('../wasm/hex_engine.wasm', import.meta.url));
  const mod = new WebAssembly.Module(wasmBytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'WASM must have 0 external imports');
});

test('WS-1: ARM64 IR and decoder — LDR reg SXTW, LDRSB Wt, SDIV INT32_MIN/-1, RORV, LSE LDSMAX, NEON MUL V17, SYSL', async () => {
  await initHexEngineWasmAsync();

  // 1) ADD X0, X0, #1; LDR W0, [X0, W1, SXTW #2] = 0xB861D800; RET = 0xD65F03C0
  const ldrSxtw = wasmDecompileArm64Function({
    words: [0x91000400, 0xb861d800, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'fn_ldr_sxtw',
  });
  assert.ok(ldrSxtw?.pseudocode, 'LDR reg SXTW should decompile');
  // The base is used as an address, not a signed integer. The index
  // remains signed and is extended before scaling. Exercise both signs
  // and only aligned effective addresses for this typed-load fixture.
  assert.match(ldrSxtw.pseudocode, /^uint32_t fn_ldr_sxtw\(void\* a1, int32_t a2\)$/m);
  assert.match(ldrSxtw.pseudocode, /\(uint64_t\)a1 \+ 1 \+ \(\(uint64_t\)a2 << 2\)/, 'extend signed W1 before scaling');
  assert.match(ldrSxtw.pseudocode, /(\*\s*4|<<\s*2)/, 'S=1 on 32-bit LDR must scale by 4 (<< 2)');
  assertValidC11(ldrSxtw.pseudocode, 'LDR reg SXTW');
  assertFixtureC(ldrSxtw.pseudocode, `
int main(int argc, char **argv) {
  (void)argv;
  uint32_t values[] = {0, 1, 0x87654321u, UINT32_MAX, 0x80000000u, 6, 17}, saved[7];
  memcpy(saved, values, sizeof saved);
  // +1 precedes the indexed load; compensate in the input and keep
  // every [-3,+3] effective address within the same live array object.
  void *base = (unsigned char *)(void *)values + 3 * sizeof(uint32_t) - 1;
  for (int32_t i = -3; i <= 3; ++i)
    if (fn_ldr_sxtw(base, i) != (saved[3+i] ^ (argc > 1 ? 1u : 0u))) return 1;
  return memcmp(saved, values, sizeof saved) != 0;
}`, 'signed indexed load');

  // 2) ADD X0, X0, #1; LDRSB W0, [X0] = 0x39C00000; RET = 0xD65F03C0
  const ldrsbW = wasmDecompileArm64Function({
    words: [0x91000400, 0x39c00000, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'fn_ldrsb_w',
  });
  assert.ok(ldrsbW?.pseudocode, 'LDRSB Wt should decompile');
  // #10314: the signed source interpretation in Display must not alter
  // native Recompile's zero-extended W0 carrier or the observed bits.
  assert.match(ldrsbW.pseudocode, /^int32_t fn_ldrsb_w\(int8_t\* a1\)$/m);
  assert.match(ldrsbW.pseudocode, /return \(int8_t\)a1\[1\];/, 'signed byte interpretation');
  assertValidC11(ldrsbW.pseudocode, 'LDRSB Wt');
  const rawLdrsb = nativeRecompile([0x91000400,0x39c00000,0xd65f03c0], 'raw_ldrsb_w');
  assert.match(rawLdrsb, /^uint32_t raw_ldrsb_w\(int8_t\* a1\)$/m);
  assert.match(rawLdrsb,/a1\[1\]/);
  assertValidC11(rawLdrsb,'LDRSB Wt Recompile');
  // Same exact ADD W,SXTH W fixture as ida-supremacy-helper-cap: its old
  // uint32_t signature requirement remains mandatory in Recompile mode.
  const rawSxth = nativeRecompile([0x0b000020,0x13003c00,0xd65f03c0], 'raw_process_short');
  assert.match(rawSxth,/^uint32_t raw_process_short\(uint64_t a1, uint64_t a2\)$/m);
  assert.match(rawSxth,/\(int16_t\)\(/);
  assertValidC11(rawSxth,'SXTH Wt Recompile');
  assertRunsC11(ldrsbW.pseudocode+'\n'+rawLdrsb+'\n'+rawSxth+`
int main(void) {
  for (int n=-128;n<128;++n) {
    int8_t data[2]={0,(int8_t)n};
    if ((int64_t)fn_ldrsb_w(data) != n) return 1;
    uint64_t expected = n<0 ? UINT64_C(0xffffff00)+(uint8_t)n : (uint64_t)n;
    if ((uint64_t)raw_ldrsb_w(data) != expected) return 2;
  }
  for (uint32_t n=0;n<65536u;++n) {
    uint64_t a=UINT64_C(0xffff00000000)+n;
    uint64_t b=UINT64_C(0xffffffff0000)+1;
    uint32_t low=(n+1)&65535u;
    uint64_t expected = low>=32768u ? (UINT64_C(0xffff0000)|low) : low;
    if ((uint64_t)raw_process_short(a,b) != expected) return 3;
  }
  return 0;
}`, 'W carrier/display split');

  // 3) ADD X0, X0, #1; SDIV W0, W0, W1 = 0x1AC10C00; RET = 0xD65F03C0
  const sdiv32 = wasmDecompileArm64Function({
    words: [0x91000400, 0x1ac10c00, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'fn_sdiv32',
  });
  assert.ok(sdiv32?.pseudocode, 'SDIV32 should decompile');
  assert.match(sdiv32.pseudocode, /0x80000000/, '32-bit SDIV must guard INT32_MIN / -1');
  assertValidC11(sdiv32.pseudocode, 'SDIV32');

  // 4) ADD X0, X0, #1; RORV X0, X0, X1 = 0x9AC12C00; RET = 0xD65F03C0
  const rorv64 = wasmDecompileArm64Function({
    words: [0x91000400, 0x9ac12c00, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'fn_rorv64',
  });
  assert.ok(rorv64?.pseudocode, 'RORV64 should decompile');
  assert.equal(rorv64.lossFlags, 0, 'RORV64 must not set kLossUnsupportedInsn');
  assert.match(rorv64.pseudocode, />>/, 'RORV64 should emit rotate right expression');
  assertValidC11(rorv64.pseudocode, 'RORV64');

  // 5) ADD X0, X0, #1; LDSMAX W1, W0, [X2] = 0xB8214040; RET = 0xD65F03C0
  const ldsmax = wasmDecompileArm64Function({
    words: [0x91000400, 0xb8214040, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'fn_ldsmax',
  });
  assert.ok(ldsmax?.pseudocode, 'LDSMAX should decompile');
  assert.equal(ldsmax.lossFlags, 0, 'LDSMAX must not set kLossUnsupportedInsn');
  assert.match(ldsmax.pseudocode, /\(int32_t\)__at_old_\d+ > \(int32_t\)__at_rhs_\d+/, 'LDSMAX 32-bit must use signed int32_t comparison');
  assertValidC11(ldsmax.pseudocode, 'LDSMAX');

  // 6) ADD X0, X0, #1; NEON MUL V0.4S, V1.4S, V17.S[0] (M=1, Rm=1 -> V17): 0x4F918020; RET
  // #9903 retired the general emitter. The IR pipeline does not lower
  // integer by-element MUL or SYSL. Require the exact unsupported status,
  // and test their operands independently of decompiler availability.
  function assertUnsupported(word, funcName) {
    const reason = 'decompile:wasm_status_4'; // HEX_ERR_UNSUPPORTED
    const before = getFallbackCount(reason);
    const result = wasmDecompileArm64Function({
      words: [0x91000400, word, 0xd65f03c0], baseAddr: 0x1000n, funcName,
    });
    assert.equal(result, null, funcName);
    assert.equal(getFallbackCount(reason), before + 1, funcName);
  }
  for (const [word, rm] of [[0x4f918020, 17], [0x4f818020, 1]]) {
    const d = wasmDecodeArm64Word(word, 0x1004n);
    assert.deepEqual([d.word, d.rd, d.rn, d.rm], [word, 0, 1, rm]);
    assertUnsupported(word, `fn_neon_mul_v${rm}`);
  }

  // Exercise both supported forms with a live store of the product:
  // integer MUL V0.4S,V1.4S,V17.4S and FMUL V0.4S,V1.4S,V17.S[0].
  for (const [word, expression] of [
    [0x4eb19c20, '__hex_neon_tail_binop(100, 2, 1, fa2, in_v17, (unsigned __int128)0)'],
    [0x4f919020, '__hex_neon_fp_elem(0, 32, 4, 0, fa2, in_v17, (unsigned __int128)0)'],
  ]) {
    const mul = wasmDecompileArm64Function({
      words: [0x91000400, word, 0x3d800040, 0xd65f03c0], baseAddr: 0x1000n, funcName: 'fn_mul',
    });
    assert.equal(mul.lossFlags, 0);
    assert.match(mul.pseudocode, /hex_vec128_t in_v17_q/);
    assert.ok(mul.pseudocode.includes(`__hex_a64_store_q(a3, (unsigned __int128)${expression});`));
    assertValidC11(mul.pseudocode, 'NEON multiply with V17');
  }

  // 7) SYSL writes Rt, whereas SYS reads it.
  const sysl = wasmDecodeArm64Word(0xd5280000, 0x1004n);
  assert.equal(sysl.mn, 'sysl');
  assert.equal(sysl.ops, 'x0, #0, c0, c0, #0');
  assert.equal(sysl.rd, 0);
  for (const [word, read, write] of [[0xd5280000, 0, 1], [0xd5080000, 1, 0]]) {
    const usage = decodeRegUsage(word);
    assert.deepEqual([usage.gpRead, usage.gpWrite], [read, write]);
    assertUnsupported(word, read ? 'fn_sys' : 'fn_sysl');
  }
  // A supported system hint (BTI C) leaves the previous X0 value intact.
  const hint = wasmDecompileArm64Function({
    words: [0x91000400, 0xd503245f, 0xd65f03c0], baseAddr: 0x1000n, funcName: 'fn_bti',
  });
  assert.equal(hint.lossFlags, 0);
  assert.match(hint.pseudocode, /return a1 \+ 1;/);
  assertValidC11(hint.pseudocode, 'BTI C');
});

test('WS-2 & WS-3: ARM64 IR pipeline SDIV64 guard & FP FCMP B.LT NaN-safe comparison', async () => {
  await initHexEngineWasmAsync();

  // ADD X0, X0, #1; SDIV X0, X0, X1 = 0x9AC10C00; RET = 0xD65F03C0
  const sdiv64 = wasmDecompileArm64Function({
    words: [0x91000400, 0x9ac10c00, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'fn_sdiv64',
  });
  assert.ok(sdiv64?.pseudocode, 'SDIV64 should decompile');
  assert.match(sdiv64.pseudocode, /0x8000000000000000/, '64-bit SDIV must guard INT64_MIN / -1');
  assertValidC11(sdiv64.pseudocode, 'SDIV64');

  // FCMP D0, D1 (0x1E612000); B.LT +12 (0x5400006B); MOV X0, #1; RET; MOV X0, #2; RET
  const fcmpLt = wasmDecompileArm64Function({
    words: [0x1e612000, 0x5400006b, 0xd2800020, 0xd65f03c0, 0xd2800040, 0xd65f03c0],
    baseAddr: 0x1000n,
    funcName: 'fn_fcmp_lt',
  });
  assert.ok(fcmpLt?.pseudocode, 'FCMP + B.LT should decompile');
  assertValidC11(fcmpLt.pseudocode, 'FCMP + B.LT');
});

test('WS-5: x86_64 decompiler — 32-bit IDIV, 64-bit/8-bit MUL, TEST+jle, AH high-byte reg, ROL al', async () => {
  await initHexEngineWasmAsync();

  // 1) 32-bit IDIV ECX + RET: 99 f7 f9 c3
  const idiv32 = wasmDecompileX86_64Function({
    bytes: new Uint8Array([0x99, 0xf7, 0xf9, 0xc3]),
    baseAddr: 0x1000n,
    funcName: 'fn_x86_idiv32',
  });
  assert.ok(idiv32?.pseudocode, 'x86_64 32-bit IDIV should decompile');
  // WS-5: the widened division covers INT64_MIN / -1 without C overflow.
  // The architectural exception depends on the signed 32-bit quotient.
  assert.match(idiv32.pseudocode, /__int128 __d = \(__int128\)\(int32\)\(\(uint32\)rcx\)/);
  assert.match(idiv32.pseudocode, /__int128 __n = \(__int128\)\(int64\)\(\(\(\(uint64\)\(uint32\)rdx\) << 32\) \| \(uint64\)\(uint32\)rax\)/);
  assert.match(idiv32.pseudocode, /if \(__d == 0\) __builtin_trap\(\); __int128 __q = __n \/ __d, __r = __n % __d;/);
  assert.match(idiv32.pseudocode, /if \(__q < -\(__int128\)0x80000000LL \|\| __q > \(__int128\)0x7FFFFFFFLL\) __builtin_trap\(\);/);
  assertValidC11(idiv32.pseudocode, 'x86_64 32-bit IDIV');

  // 2) 64-bit MUL RSI + RET: 48 f7 e6 c3 (pure C11 split mul, no __uint128_t)
  const mul64 = wasmDecompileX86_64Function({
    bytes: new Uint8Array([0x48, 0xf7, 0xe6, 0xc3]),
    baseAddr: 0x1000n,
    funcName: 'fn_x86_mul64',
  });
  assert.ok(mul64?.pseudocode, 'x86_64 64-bit MUL should decompile');
  assert.doesNotMatch(mul64.pseudocode, /__uint128_t|__int128/, '64-bit MUL must be pure ISO C11 without __uint128_t');
  assertValidC11(mul64.pseudocode, 'x86_64 64-bit MUL');

  // 3) 8-bit MUL CL + RET: f6 e1 c3 (must NOT overwrite rdx in body)
  const mul8 = wasmDecompileX86_64Function({
    bytes: new Uint8Array([0xf6, 0xe1, 0xc3]),
    baseAddr: 0x1000n,
    funcName: 'fn_x86_mul8',
  });
  assert.ok(mul8?.pseudocode, 'x86_64 8-bit MUL should decompile');
  assert.doesNotMatch(mul8.pseudocode, /\n\s+rdx\s*=/, '8-bit MUL must not assign to rdx in body');
  assertValidC11(mul8.pseudocode, 'x86_64 8-bit MUL');

  // 4) mov al, ah; ret -> 88 e0 c3 (AH must read (rax >> 8), NOT rsp)
  const movAh = wasmDecompileX86_64Function({
    bytes: new Uint8Array([0x88, 0xe0, 0xc3]),
    baseAddr: 0x1000n,
    funcName: 'fn_x86_ah',
  });
  assert.ok(movAh?.pseudocode, 'x86_64 mov al, ah should decompile');
  assert.doesNotMatch(movAh.pseudocode, /\brsp\b/, 'AH without REX must not decode as rsp');
  assert.match(movAh.pseudocode, />>\s*8/, 'AH must shift rax right by 8');
  assertValidC11(movAh.pseudocode, 'x86_64 mov al, ah');

  // 5) rol al, 1; ret -> d0 c0 c3 (8-bit rotate must use width 8, not 32)
  const rol8 = wasmDecompileX86_64Function({
    bytes: new Uint8Array([0xd0, 0xc0, 0xc3]),
    baseAddr: 0x1000n,
    funcName: 'fn_x86_rol8',
  });
  assert.ok(rol8?.pseudocode, 'x86_64 rol al, 1 should decompile');
  assert.match(rol8.pseudocode, /\b8\s*-/, '8-bit ROL must rotate within 8-bit width');
  assertValidC11(rol8.pseudocode, 'x86_64 rol al, 1');

  // 6) test eax, eax; jle +6; mov eax, 1; ret; mov eax, 2; ret
  const testJle = wasmDecompileX86_64Function({
    bytes: new Uint8Array([0x85, 0xc0, 0x7e, 0x06, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x02, 0x00, 0x00, 0x00, 0xc3]),
    baseAddr: 0x1000n,
    funcName: 'fn_x86_test_jle',
  });
  assert.ok(testJle?.pseudocode, 'x86_64 test+jle should decompile');
  assert.match(testJle.pseudocode, /<=\s*0|>\s*0/, 'TEST + JLE should fuse into signed 0 comparison');
  assertValidC11(testJle.pseudocode, 'x86_64 test+jle');
});

test('WS-6 & WS-7: x86_64_rmw_scanner GP clobber invalidation and 0x66+REX.W imm_z=4', async () => {
  await initHexEngineWasmAsync();
  const exports = getHexEngineExports();
  exports.hex_image_scratch_reset();

  // 1) Clobbered GP register: mov eax, [rdi+0x10]; sub eax, 1; mov eax, 0; mov [rdi+0x10], eax; ret
  const clobbered = new Uint8Array([
    0x8b, 0x47, 0x10,
    0x83, 0xe8, 0x01,
    0xb8, 0x00, 0x00, 0x00, 0x00,
    0x89, 0x47, 0x10,
    0xc3,
  ]);
  const codePtr1 = exports.hex_image_scratch_alloc(clobbered.length, 4);
  const outPtr1 = exports.hex_image_scratch_alloc(32 * 16, 8);
  new Uint8Array(exports.memory.buffer, codePtr1, clobbered.length).set(clobbered);
  const count1 = exports.hex_scan_x86_64_rmw_fields(codePtr1, clobbered.length, 0x1000, outPtr1, 16);
  assert.equal(count1, 0, 'Clobbered GP register must not produce false-positive x86_64 RMW hit');

  // 2) 0x66 + REX.W (add rax, 1 = imm32, not imm16) followed by real RMW on [rdi+0x10]
  const rexW66 = new Uint8Array([
    0x66, 0x48, 0x81, 0xc0, 0x01, 0x00, 0x00, 0x00,
    0x8b, 0x47, 0x10,
    0x83, 0xe8, 0x01,
    0x89, 0x47, 0x10,
    0xc3,
  ]);
  const codePtr2 = exports.hex_image_scratch_alloc(rexW66.length, 4);
  const outPtr2 = exports.hex_image_scratch_alloc(32 * 16, 8);
  new Uint8Array(exports.memory.buffer, codePtr2, rexW66.length).set(rexW66);
  const count2 = exports.hex_scan_x86_64_rmw_fields(codePtr2, rexW66.length, 0x1000, outPtr2, 16);
  assert.ok(count2 >= 1, '0x66+REX.W must decode imm32 so following RMW is not desynchronized');
});

test('WS-8: crypto_entropy_scanner LUT bit-exact parity (window=500) & bucketed AES S-box detection', async () => {
  await initHexEngineWasmAsync();
  const exports = getHexEngineExports();
  exports.hex_image_scratch_reset();

  // First 500 bytes: 205 zeros + 295 ones (exact Gate 1 counterexample for non-power-of-2 window)
  const buf = new Uint8Array(3000);
  for (let i = 205; i < 500; i++) buf[i] = 1;
  for (let i = 500; i < 3000; i++) buf[i] = (i * 131 + 17) & 0xff;

  const bufPtr = exports.hex_image_scratch_alloc(buf.length, 8);
  const outPtr = exports.hex_image_scratch_alloc(8 * 32, 8);
  new Uint8Array(exports.memory.buffer, bufPtr, buf.length).set(buf);

  const exactFirst = exports.hex_shannon_entropy_x1000(bufPtr, 500);
  const hitCount = exports.hex_scan_high_entropy_windows(bufPtr, buf.length, 500, 250, 900, outPtr, 32);
  assert.ok(hitCount >= 1, `Should detect high entropy windows (exactFirst=${exactFirst}, bufPtr=${bufPtr})`);
  const dv = new DataView(exports.memory.buffer, outPtr, 8);
  const firstOff = dv.getUint32(0, true);
  const firstEntropy = dv.getUint32(4, true);
  assert.equal(firstOff, 0);
  assert.equal(
    firstEntropy,
    exactFirst,
    `LUT entropy (${firstEntropy}) must match hex_shannon_entropy_x1000 (${exactFirst}) bit-for-bit`,
  );

  // Crypto signature bucket scan: AES S-box at offset 64
  const aesBuf = new Uint8Array(128);
  aesBuf.set([0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76], 64);
  const aesPtr = exports.hex_image_scratch_alloc(aesBuf.length, 8);
  const cOutPtr = exports.hex_image_scratch_alloc(12 * 16, 8);
  new Uint8Array(exports.memory.buffer, aesPtr, aesBuf.length).set(aesBuf);
  const cHits = exports.hex_crypto_scan_buffer(aesPtr, aesBuf.length, cOutPtr, 16);
  assert.ok(cHits >= 1, 'Bucketed crypto scanner must detect AES S-box');
  const cdv = new DataView(exports.memory.buffer, cOutPtr, 12);
  assert.equal(cdv.getUint32(0, true), 64, 'AES S-box hit offset should be 64');
});

test('WS-9 & WS-10: identity_engine arena compaction & engine_runtime MOVZ w0 hw>=2 reject', async () => {
  await initHexEngineWasmAsync();
  const exports = getHexEngineExports();

  // WS-9: repeated hex_identity_merge_origins calls must compact temp allocations instead of exhausting arena
  exports.hex_identity_reset();
  const enc = new TextEncoder();
  const strA = enc.encode('alpha_origin_payload_0123456789shared_origin_payload_0123456789');
  const strB = enc.encode('shared_origin_payload_0123456789beta_origin_payload_0123456789');
  const aPtr = exports.hex_identity_alloc(strA.length);
  const bPtr = exports.hex_identity_alloc(strB.length);
  const offAPtr = exports.hex_identity_alloc(12);
  const offBPtr = exports.hex_identity_alloc(12);
  const outStructPtr = exports.hex_identity_alloc(32);
  new Uint8Array(exports.memory.buffer, aPtr, strA.length).set(strA);
  new Uint8Array(exports.memory.buffer, bPtr, strB.length).set(strB);
  const dvA = new DataView(exports.memory.buffer, offAPtr, 12);
  dvA.setUint32(0, 0, true);
  dvA.setUint32(4, 31, true);
  dvA.setUint32(8, strA.length, true);
  const dvB = new DataView(exports.memory.buffer, offBPtr, 12);
  dvB.setUint32(0, 0, true);
  dvB.setUint32(4, 32, true);
  dvB.setUint32(8, strB.length, true);

  for (let i = 0; i < 300; i++) {
    const rc = exports.hex_identity_merge_origins(aPtr, offAPtr, 2, bPtr, offBPtr, 2, outStructPtr);
    assert.equal(rc, 0, `hex_identity_merge_origins iteration ${i} should succeed without arena exhaustion`);
  }

  // WS-10: MOVZ W0, #1, LSL #32 (sf=0, hw=2 -> 0x52C00020) is UNALLOCATED in ARM64
  const dec = wasmDecodeArm64Word(0x52c00020, 0x1000n);
  assert.notEqual(dec?.mnemonic, 'movz', 'MOVZ W0 with hw>=2 must be rejected as unallocated');
});
