import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wasmDecompileArm64Function,
  resetHexEngineForTest,
} from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

test('wasmDecompileArm64Function does not lose BL symbols when scratch alloc triggers memory.grow', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  assert.ok(ex, 'WASM exports must be available');

  const n = 2000;
  const words = new Array(n).fill(0xd503201f); // NOP
  const blCount = 199;
  for (let k = 0; k < blCount; k += 1) {
    const idx = 10 + k * 10;
    const imm26 = (0x4000 + k - idx) & 0x03ffffff;
    words[idx] = (0x94000000 | imm26) >>> 0;
  }
  words[n - 1] = 0xd65f03c0; // RET

  const seenTargets = [];
  const bytesBefore = ex.memory.buffer.byteLength;
  const res = wasmDecompileArm64Function({
    words,
    baseAddr: 0x10000n,
    funcName: 'detached_view_regression_test',
    symbolFor: (target) => {
      seenTargets.push(target);
      // 500-char symbol * 199 BLs > 64 KiB page, forcing memory.grow mid-loop
      return `sym_${target.toString(16)}_${'A'.repeat(480)}`;
    },
  });
  const bytesAfter = ex.memory.buffer.byteLength;

  assert.ok(bytesAfter > bytesBefore, 'test must trigger WASM memory.grow');
  assert.equal(
    seenTargets.length,
    blCount,
    `all ${blCount} BL targets must be visited even after memory.grow detaches prior TypedArray views`,
  );
  assert.ok(res && typeof res.pseudocode === 'string' && res.pseudocode.length > 0);
  assert.match(res.pseudocode, /\bdetached_view_regression_test\s*\(/);
  const callMatches = res.pseudocode.match(/\b(?:sym|sub)_[0-9A-Fa-f]+\s*\(/g) || [];
  assert.equal(callMatches.length, blCount, `all ${blCount} BL calls must appear in decompiled pseudocode`);
});
