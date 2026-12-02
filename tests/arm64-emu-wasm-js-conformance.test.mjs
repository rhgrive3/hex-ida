import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import {
  MiniArm64Emu,
  HEX_EMU_PROT,
  HEX_EMU_STOP_REASON,
} from '../js/targets/architecture/arm64/mini-arm64-emu.js';

const FIXTURE_URL = new URL('./fixtures/emu-vectors/arm64-fp-simd.jsonl', import.meta.url);

const ARM64_RET_WORD = 0xd65f03c0;
const WASM_STATE_SIZE = 0x1138;
const WASM_STACK_OFFSET = 0x138;
const WASM_STACK_SIZE = 0x1000;
const WASM_STACK_BASE = 0x00007fff0000f000n;
const WASM_STACK_TOP = WASM_STACK_BASE + BigInt(WASM_STACK_SIZE);

const HEX_OK = 0;

// Mirrors cpp/include/hex_deobf.hpp HexArm64EmuFault
const WASM_FAULT_NAME = Object.freeze({
  0: 'NONE',
  1: 'NONE', // HEX_ARM64_FAULT_HALTED_RET -> clean return via sentinel LR
  2: 'STEP_LIMIT',
  3: 'PC_OOB',
  4: 'MEM_OOB',
  5: 'UNSUPPORTED_INSN',
  6: 'INVALID_ARG',
});

// Mirrors js/targets/architecture/arm64/mini-arm64-emu.js HEX_EMU_STOP_REASON
const JS_STOP_TO_FAULT_NAME = Object.freeze({
  [HEX_EMU_STOP_REASON.RETURN_OK]: 'NONE',
  [HEX_EMU_STOP_REASON.STEP_LIMIT]: 'STEP_LIMIT',
  [HEX_EMU_STOP_REASON.PAGE_LIMIT]: 'PAGE_LIMIT',
  [HEX_EMU_STOP_REASON.EXT_CALL]: 'EXT_CALL',
  [HEX_EMU_STOP_REASON.SYSCALL_SYS]: 'SYSCALL_SYS',
  [HEX_EMU_STOP_REASON.UNINIT_READ]: 'MEM_OOB',
  [HEX_EMU_STOP_REASON.UNSUPPORTED_INSN]: 'UNSUPPORTED_INSN',
  [HEX_EMU_STOP_REASON.CALL_DEPTH]: 'CALL_DEPTH',
});

const VALID_FAULTS = new Set([
  'NONE',
  'STEP_LIMIT',
  'PC_OOB',
  'MEM_OOB',
  'UNSUPPORTED_INSN',
  'INVALID_ARG',
]);

const HEX32_RE = /^0x[0-9a-f]{8}$/i;
const HEX64_RE = /^0x[0-9a-f]{1,16}$/i;
const HEX128_RE = /^0x[0-9a-f]{32}$/i;
const HEX_BYTES_RE = /^0x([0-9a-f]{2})+$/i;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseHexBytes(hexStr) {
  assert.match(hexStr, HEX_BYTES_RE, `Expected even-length hex byte string, got ${hexStr}`);
  const body = hexStr.slice(2);
  const out = new Uint8Array(body.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(body.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes) {
  let out = '0x';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function encodeWords(words) {
  const buf = new Uint8Array(words.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < words.length; i += 1) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
  return buf;
}

function packNzcv(flags) {
  return (
    ((flags.N ? 1 : 0) << 31)
    | ((flags.Z ? 1 : 0) << 30)
    | ((flags.C ? 1 : 0) << 29)
    | ((flags.V ? 1 : 0) << 28)
  ) >>> 0;
}

function unpackNzcv(nzcv) {
  const u = nzcv >>> 0;
  return {
    N: (u >>> 31) & 1,
    Z: (u >>> 30) & 1,
    C: (u >>> 29) & 1,
    V: (u >>> 28) & 1,
  };
}

function loadVectors() {
  const raw = fs.readFileSync(FIXTURE_URL, 'utf8');
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.map((line, idx) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`Invalid JSON on line ${idx + 1}: ${err.message}`);
    }
  });
}

function runVectorWasm(ex, vec) {
  const insnWord = Number.parseInt(vec.insn_hex, 16) >>> 0;
  const codeBytes = encodeWords([insnWord, ARM64_RET_WORD]);
  const base = ex.hex_deobf_scratch_ptr() >>> 0;
  const statePtr = base;
  const codePtr = (base + WASM_STATE_SIZE + 7) & ~7;

  const memU8 = new Uint8Array(ex.memory.buffer);
  memU8.set(codeBytes, codePtr);

  const entryVa = BigInt(vec.pc);
  const initSt = ex.hex_arm64_emu_init(statePtr, entryVa, entryVa, codeBytes.length, 64);
  assert.equal(initSt, HEX_OK, `${vec.id}: hex_arm64_emu_init failed (${initSt})`);

  const dv = new DataView(ex.memory.buffer);
  for (const [regStr, hexVal] of Object.entries(vec.init.x)) {
    const regIdx = Number(regStr);
    dv.setBigUint64(statePtr + regIdx * 8, BigInt.asUintN(64, BigInt(hexVal)), true);
  }
  dv.setBigUint64(statePtr + 0xf8, BigInt.asUintN(64, BigInt(vec.init.sp)), true);
  dv.setUint32(statePtr + 0x108, Number.parseInt(vec.init.nzcv, 16) >>> 0, true);

  for (const [addrHex, bytesHex] of Object.entries(vec.init.mem)) {
    const addr = BigInt(addrHex);
    const bytes = parseHexBytes(bytesHex);
    assert.ok(
      addr >= WASM_STACK_BASE && addr + BigInt(bytes.length) <= WASM_STACK_TOP,
      `${vec.id}: init.mem address ${addrHex} outside WASM stack window`,
    );
    const off = Number(addr - WASM_STACK_BASE);
    new Uint8Array(ex.memory.buffer, statePtr + WASM_STACK_OFFSET + off, bytes.length).set(bytes);
  }

  const runSt = ex.hex_arm64_emu_run(statePtr, codePtr, codeBytes.length);
  const dvOut = new DataView(ex.memory.buffer);

  const x = {};
  for (let i = 0; i < 31; i += 1) {
    x[String(i)] = dvOut.getBigUint64(statePtr + i * 8, true);
  }
  const sp = dvOut.getBigUint64(statePtr + 0xf8, true);
  const nzcv = dvOut.getUint32(statePtr + 0x108, true);
  const faultCode = dvOut.getUint32(statePtr + 0x114, true);
  const fault = WASM_FAULT_NAME[faultCode] ?? `UNKNOWN_${faultCode}`;

  const memOut = {};
  if (vec.expect.mem) {
    for (const [addrHex, expBytesHex] of Object.entries(vec.expect.mem)) {
      const addr = BigInt(addrHex);
      const len = parseHexBytes(expBytesHex).length;
      const off = Number(addr - WASM_STACK_BASE);
      const slice = new Uint8Array(ex.memory.buffer, statePtr + WASM_STACK_OFFSET + off, len).slice();
      memOut[addrHex] = bytesToHex(slice);
    }
  }

  return { status: runSt, faultCode, fault, x, sp, nzcv, mem: memOut };
}

function runVectorJs(vec) {
  const insnWord = Number.parseInt(vec.insn_hex, 16) >>> 0;
  const codeBytes = encodeWords([insnWord, ARM64_RET_WORD]);
  const entryVa = BigInt(vec.pc);

  const initialRegs = { 31: BigInt(vec.init.sp) };
  for (const [regStr, hexVal] of Object.entries(vec.init.x)) {
    initialRegs[Number(regStr)] = BigInt(hexVal);
  }

  const initNzcv = Number.parseInt(vec.init.nzcv, 16) >>> 0;
  const cfg = {
    entryVa,
    maxSteps: 64,
    initialRegs,
  };
  if (initNzcv !== 0) {
    cfg.initialFlags = unpackNzcv(initNzcv);
  }

  const emu = new MiniArm64Emu(
    [{ va: entryVa, bytes: codeBytes, prot: HEX_EMU_PROT.R | HEX_EMU_PROT.X }],
    [],
    cfg,
  );

  for (const [addrHex, bytesHex] of Object.entries(vec.init.mem)) {
    const addr = BigInt(addrHex);
    const bytes = parseHexBytes(bytesHex);
    for (let i = 0; i < bytes.length; i += 1) {
      assert.equal(emu.writeByte(addr + BigInt(i), bytes[i]), true);
    }
  }

  const res = emu.run();

  const x = {};
  for (let i = 0; i < 31; i += 1) {
    x[String(i)] = emu.gpr[i];
  }
  const sp = emu.gpr[31];
  const nzcv = packNzcv(res.flags);
  const fault = JS_STOP_TO_FAULT_NAME[res.stopReason] ?? `UNKNOWN_${res.stopReason}`;

  const memOut = {};
  if (vec.expect.mem) {
    for (const [addrHex, expBytesHex] of Object.entries(vec.expect.mem)) {
      const addr = BigInt(addrHex);
      const len = parseHexBytes(expBytesHex).length;
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        const b = emu.readByte(addr + BigInt(i));
        assert.notEqual(b, null, `${vec.id}: JS readByte returned null at ${addrHex}+${i}`);
        buf[i] = b;
      }
      memOut[addrHex] = bytesToHex(buf);
    }
  }

  return { stopReason: res.stopReason, fault, x, sp, nzcv, mem: memOut };
}

test('arm64-fp-simd.jsonl: schema validity and unique IDs', () => {
  const vectors = loadVectors();
  assert.ok(vectors.length > 0, 'Fixture must contain at least one vector');

  const seenIds = new Set();
  for (let i = 0; i < vectors.length; i += 1) {
    const vec = vectors[i];
    const tag = `line ${i + 1} (${vec?.id ?? 'unknown'})`;
    assert.ok(isPlainObject(vec), `${tag}: vector must be a JSON object`);

    assert.equal(typeof vec.id, 'string', `${tag}: id must be string`);
    assert.ok(vec.id.trim().length > 0, `${tag}: id must be non-empty`);
    assert.ok(!seenIds.has(vec.id), `${tag}: duplicate id "${vec.id}"`);
    seenIds.add(vec.id);

    assert.equal(typeof vec.category, 'string', `${tag}: category must be string`);
    assert.ok(vec.category.trim().length > 0, `${tag}: category must be non-empty`);
    assert.ok(vec.phase === 'P0' || vec.phase === 'P7', `${tag}: invalid phase "${vec.phase}"`);

    assert.equal(typeof vec.insn_hex, 'string', `${tag}: insn_hex must be string`);
    assert.match(vec.insn_hex, HEX32_RE, `${tag}: insn_hex must be 32-bit hex`);
    assert.equal(typeof vec.pc, 'string', `${tag}: pc must be string`);
    assert.match(vec.pc, HEX64_RE, `${tag}: pc must be 64-bit hex`);
    assert.equal(BigInt(vec.pc) & 3n, 0n, `${tag}: pc must be 4-byte aligned`);

    // Validate init block
    assert.ok(isPlainObject(vec.init), `${tag}: init must be object`);
    for (const k of ['x', 'sp', 'nzcv', 'v', 'fpcr', 'fpsr', 'mem']) {
      assert.ok(Object.prototype.hasOwnProperty.call(vec.init, k), `${tag}: init missing "${k}"`);
    }
    assert.ok(isPlainObject(vec.init.x), `${tag}: init.x must be object`);
    for (const [reg, val] of Object.entries(vec.init.x)) {
      const idx = Number(reg);
      assert.ok(Number.isInteger(idx) && idx >= 0 && idx <= 30, `${tag}: invalid init.x reg "${reg}"`);
      assert.match(val, HEX64_RE, `${tag}: invalid init.x[${reg}] "${val}"`);
    }
    assert.match(vec.init.sp, HEX64_RE, `${tag}: invalid init.sp`);
    assert.match(vec.init.nzcv, HEX32_RE, `${tag}: invalid init.nzcv`);
    assert.ok(isPlainObject(vec.init.v), `${tag}: init.v must be object`);
    for (const [vreg, val] of Object.entries(vec.init.v)) {
      const idx = Number(vreg);
      assert.ok(Number.isInteger(idx) && idx >= 0 && idx <= 31, `${tag}: invalid init.v reg "${vreg}"`);
      assert.match(val, HEX128_RE, `${tag}: invalid init.v[${vreg}] "${val}"`);
    }
    assert.match(vec.init.fpcr, HEX32_RE, `${tag}: invalid init.fpcr`);
    assert.match(vec.init.fpsr, HEX32_RE, `${tag}: invalid init.fpsr`);
    assert.ok(isPlainObject(vec.init.mem), `${tag}: init.mem must be object`);
    for (const [addr, bytesHex] of Object.entries(vec.init.mem)) {
      assert.match(addr, HEX64_RE, `${tag}: invalid init.mem addr "${addr}"`);
      assert.match(bytesHex, HEX_BYTES_RE, `${tag}: invalid init.mem bytes "${bytesHex}"`);
    }

    // Validate expect block
    assert.ok(isPlainObject(vec.expect), `${tag}: expect must be object`);
    for (const k of ['x', 'sp', 'nzcv', 'v', 'fpcr', 'fpsr', 'fault']) {
      assert.ok(Object.prototype.hasOwnProperty.call(vec.expect, k), `${tag}: expect missing "${k}"`);
    }
    assert.ok(isPlainObject(vec.expect.x), `${tag}: expect.x must be object`);
    for (const [reg, val] of Object.entries(vec.expect.x)) {
      const idx = Number(reg);
      assert.ok(Number.isInteger(idx) && idx >= 0 && idx <= 30, `${tag}: invalid expect.x reg "${reg}"`);
      assert.match(val, HEX64_RE, `${tag}: invalid expect.x[${reg}] "${val}"`);
    }
    assert.match(vec.expect.sp, HEX64_RE, `${tag}: invalid expect.sp`);
    assert.match(vec.expect.nzcv, HEX32_RE, `${tag}: invalid expect.nzcv`);
    assert.ok(isPlainObject(vec.expect.v), `${tag}: expect.v must be object`);
    for (const [vreg, val] of Object.entries(vec.expect.v)) {
      const idx = Number(vreg);
      assert.ok(Number.isInteger(idx) && idx >= 0 && idx <= 31, `${tag}: invalid expect.v reg "${vreg}"`);
      assert.match(val, HEX128_RE, `${tag}: invalid expect.v[${vreg}] "${val}"`);
    }
    assert.match(vec.expect.fpcr, HEX32_RE, `${tag}: invalid expect.fpcr`);
    assert.match(vec.expect.fpsr, HEX32_RE, `${tag}: invalid expect.fpsr`);
    assert.ok(VALID_FAULTS.has(vec.expect.fault), `${tag}: invalid expect.fault "${vec.expect.fault}"`);
    if (vec.expect.mem !== undefined) {
      assert.ok(isPlainObject(vec.expect.mem), `${tag}: expect.mem must be object when present`);
      for (const [addr, bytesHex] of Object.entries(vec.expect.mem)) {
        assert.match(addr, HEX64_RE, `${tag}: invalid expect.mem addr "${addr}"`);
        assert.match(bytesHex, HEX_BYTES_RE, `${tag}: invalid expect.mem bytes "${bytesHex}"`);
      }
    }
  }
});

test('P0 vectors: bit-exact WASM/JS parity, expected state match, and 2-run determinism', () => {
  const ex = getHexEngineExports();
  assert.ok(ex, 'WASM hex_engine exports must be available');
  assert.equal(typeof ex.hex_arm64_emu_init, 'function');
  assert.equal(typeof ex.hex_arm64_emu_run, 'function');

  const p0Vectors = loadVectors().filter((v) => v.phase === 'P0');
  assert.ok(p0Vectors.length >= 10, `Expected at least 10 P0 vectors, got ${p0Vectors.length}`);

  for (const vec of p0Vectors) {
    const wasmRun1 = runVectorWasm(ex, vec);
    const wasmRun2 = runVectorWasm(ex, vec);
    const jsRun1 = runVectorJs(vec);
    const jsRun2 = runVectorJs(vec);

    // 2-run determinism for WASM and JS
    assert.deepEqual(wasmRun2, wasmRun1, `${vec.id}: WASM execution must be deterministic`);
    assert.deepEqual(jsRun2, jsRun1, `${vec.id}: JS execution must be deterministic`);

    // Fault bit-exact match (WASM == JS == expect)
    assert.equal(wasmRun1.fault, vec.expect.fault, `${vec.id}: WASM fault mismatch`);
    assert.equal(jsRun1.fault, vec.expect.fault, `${vec.id}: JS fault mismatch`);
    assert.equal(wasmRun1.fault, jsRun1.fault, `${vec.id}: WASM vs JS fault mismatch`);

    // SP bit-exact match
    const expSp = BigInt.asUintN(64, BigInt(vec.expect.sp));
    assert.equal(wasmRun1.sp, expSp, `${vec.id}: WASM SP mismatch`);
    assert.equal(jsRun1.sp, expSp, `${vec.id}: JS SP mismatch`);
    assert.equal(wasmRun1.sp, jsRun1.sp, `${vec.id}: WASM vs JS SP mismatch`);

    // NZCV flags bit-exact match
    const expNzcv = Number.parseInt(vec.expect.nzcv, 16) >>> 0;
    assert.equal(wasmRun1.nzcv, expNzcv, `${vec.id}: WASM NZCV mismatch`);
    assert.equal(jsRun1.nzcv, expNzcv, `${vec.id}: JS NZCV mismatch`);
    assert.equal(wasmRun1.nzcv, jsRun1.nzcv, `${vec.id}: WASM vs JS NZCV mismatch`);

    // All 31 GPRs bit-exact parity between WASM and JS
    for (let r = 0; r < 31; r += 1) {
      const k = String(r);
      assert.equal(
        wasmRun1.x[k],
        jsRun1.x[k],
        `${vec.id}: WASM vs JS mismatch on x${r} (wasm=0x${wasmRun1.x[k].toString(16)} js=0x${jsRun1.x[k].toString(16)})`,
      );
    }

    // Expected GPR values bit-exact match
    for (const [regStr, hexVal] of Object.entries(vec.expect.x)) {
      const expVal = BigInt.asUintN(64, BigInt(hexVal));
      assert.equal(
        wasmRun1.x[regStr],
        expVal,
        `${vec.id}: WASM x${regStr} expected ${hexVal}, got 0x${wasmRun1.x[regStr].toString(16)}`,
      );
      assert.equal(
        jsRun1.x[regStr],
        expVal,
        `${vec.id}: JS x${regStr} expected ${hexVal}, got 0x${jsRun1.x[regStr].toString(16)}`,
      );
    }

    // Expected memory writes bit-exact match (for STR/STP etc.)
    if (vec.expect.mem) {
      for (const [addrHex, expBytesHex] of Object.entries(vec.expect.mem)) {
        const expNorm = expBytesHex.toLowerCase();
        assert.equal(wasmRun1.mem[addrHex], expNorm, `${vec.id}: WASM mem[${addrHex}] mismatch`);
        assert.equal(jsRun1.mem[addrHex], expNorm, `${vec.id}: JS mem[${addrHex}] mismatch`);
      }
    }
  }
});

test('P7 vectors: scaffold coverage (NaN/Inf/denormal/FPCR/FPSR/SIMD) and WASM fail-closed UNSUPPORTED_INSN', () => {
  const ex = getHexEngineExports();
  assert.ok(ex, 'WASM hex_engine exports must be available');

  const p7Vectors = loadVectors().filter((v) => v.phase === 'P7');
  assert.ok(p7Vectors.length >= 15, `Expected at least 15 P7 scaffold vectors, got ${p7Vectors.length}`);

  // Verify coverage of required FP special cases, FPCR/FPSR fields, and SIMD categories
  const categories = new Set(p7Vectors.map((v) => v.category));
  for (const requiredCat of [
    'fp-move',
    'fp-arith',
    'fp-fma',
    'fp-sqrt',
    'fp-cmp',
    'fp-nan',
    'fp-inf',
    'fp-denormal',
    'fp-fz-fpcr',
    'simd-arith',
    'simd-dup',
    'simd-logic',
    'simd-mem',
  ]) {
    assert.ok(categories.has(requiredCat), `P7 vectors must include category "${requiredCat}"`);
  }

  // Verify explicit non-zero FPCR and FPSR test vectors exist
  const hasNonZeroFpcr = p7Vectors.some((v) => Number.parseInt(v.init.fpcr, 16) !== 0);
  const hasNonZeroFpsr = p7Vectors.some((v) => Number.parseInt(v.expect.fpsr, 16) !== 0);
  assert.ok(hasNonZeroFpcr, 'P7 vectors must include non-zero FPCR (e.g., FZ/DN) test cases');
  assert.ok(hasNonZeroFpsr, 'P7 vectors must include non-zero FPSR (e.g., IOC/DZC/IDC) expectations');

  // Verify explicit NaN, Inf, and denormal IEEE-754 bit patterns exist in P7 vectors
  const allVValues = p7Vectors.flatMap((v) => [
    ...Object.values(v.init.v),
    ...Object.values(v.expect.v),
  ]);
  const hasNanPattern = allVValues.some((hex) => {
    const low64 = BigInt(hex) & 0xffffffffffffffffn;
    const exp = (low64 >> 52n) & 0x7ffn;
    const frac = low64 & 0xfffffffffffffn;
    return exp === 0x7ffn && frac !== 0n;
  });
  const hasInfPattern = allVValues.some((hex) => {
    const low64 = BigInt(hex) & 0xffffffffffffffffn;
    const exp = (low64 >> 52n) & 0x7ffn;
    const frac = low64 & 0xfffffffffffffn;
    return exp === 0x7ffn && frac === 0n;
  });
  const hasDenormalPattern = allVValues.some((hex) => {
    const low64 = BigInt(hex) & 0xffffffffffffffffn;
    const exp = (low64 >> 52n) & 0x7ffn;
    const frac = low64 & 0xfffffffffffffn;
    return exp === 0n && frac !== 0n;
  });
  assert.ok(hasNanPattern, 'P7 vectors must include IEEE-754 NaN bit pattern');
  assert.ok(hasInfPattern, 'P7 vectors must include IEEE-754 Inf bit pattern');
  assert.ok(hasDenormalPattern, 'P7 vectors must include IEEE-754 denormal bit pattern');

  // Verify every P7 vector fails closed with UNSUPPORTED_INSN (5) on WASM at P0 (deterministically)
  for (const vec of p7Vectors) {
    const run1 = runVectorWasm(ex, vec);
    const run2 = runVectorWasm(ex, vec);
    assert.deepEqual(run2, run1, `${vec.id}: WASM P7 fail-closed behavior must be deterministic`);
    assert.equal(
      run1.faultCode,
      5,
      `${vec.id}: expected WASM HEX_ARM64_FAULT_UNSUPPORTED_INSN (5), got ${run1.faultCode} (${run1.fault})`,
    );
    assert.equal(run1.fault, 'UNSUPPORTED_INSN', `${vec.id}: expected fault UNSUPPORTED_INSN`);
    assert.notEqual(run1.status, HEX_OK, `${vec.id}: expected non-HEX_OK status on UNSUPPORTED_INSN`);
  }
});
