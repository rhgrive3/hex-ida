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

  const expectedTargets = Array.from({ length: blCount }, (_, k) => 0x10000n + BigInt(0x4000 + k) * 4n);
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
  assert.deepEqual([...seenTargets].sort(), [...expectedTargets].sort());
  assert.ok(res && typeof res.pseudocode === 'string' && res.pseudocode.length > 0);
  assert.match(res.pseudocode, /\bdetached_view_regression_test\s*\(/);
  // Callees are declared before the function; count the calls in its body.
  const header = res.pseudocode.search(/\bdetached_view_regression_test\s*\(/);
  const body = res.pseudocode.slice(header).replace(/^[^\n]*\n/, '');
  const callMatches = [...body.matchAll(/\b(sym_[0-9A-Fa-f]+(?:_A*)?)\s*\(/g)].map(m => m[1]);
  assert.equal(callMatches.length, blCount, `all ${blCount} BL calls must appear in decompiled pseudocode`);
  const declared = [...res.pseudocode.slice(0, header).matchAll(/^extern \S+ (sym_[0-9A-Fa-f]+(?:_A*)?)\(\);$/gm)].map(m => m[1]);
  assert.equal(declared.length, blCount, `each of the ${blCount} callees is declared once`);
  assert.deepEqual([...declared].sort(), [...new Set(callMatches)].sort());
  const expectedAddresses = expectedTargets.map(addr => addr.toString(16)).sort();
  const symbolAddresses = callMatches.map(name => name.match(/^sym_([0-9a-f]+)(?:_A*)?$/i)[1].toLowerCase()).sort();
  assert.deepEqual(symbolAddresses, expectedAddresses);
});

test('BL symbol names survive forced memory growth within the resolver', () => {
  resetHexEngineForTest();
  const ex = getHexEngineExports();
  assert.ok(ex);
  const baseAddr = 0x10000n;
  const words = new Array(100).fill(0xd503201f);
  const targets = [];
  for (let k = 0; k < 8; ++k) {
    const idx = 10 + k * 10;
    words[idx] = (0x94000000 | ((0x4000 + k - idx) & 0x03ffffff)) >>> 0;
    targets.push(baseAddr + BigInt(0x4000 + k) * 4n);
  }
  words[words.length - 1] = 0xd65f03c0;
  const seen = new Set();
  let grew = false;
  const before = ex.memory.buffer.byteLength;
  const result = wasmDecompileArm64Function({
    words, baseAddr, funcName: 'forced_growth_symbols',
    symbolFor(target) {
      if (!grew) {
        ex.memory.grow(1);
        grew = true;
      }
      seen.add(target);
      return `sym_${target.toString(16)}`;
    },
  });
  assert.ok(grew && ex.memory.buffer.byteLength > before);
  assert.ok(result?.pseudocode);
  const bodyStart = result.pseudocode.indexOf('{');
  assert.ok(bodyStart >= 0);
  const body = result.pseudocode.slice(bodyStart + 1);
  for (const target of targets) {
    assert.ok(seen.has(target), `resolver skipped ${target.toString(16)}`);
    assert.match(body, new RegExp(`\\bsym_${target.toString(16)}\\s*\\(`, 'i'));
    assert.doesNotMatch(body, new RegExp(`\\bsub_${target.toString(16)}\\s*\\(`, 'i'));
  }
});
