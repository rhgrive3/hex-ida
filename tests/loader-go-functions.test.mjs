// REG-GO-PCLNTAB-FUNCTIONS. The layout below is runtime.pcHeader, functab and
// moduledata of Go 1.20+; `go build -ldflags=-s` output was compared with the
// symbols of the unstripped build for seven targets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readGoFunctions } from '../js/platform/go-functions.js';

const TABLE = 0x20000n, MODULE = 0x30000n, TEXT = 0x10040n;
const NAMES = ['runtime.text', 'main.(*Player).Move', 'main.main'];

function program({ headerText = 0n, moduleText = TEXT, entries = [0, 0x40, 0x100], little = true } = {}) {
  const table = new Uint8Array(0x200), t = new DataView(table.buffer);
  t.setUint32(0, 0xfffffff1, little); table[6] = 4; table[7] = 8;
  const NAME = 0x60, PCLN = 0x100;
  [BigInt(entries.length), 0n, headerText, BigInt(NAME), 0x50n, 0x50n, 0x50n, BigInt(PCLN)]
    .forEach((value, i) => t.setBigUint64(8 + i * 8, value, little));
  let name = 0;
  entries.forEach((entry, i) => {
    const record = 0x40 + i * 0x10;
    t.setUint32(PCLN + i * 8, entry, little); t.setUint32(PCLN + i * 8 + 4, record, little);
    t.setUint32(PCLN + record, entry, little); t.setInt32(PCLN + record + 4, name, little);
    table.set(new TextEncoder().encode(NAMES[i]), NAME + name); name += NAMES[i].length + 1;
  });
  const module = new Uint8Array(0x100), m = new DataView(module.buffer);
  m.setBigUint64(8, TABLE, little);
  [moduleText, moduleText + 0x200n, moduleText, moduleText + 0x200n].forEach((value, i) => m.setBigUint64(8 + (20 + i) * 8, value, little));
  const file = new Uint8Array(0x300); file.set(table, 0); file.set(module, 0x200);
  return {
    file,
    image:{
      bits:64, endian:little ? 'little' : 'big',
      sections:[
        { name:'.gopclntab', address:TABLE, fileOffset:0n, fileSize:0x200n },
        { name:'.go.module', address:MODULE, fileOffset:0x200n, fileSize:0x100n },
      ],
      sectionAt:(address) => (address >= 0x10000n && address < 0x11000n ? { perms:{ execute:true } } : null),
    },
  };
}
const read = ({ file, image }) => readGoFunctions(image, async (offset, size) => file.subarray(Number(offset), Number(offset) + size));

for (const little of [true, false]) {
  test(`names and entries come from the table and moduledata text (${little ? 'little' : 'big'} endian)`, async () => {
    const result = await read(program({ little }));
    assert.equal(result.complete, true);
    assert.deepEqual(result.functions, [
      { address:0x10040n, name:NAMES[0] }, { address:0x10080n, name:NAMES[1] }, { address:0x10140n, name:NAMES[2] },
    ]);
  });
}

test('without a proved text address nothing is named', async () => {
  const lost = program({ moduleText:0n });
  assert.equal(await read(lost), null);
  const header = program({ moduleText:0n, headerText:TEXT });
  assert.equal((await read(header)).functions[2].address, 0x10140n, 'an older table carries the address itself');
});

test('entries outside executable code and other tables are refused', async () => {
  const outside = await read(program({ entries:[0, 0x40, 0x5000] }));
  assert.equal(outside.complete, false);
  assert.deepEqual(outside.functions.map((fn) => fn.name), NAMES.slice(0, 2));
  const wrongWidth = program(); wrongWidth.image.bits = 32;
  assert.equal(await read(wrongWidth), null);
  const damaged = program(); damaged.file[0] = 0;
  assert.equal(await read(damaged), null);
});
