/** REG-BRIDGE-DECODE-VIEW-CHURN: batch decoders share views per chunk, and the
 *  sharing changes neither rows nor behaviour when WASM memory grows. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  wasmDecodeArm64Batch, wasmDecodeArm64Word, wasmDecodeRiscv64Batch, wasmDecodeX86_64Batch,
} from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

const WORDS = Uint32Array.from({ length: 6000 }, (_, i) => [
  0xd503201f, 0xa9bf7bfd, 0x910003fd, 0x94000010, 0xf9400008, 0x54000040, 0xd65f03c0, 0xffffffff,
][i % 8]);
const X86 = Uint8Array.from({ length: 6000 }, (_, i) => [0x48, 0x89, 0xe5, 0x90, 0xc3][i % 5]);
const RISCV = Uint8Array.from({ length: 6000 }, (_, i) => [0x13, 0x05, 0xa0, 0x00][i % 4]);

function countDataViews(run) {
  const Native = globalThis.DataView;
  let count = 0;
  globalThis.DataView = class extends Native {
    constructor(...args) { super(...args); count += 1; }
  };
  try { return { rows: run(), count }; } finally { globalThis.DataView = Native; }
}

for (const [name, run] of [
  ['ARM64', () => wasmDecodeArm64Batch(WORDS, 0x1000n)],
  ['x86-64', () => wasmDecodeX86_64Batch(X86, 0x1000n)],
  ['RISC-V', () => wasmDecodeRiscv64Batch(RISCV, 0x1000n)],
]) {
  test(`${name} batch decode builds views per chunk, not per row`, () => {
    const { rows, count } = countDataViews(run);
    assert.ok(rows.length > 1000);
    assert.ok(count <= 4, `${count} DataViews for ${rows.length} rows`);
  });

  test(`${name} rows survive memory growth and do not alias WASM memory`, () => {
    const first = run();
    const copy = structuredClone(first);
    getHexEngineExports().memory.grow(1);
    const second = run();
    assert.deepEqual(second, first);
    assert.deepEqual(first, copy);
  });
}

test('growth between the WASM call and the read uses the new buffer', () => {
  const ex = getHexEngineExports();
  const expected = wasmDecodeArm64Batch(WORDS.slice(0, 8), 0x1000n);
  assert.deepEqual(expected.map((row) => row.mn).slice(0, 2), ['nop', 'stp']);
  for (let i = 0; i < 8; i += 1) {
    ex.memory.grow(1);
    assert.deepEqual(wasmDecodeArm64Word(WORDS[i], 0x1000n + BigInt(i * 4)), expected[i]);
  }
});
