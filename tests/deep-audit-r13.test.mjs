import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCil } from '../js/managed/cil/parser-base.js';

function buildRawBsjbWithStringsHeap(stringsPayload) {
  const versionBytes = Buffer.from('v4.0.30319\0\0', 'ascii'); // 12 bytes (4-byte aligned)
  const streamNameBytes = Buffer.from('#Strings\0\0\0\0', 'ascii'); // 12 bytes (4-byte aligned)
  const rootOffset = 0x40;
  const headerSize = 16 + versionBytes.length + 4 + 8 + streamNameBytes.length; // 52 bytes
  const streamRelOffset = headerSize;
  const totalSize = rootOffset + headerSize + stringsPayload.length;
  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);

  view.setUint32(rootOffset + 0, 0x424a5342, true);
  view.setUint16(rootOffset + 4, 1, true);
  view.setUint16(rootOffset + 6, 1, true);
  view.setUint32(rootOffset + 8, 0, true);
  view.setUint32(rootOffset + 12, versionBytes.length, true);
  buf.set(versionBytes, rootOffset + 16);
  view.setUint16(rootOffset + 16 + versionBytes.length, 0, true);
  view.setUint16(rootOffset + 18 + versionBytes.length, 1, true);
  const streamHeaderOff = rootOffset + 20 + versionBytes.length;
  view.setUint32(streamHeaderOff + 0, streamRelOffset, true);
  view.setUint32(streamHeaderOff + 4, stringsPayload.length, true);
  buf.set(streamNameBytes, streamHeaderOff + 8);
  buf.set(stringsPayload, rootOffset + streamRelOffset);
  return buf;
}

test('R13-T09-1: parseCil handles >125k #Strings entries in raw BSJB without call stack overflow', () => {
  const count = 150000;
  // Leading '\0' + 150,000 entries of "a\0" (0x61, 0x00), last entry "z\0" (0x7a, 0x00)
  const payload = new Uint8Array(1 + count * 2);
  payload[0] = 0;
  for (let i = 0; i < count; i++) {
    payload[1 + i * 2] = i === count - 1 ? 0x7a : 0x61;
    payload[1 + i * 2 + 1] = 0x00;
  }
  const buf = buildRawBsjbWithStringsHeap(payload);
  const parsed = parseCil(buf);

  assert.equal(parsed.strings.length, count);
  assert.equal(parsed.strings[0], 'a');
  assert.equal(parsed.strings[count - 1], 'z');
});

test('R13-T09-1: parseCil preserves normal small raw BSJB #Strings heap entries', () => {
  const payload = Buffer.from('\0System\0Object\0Main\0', 'utf8');
  const buf = buildRawBsjbWithStringsHeap(payload);
  const parsed = parseCil(buf);

  assert.deepEqual(parsed.strings, ['System', 'Object', 'Main']);
});
