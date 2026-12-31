// Unlinked objects keep relocations where a linked file has addresses.
// Truth: `llvm-nm -S` and `llvm-readobj` of the fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openBinary } from '../js/binary/index.js';
import { loaderTruth } from './helpers/loader-truth.mjs';

const EH_FRAME = [
  ['a64-dw5.o', 16], ['x64-gcc-gz.o', 5], ['nodes.o', 3], ['ctor-riscv64.o', 2], ['ctor-i386.o', 2],
];
for (const [name, count] of EH_FRAME) {
  test(`REG-ELF-OBJECT-EH-FRAME: every FDE of ${name} finds its function`, async () => {
    const image = await openBinary(loaderTruth(name), {});
    assert.deepEqual(image.warnings, []);
    assert.equal(image.metadata.ehFrameSection.validation, 'verified');
    assert.equal(image.metadata.ehFrameSection.validatedEntries, count);
    assert.equal(image.metadata.elfMetadata.complete, true);
  });
}

test('REG-ELF-OBJECT-EH-FRAME: the ranges are the sizes in the symbol table', async () => {
  const image = await openBinary(loaderTruth('ctor-riscv64.o'), {});
  const size = (name) => image.functions.find((fn) => fn.address === image.symbols.find((s) => s.name === name).address)?.size;
  assert.equal(size('twice'), 0x16n);
  assert.equal(size('_GLOBAL__sub_I_ctor.cpp'), 0x1cn);
});

for (const name of ['ctor-arm64.o', 'ctor-x86_64.o']) {
  test(`REG-MACHO-OBJECT-CONSTRUCTORS: ${name} runs its static initializer`, async () => {
    const image = await openBinary(loaderTruth(name), {});
    assert.deepEqual(image.warnings, []);
    const initializer = image.symbols.find((s) => s.name === '__GLOBAL__sub_I_ctor.cpp').address;
    assert.deepEqual(image.metadata.initializers.map((slot) => [slot.valid, slot.address]), [[true, initializer]]);
  });
}
