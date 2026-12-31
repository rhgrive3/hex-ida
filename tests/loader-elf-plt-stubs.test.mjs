import test from 'node:test';
import assert from 'node:assert/strict';
import { openBinary } from '../js/binary/index.js';
import { openBinarySource } from '../js/binary/source-loaders.js';
import { analysisFromBinaryImage } from '../js/platform/analysis-result.js';
import { loaderTruth } from './helpers/loader-truth.mjs';

const JUMP_SLOT = { 3:7, 40:22, 62:7, 183:1026, 243:5 };
const stubs = (image) => image.symbols.filter((s) => s.source === 'elf-plt-structure');

for (const [name, stride] of [['a64-bti.so', 24], ['a64be.so', 16], ['arm.so', 16], ['i386.so', 16], ['x64.so', 16], ['x64-ibt.so', 16], ['rv64.so', 16]]) {
  test(`REG-ELF-PLT-STUBS ${name}: every JUMP_SLOT import has a named stub`, async () => {
    const bytes = loaderTruth(name);
    const image = await openBinary(bytes, {});
    const expected = image.relocations.filter((r) => r.type === JUMP_SLOT[image.metadata.machine]);
    const actual = stubs(image);
    assert.ok(expected.length >= 6);
    assert.deepEqual(actual.map((s) => `${s.gotAddress}:${s.name}`).sort(), expected.map((r) => `${r.address}:${r.symbol}`).sort());
    const addresses = actual.map((s) => s.address).sort((a, b) => (a < b ? -1 : 1));
    for (let i = 1; i < addresses.length; i++) assert.equal(addresses[i] - addresses[i - 1], BigInt(stride));
    assert.ok(actual.every((s) => s.size === BigInt(stride)));
    // A stub names an import; it is not itself a program function.
    assert.equal(image.functions.some((f) => actual.some((s) => s.address === f.address)), false);
    const analysis = analysisFromBinaryImage(image);
    const call = actual.find((s) => s.name === 'ext_call');
    assert.equal(analysis.names[[...analysis.addrs].indexOf(call.address)], 'ext_call');
    const source = await openBinarySource(new Blob([bytes]), {});
    const ranged = source.image ?? source;
    assert.deepEqual(stubs(ranged).map((s) => [s.address, s.name]), actual.map((s) => [s.address, s.name]));
  });
}

test('REG-ELF-PLT-STUBS adversarial: a section called .plt names nothing by itself', async () => {
  const bytes = loaderTruth('x64.so');
  const image = await openBinary(bytes, {});
  const target = stubs(image)[2];
  // Point one stub at a slot no symbol relocation owns.
  const plt = image.sections.find((s) => s.name === '.plt');
  const at = Number(plt.fileOffset + target.address - plt.address);
  const broken = bytes.slice();
  broken[at + 2] ^= 0x01;
  const after = stubs(await openBinary(broken, {}));
  assert.equal(after.some((s) => s.address === target.address), false);
  assert.equal(after.length, stubs(image).length - 1);
});
