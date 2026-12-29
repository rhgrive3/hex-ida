import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseCil, probeCil } from '../../../js/managed/cil/parser.js';
import { parseArrayShape, readCompressedUnsigned } from '../../../js/managed/cil/compressed.js';
import { readCompressedInt } from '../../../js/managed/cil/parser-base.js';

console.log('[phase11] running cil adversarial tests...');

// 1. Truncated binary
assert.throws(() => {
  parseCil(new Uint8Array([0x4d, 0x5a]));
}, /cil-unsupported-binary/);

// 2. Corrupted compressed int
assert.throws(() => {
  readCompressedInt(new Uint8Array([0xff]), 0);
}, /cil-invalid-compressed-int/);

// 3. A genuine PE/CLI assembly is discovered through its MethodDef RVAs.
// Headers planted in metadata and resources must not be mistaken for methods.
const realCilPath = fileURLToPath(new URL('../../stage2/fixtures/managed-real/cil/ManagedFixture.dll', import.meta.url));
const realCil = new Uint8Array(fs.readFileSync(realCilPath));
const compiled = parseCil(realCil, { binaryId: 'real-cil-adversarial' });
assert.equal(compiled.methodBodies.length, 1);
assert.equal(compiled.methodBodies[0].headerOffset, 0x250);

const noCliDirectory = new Uint8Array(realCil);
noCliDirectory.fill(0, 0x168, 0x170);
assert.equal(probeCil(noCliDirectory).supported, false);
assert.throws(() => parseCil(noCliDirectory), /cil-unsupported-binary/);

const nativePeWithFalseMetadata = new Uint8Array(noCliDirectory);
nativePeWithFalseMetadata.set([0x42, 0x53, 0x4a, 0x42], 0x400);
assert.equal(probeCil(nativePeWithFalseMetadata).supported, false);
assert.throws(() => parseCil(nativePeWithFalseMetadata), /cil-unsupported-binary/);

const falseBody = new Uint8Array([0x12, 0x02, 0x03, 0x58, 0x2a]);
// The metadata probe sits in the #GUID stream: changing a GUID leaves the
// metadata tables and their referenced signatures intact while still placing
// plausible method-header bytes inside the metadata root.
for (const [label, offset] of [['metadata', 0x530], ['resource', 0x820]]) {
  const poisoned = new Uint8Array(realCil);
  poisoned.set(falseBody, offset);
  const parsed = parseCil(poisoned, { binaryId: `false-${label}-header` });
  assert.equal(parsed.methodBodies.length, 1, `${label} bytes cannot add a method`);
  assert.equal(parsed.methodBodies[0].headerOffset, 0x250, `${label} false header is ignored`);
}

// Strict metadata integers share one canonical decoder. The public raw decoder
// has a separate contract and still reports the number of bytes consumed.
for (const [encoding, value] of [
  [[0x7f], 127], [[0x80, 0x80], 128], [[0xbf, 0xff], 16383],
  [[0xc0, 0, 0x40, 0], 16384], [[0xdf, 0xff, 0xff, 0xff], 0x1fffffff],
]) {
  const bytes = Uint8Array.of(0, ...encoding);
  assert.deepEqual(readCompressedUnsigned(bytes, 1, 'invalid'), { value, next: bytes.length });
}
for (const invalid of [[1], Uint8Array.of(0x80), Uint8Array.of(0x80, 1),
  Uint8Array.of(0xc0, 0, 0), Uint8Array.of(0xc0, 0, 0x3f, 0xff), Uint8Array.of(0xe0)]) {
  assert.throws(() => readCompressedUnsigned(invalid, 0, 'malformed-metadata'), /malformed-metadata/);
}
assert.deepEqual(readCompressedInt(Uint8Array.of(0x80, 1), 0), { value: 1, nextOffset: 2 });

// A signed two-byte lower bound of -8192 has a nonminimal unsigned payload.
// Both readers must apply minimality after decoding the sign.
const arrayShape = Uint8Array.of(1, 1, 4, 1, 0x80, 1);
assert.deepEqual(parseArrayShape(arrayShape, 0, 'invalid'), {
  next: 6, shape: { rank: 1, sizes: [4], lowerBounds: [-8192] },
});
assert.deepEqual(parseArrayShape(arrayShape, 0, 'invalid', false), { next: 6, shape: null });
for (const collect of [true, false]) {
  assert.throws(() => parseArrayShape(Uint8Array.of(1, 0, 1, 0x80, 2), 0, 'invalid', collect), /invalid/);
}

console.log('  ok cil adversarial tests passed');
