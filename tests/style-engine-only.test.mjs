/** REG-STYLE-ENGINE-ONLY: a style pass that the engine declines is not repeated in JavaScript on ARM64. */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { getFallbackCounts, resetAllTelemetry } from '../js/core/wasm-telemetry.js';

// More text than the engine's scratch budget holds.
const big = ['uint64_t huge(uint64_t a1)', '{', ...Array.from({ length:1200 }, (_, i) => `    *(uint32_t*)((uintptr_t)a1 + ${i * 4}) = (uint32_t)(a1 + ${i}) ^ 0x12345678u;`), '    return a1;', '}'];

test('the engine\'s own text stays when the style pass has no room', () => {
  resetAllTelemetry();
  const out = idaStyleLines(big, { engineOnly:true });
  assert.equal(out.styleSkipped, 'arena-limit');
  assert.equal(out.applied, false);
  assert.deepEqual(out.lines, big);
  assert.deepEqual(getFallbackCounts(), {});
});

test('REG-STYLE-ARENA: the engine has room to style a function of 600 lines', () => {
  const lines = ['uint64_t f(uint64_t a1)', '{', ...big.slice(2, 602), '    return a1;', '}'];
  assert.equal(idaStyleLines(lines, { engineOnly:true }).applied, true);
});

test('an ordinary function is styled as before', () => {
  const lines = ['uint64_t f(void* a1)', '{', '    return *(uint64_t*)((uintptr_t)a1 + 8);', '}'];
  assert.deepEqual(idaStyleLines(lines, { engineOnly:true }), idaStyleLines(lines));
  assert.equal(idaStyleLines(lines, { engineOnly:true }).applied, true);
});

test('the ARM64 screen asks for the engine only', () => {
  const read = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
  assert.match(read('../js/ui/product-base.js'), /engineOnly: engineRequired\(app\)/);
  assert.match(read('../js/ui/decompiler-provenance.js'), /engineOnly: options\.engineOnly === true/);
});
