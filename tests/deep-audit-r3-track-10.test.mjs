import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEX_OK = 0;

function writeU32s(memU8, ptr, words) {
  const dv = new DataView(memU8.buffer, memU8.byteOffset + ptr, words.length * 4);
  for (let i = 0; i < words.length; i++) {
    dv.setUint32(i * 4, words[i] >>> 0, true);
  }
}

function decompileArm64Words(ex, words) {
  ex.hex_engine_scratch_reset();
  const byteLen = words.length * 4;
  const codePtr = ex.hex_engine_scratch_alloc(byteLen) >>> 0;
  assert.ok(codePtr > 0);
  writeU32s(new Uint8Array(ex.memory.buffer), codePtr, words);
  const st = ex.hex_engine_decompile_arm64(codePtr, words.length, 0x1000n, 0, 0, 0);
  assert.equal(st, HEX_OK, 'hex_engine_decompile_arm64 must succeed');
  const textPtr = ex.hex_engine_decompile_get_text_ptr() >>> 0;
  const textLen = ex.hex_engine_decompile_get_text_len() >>> 0;
  return new TextDecoder().decode(new Uint8Array(ex.memory.buffer, textPtr, textLen));
}

test('WASM 0-import constraint and size budget', () => {
  const bytes = fs.readFileSync(path.join(ROOT, 'wasm', 'hex_engine.wasm'));
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'hex_engine.wasm must have 0 external imports');
  const gz = gzipSync(bytes, { level: 9 });
  // Current 94-unit WASM engine is ~2,503,442 B raw / ~857,278 B gzip (level 9);
  // enforce realistic bloat-prevention caps with ~8-11% headroom.
  assert.ok(bytes.length <= 3_000_000, `raw wasm size ${bytes.length} exceeds budget`);
  assert.ok(gz.length <= 1_050_000, `gzip wasm size ${gz.length} exceeds budget`);
});

test('R3-T10-1: SIMD/FP LDR D2 and PRFM do not mark live GPR as dead after magic division', () => {
  const ex = getHexEngineExports({ _engine: 'wasm' });

  // Case 1: u32 / 10 magic division with magic_reg = w2 (0xCCCCCCCD), followed by
  //   LDR D2, [X1, #8]  (0xFD400422 — SIMD/FP load to D2, NOT GPR x2!)
  //   ADD X0, X0, X2    (0x8B020000 — uses live GPR x2!)
  //   RET               (0xD65F03C0)
  // Using x8 as intermediate and x0 as final_rd; force general emitter via LDR D2.
  const caseFpLoad = [
    0x529999A2, // movz w2, #0xCCCD
    0x72B99982, // movk w2, #0xCCCC, lsl #16  -> x2 = 0xCCCCCCCD
    0x9BA27C08, // umull x8, w0, w2
    0xD363FD00, // lsr x0, x8, #35  (u32 / 10)
    0xFD400422, // ldr d2, [x1, #8]
    0x8B020000, // add x0, x0, x2
    0xD65F03C0, // ret
  ];
  const cFp = decompileArm64Words(ex, caseFpLoad);
  assert.match(cFp, /0xcccccccd/i, `Live magic_reg x2 must NOT be elided after LDR D2:\n${cFp}`);

  // Case 2: u32 / 10 magic division with magic_reg = w2 (0xCCCCCCCD), followed by
  //   PRFM PLDL2KEEP, [X1] (0xF9800022 — size=3, V=0, opc=2, rn=1, rt=2 prefetch hint!)
  //   ADD X0, X0, X2       (0x8B020000 — uses live GPR x2!)
  //   RET                  (0xD65F03C0)
  const casePrfm = [
    0x529999A2, // movz w2, #0xCCCD
    0x72B99982, // movk w2, #0xCCCC, lsl #16  -> x2 = 0xCCCCCCCD
    0x9BA27C08, // umull x8, w0, w2
    0xD363FD00, // lsr x0, x8, #35
    0xF9800022, // prfm pldl2keep, [x1] (rt=2 is prefetch op, NOT GPR x2)
    0x8B020000, // add x0, x0, x2
    0xD65F03C0, // ret
  ];
  const cPrfm = decompileArm64Words(ex, casePrfm);
  assert.match(cPrfm, /0xcccccccd/i, `Live magic_reg x2 must NOT be elided after PRFM rt=2:\n${cPrfm}`);
});

test('R3-T10-2: tools/validation/phase8/build-corpus.mjs uses deterministic code-point sort (no localeCompare)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/validation/phase8/build-corpus.mjs'), 'utf8');
  assert.equal(src.includes('.localeCompare('), false, 'build-corpus.mjs must not use localeCompare');
  assert.match(src, /left\.id\s*<\s*right\.id\s*\?\s*-1\s*:\s*left\.id\s*>\s*right\.id\s*\?\s*1\s*:\s*0/);
});
