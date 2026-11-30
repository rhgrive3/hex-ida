import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(__dirname, '../wasm/hex_engine.wasm');

async function loadWasmExports() {
  const bytes = fs.readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports;
}

function decompileArm64IrPipeline(ex, words, baseAddr, funcName) {
  ex.hex_engine_scratch_reset();
  const codePtr = ex.hex_engine_scratch_alloc(words.length * 4);
  assert.ok(codePtr !== 0, 'codePtr alloc failed');
  const nameBytes = new TextEncoder().encode(funcName);
  const namePtr = ex.hex_engine_scratch_alloc(nameBytes.length + 1);
  assert.ok(namePtr !== 0, 'namePtr alloc failed');

  const dv = new DataView(ex.memory.buffer);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(codePtr + i * 4, words[i] >>> 0, true);
  }
  const u8 = new Uint8Array(ex.memory.buffer);
  u8.set(nameBytes, namePtr);
  u8[namePtr + nameBytes.length] = 0;

  // emitFlags = 0 (HEX_EMIT_FLAG_NONE) enables try_emit_arm64_ir_pipeline
  const rc = ex.hex_engine_decompile_arm64(
    codePtr,
    words.length,
    BigInt(baseAddr),
    namePtr,
    nameBytes.length,
    0,
  );
  assert.equal(rc, 0, `hex_engine_decompile_arm64 returned ${rc}`);
  const ptr = ex.hex_engine_decompile_get_text_ptr();
  const len = ex.hex_engine_decompile_get_text_len();
  return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, len));
}

test('R15-T03-1: arm64_ir_pipeline decodes 64-bit SDIV via SSA-IR instead of bailing to general fallback', async () => {
  const ex = await loadWasmExports();
  // ADD X0, X0, #1; SDIV X0, X0, X1; ADD X0, X0, #2; RET
  const cSdiv = decompileArm64IrPipeline(ex, [0x91000400, 0x9AC10C00, 0x91000800, 0xD65F03C0], 0x1000n, 'test_sdiv64');
  // ADD X0, X0, #1; UDIV X0, X0, X1; ADD X0, X0, #2; RET
  const cUdiv = decompileArm64IrPipeline(ex, [0x91000400, 0x9AC10800, 0x91000800, 0xD65F03C0], 0x1000n, 'test_udiv64');

  // Must NOT bail out to arm64_general_emit register-file fallback ("uint64 x0 = a1;")
  assert.equal(cSdiv.includes('uint64 x0 = a1;'), false, `SDIV64 bailed out to general fallback:\n${cSdiv}`);
  // Must emit SSA-IR signed 64-bit division with INT64_MIN / -1 and division-by-zero guards
  assert.match(cSdiv, /\(int64_t\)/, `SDIV64 must emit signed int64_t cast:\n${cSdiv}`);
  assert.match(cSdiv, /\s\/\s/, `SDIV64 must emit division operator:\n${cSdiv}`);
  // UDIV64 must stay unsigned in SSA-IR
  assert.equal(cUdiv.includes('uint64 x0 = a1;'), false, `UDIV64 bailed out:\n${cUdiv}`);
  assert.equal(cUdiv.includes('(int64_t)'), false, `UDIV64 must remain unsigned:\n${cUdiv}`);
});

test('R15-T03-1: arm64_ir_pipeline decodes 32-bit SDIV via SSA-IR with signed 32-bit semantics', async () => {
  const ex = await loadWasmExports();
  // ADD W0, W0, #1; SDIV W0, W0, W1; ADD W0, W0, #2; RET
  const cSdiv = decompileArm64IrPipeline(ex, [0x11000400, 0x1AC10C00, 0x11000800, 0xD65F03C0], 0x2000n, 'test_sdiv32');
  // ADD W0, W0, #1; UDIV W0, W0, W1; ADD W0, W0, #2; RET
  const cUdiv = decompileArm64IrPipeline(ex, [0x11000400, 0x1AC10800, 0x11000800, 0xD65F03C0], 0x2000n, 'test_udiv32');

  assert.equal(cSdiv.includes('uint64 x0 = a1;'), false, `SDIV32 bailed out to general fallback:\n${cSdiv}`);
  assert.match(cSdiv, /\(int32_t\)/, `SDIV32 must emit signed int32_t cast:\n${cSdiv}`);
  assert.match(cSdiv, /\s\/\s/, `SDIV32 must emit division operator:\n${cSdiv}`);
  assert.equal(cUdiv.includes('uint64 x0 = a1;'), false, `UDIV32 bailed out:\n${cUdiv}`);
  assert.equal(cUdiv.includes('(int32_t)'), false, `UDIV32 must remain unsigned:\n${cUdiv}`);
});
