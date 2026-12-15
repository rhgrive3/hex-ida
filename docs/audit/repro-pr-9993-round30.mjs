import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VariableInstructionIndex } from '../../js/viewer/variable-instruction-index.js';

for (const [file, expected] of [
  ['decompiler/ida-stages-wasm-bridge.js', '3b30c7c0dd1d28c0e9def018b44e85bfcb8ab124'],
  ['viewer/variable-instruction-index.js', '40c9b937b5a69ef4d3bb4d2a91d3c818031d703b'],
]) {
  const buf = readFileSync(new URL('../../js/'+file, import.meta.url));
  assert.equal(createHash('sha1').update('blob '+buf.length+'\0').update(buf).digest('hex'), expected, file);
}
// Extracted frameSlotRefMatchesWasm with stubbed hooks and exports.
// Neither getWasmExports gating nor the native matcher is exercised.
const source = readFileSync(new URL('../../js/decompiler/ida-stages-wasm-bridge.js', import.meta.url), 'utf8');
const start = source.indexOf('export function frameSlotRefMatchesWasm(');
const end = source.indexOf('export function frameClassifyLineWasm(', start);
assert.ok(start >= 0 && end > start);
const calls = [];
let resets = 0;
const exportsStub = {
  memory: new WebAssembly.Memory({ initial: 1 }),
  hex_engine_scratch_reset() { resets++; },
  hex_engine_scratch_alloc() { return 8; },
  hex_frame_slot_ref_matches(...args) { calls.push(args); return 1; }
};
const match = Function('getWasmExports', 'textEncoder', 'recordWasmCall', 'recordFallback',
  source.slice(start, end).replace('export ', '') + '\nreturn frameSlotRefMatchesWasm;'
)(() => exportsStub, new TextEncoder(), () => {}, assert.fail);
const limit = 1n << 63n;
for (const off of [NaN, Infinity, -Infinity, null, undefined, '1', true, {}, limit, -limit-1n, Number(limit), -1e30]) {
  assert.equal(match('x', 'sp', off), null);
}
assert.equal(resets, 0);
assert.deepEqual(calls, []);
for (const [off, expected] of [[-limit,-limit],[limit-1n,limit-1n],[0,0n],[-3.9,-3n],[3.9,3n],[2**40,1n<<40n]]) {
  for (const base of ['sp', 'x29']) {
    assert.equal(match('x', base, off), true);
    assert.deepEqual(calls.pop(), [8,1,Number(base==='x29'),expected]);
  }
}
assert.equal(resets, 24);
console.log('24 offset cases passed');

const index = new VariableInstructionIndex({ disassembleAt: assert.fail });
const owner = {}, direct = {};
index.pages.set('owner', owner);
index.pages.set('0:10', direct);
index.knownOwners.set('10', new Map([['owner', 1]]));
for (const address of [16, 16n, '16', ' 0x10 ']) assert.equal(index._pageContaining(address), owner);
index.knownOwners.clear();
assert.equal(index._pageContaining(16n), direct);
assert.equal(index._pageContaining(17n), null);
let coerced = false;
for (const address of [true, false, '', ' ', [], [16], 1.5, 2**53, null, {valueOf(){coerced=true;return 16;}}]) {
  assert.throws(() => index._pageContaining(address), {name:'TypeError',message:'variable-viewer-invalid-address'});
}
assert.equal(coerced, false);
console.log('16 page lookup cases passed');
