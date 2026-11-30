import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeX8664Prologue } from '../js/targets/architecture/x86_64/hexsig-norm.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

async function loadWasmExports() {
  const wasmBytes = fs.readFileSync(path.join(repoRoot, 'wasm/hex_engine.wasm'));
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  return instance.exports;
}

function wasmNormalizeX64(ex, codeBytes) {
  ex.hex_engine_scratch_reset();
  const codePtr = ex.hex_engine_scratch_alloc(Math.max(1, codeBytes.length), 8);
  const outNormPtr = ex.hex_engine_scratch_alloc(32, 8);
  const outMaskPtr = ex.hex_engine_scratch_alloc(32, 8);
  const outHashPtr = ex.hex_engine_scratch_alloc(8, 8);
  new Uint8Array(ex.memory.buffer).set(codeBytes, codePtr);
  const status = ex.hex_hexsig_normalize_x64(codePtr, codeBytes.length, outNormPtr, outMaskPtr, outHashPtr);
  assert.equal(status, 0, 'hex_hexsig_normalize_x64 must succeed');
  return {
    pattern: new Uint8Array(ex.memory.buffer, outNormPtr, 32).slice(),
    mask: new Uint8Array(ex.memory.buffer, outMaskPtr, 32).slice(),
  };
}

test('R20-T04-1: JS normalizeX8664Prologue matches C++/WASM hex_hexsig_normalize_x64 bit-for-bit', async () => {
  const ex = await loadWasmExports();

  const cases = [
    {
      name: '0F B6 MOVZX RIP-relative disp32 + RET',
      bytes: new Uint8Array([0x0f, 0xb6, 0x05, 0x78, 0x56, 0x34, 0x12, 0xc3]),
      expectedPattern: new Uint8Array([0x0f, 0xb6, 0x05, 0x00, 0x00, 0x00, 0x00, 0xc3]),
      expectedMask: new Uint8Array([0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff]),
    },
    {
      name: '0F BA BT [rip+disp32], imm8 + CALL rel32',
      bytes: new Uint8Array([0x0f, 0xba, 0x25, 0x11, 0x22, 0x33, 0x44, 0x03, 0xe8, 0xaa, 0xbb, 0xcc, 0xdd]),
      expectedPattern: new Uint8Array([0x0f, 0xba, 0x25, 0x00, 0x00, 0x00, 0x00, 0x03, 0xe8, 0x00, 0x00, 0x00, 0x00]),
      expectedMask: new Uint8Array([0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]),
    },
    {
      name: '0F 44 CMOVE RIP-relative disp32 + RET',
      bytes: new Uint8Array([0x0f, 0x44, 0x05, 0xef, 0xbe, 0xad, 0xde, 0xc3]),
      expectedPattern: new Uint8Array([0x0f, 0x44, 0x05, 0x00, 0x00, 0x00, 0x00, 0xc3]),
      expectedMask: new Uint8Array([0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff]),
    },
    {
      name: 'SIB mod=0 base=5 mandatory disp32 containing 0xE8 + CALL rel32',
      bytes: new Uint8Array([0x8b, 0x04, 0x85, 0x00, 0xe8, 0x00, 0x00, 0xe8, 0x44, 0x33, 0x22, 0x11]),
      expectedPattern: new Uint8Array([0x8b, 0x04, 0x85, 0x00, 0xe8, 0x00, 0x00, 0xe8, 0x00, 0x00, 0x00, 0x00]),
      expectedMask: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]),
    },
    {
      name: '48 C1 E0 03 SHL rax, 3 + 48 8B 05 RIP-relative MOV',
      bytes: new Uint8Array([0x48, 0xc1, 0xe0, 0x03, 0x48, 0x8b, 0x05, 0x78, 0x56, 0x34, 0x12]),
      expectedPattern: new Uint8Array([0x48, 0xc1, 0xe0, 0x03, 0x48, 0x8b, 0x05, 0x00, 0x00, 0x00, 0x00]),
      expectedMask: new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00]),
    },
    {
      name: 'Truncated SIB byte at end of slice',
      bytes: new Uint8Array([0x8b, 0x04]),
    },
    {
      name: 'Truncated SIB disp32 at end of slice',
      bytes: new Uint8Array([0x8b, 0x04, 0x85, 0xe8, 0x01]),
    },
    {
      name: 'Truncated 0F BA RIP-rel disp32 + missing imm8',
      bytes: new Uint8Array([0x0f, 0xba, 0x25, 0x11, 0x22]),
    },
    {
      name: 'Truncated 48 C1 missing imm8',
      bytes: new Uint8Array([0x48, 0xc1, 0xe0]),
    },
  ];

  for (const tc of cases) {
    const jsRes = normalizeX8664Prologue(tc.bytes);
    const wasmRes = wasmNormalizeX64(ex, tc.bytes);
    assert.deepEqual(jsRes.pattern, wasmRes.pattern, `${tc.name}: JS pattern must match WASM`);
    assert.deepEqual(jsRes.mask, wasmRes.mask, `${tc.name}: JS mask must match WASM`);
    if (tc.expectedPattern) {
      assert.deepEqual(jsRes.pattern.subarray(0, tc.bytes.length), tc.expectedPattern, `${tc.name}: expected pattern`);
    }
    if (tc.expectedMask) {
      assert.deepEqual(jsRes.mask.subarray(0, tc.bytes.length), tc.expectedMask, `${tc.name}: expected mask`);
    }
  }
});
