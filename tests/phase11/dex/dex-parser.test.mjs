import assert from 'node:assert/strict';
import { parseDex, probeDex } from '../../../js/managed/dex/parser.js';
import { validateDexMap } from '../../../js/managed/dex/map-validation.js';
import { createHash } from 'node:crypto';

console.log('[phase11] running dex parser tests...');

const MAP_OFF = 0x178;
const MAP_ITEMS = [
  [0x0000, 1, 0x000], [0x0001, 3, 0x070], [0x0002, 2, 0x080],
  [0x0003, 1, 0x090], [0x0005, 1, 0x0a0], [0x0006, 1, 0x0b0],
  [0x2002, 3, 0x100], [0x2000, 1, 0x120], [0x2001, 1, 0x140],
  [0x1000, 1, MAP_OFF],
];

function writeMap(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint32(MAP_OFF, MAP_ITEMS.length, true);
  MAP_ITEMS.forEach(([type, size, offset], index) => {
    const pos = MAP_OFF + 4 + index * 12;
    view.setUint16(pos, type, true);
    view.setUint16(pos + 2, 0, true);
    view.setUint32(pos + 4, size, true);
    view.setUint32(pos + 8, offset, true);
  });
}

function sealDexIntegrity(buf) {
  // DEX stores SHA-1 over the payload at 0x20 and Adler-32 over the signature
  // plus payload at 0x0c. Keep every fixture accepted by the public parser so
  // mutations in these tests reach the header/map authority under test rather
  // than failing first at the integrity gate.
  buf.set(createHash('sha1').update(buf.subarray(32)).digest(), 12);
  let a = 1, b = 0;
  for (let i = 12; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(8, ((b << 16) | a) >>> 0, true);
  return buf;
}

export function buildMinimalDex() {
  // #8871: valid fixtures must satisfy the #8717 canonical identity-table
  // ordering contract. string_ids are sorted by UTF-16 unit order —
  // "LTest;" (0x4c…) < "V" (0x56) < "foo" (0x66…) — and every referencing
  // table follows the canonical index order:
  //   string index 0 -> "LTest;", 1 -> "V", 2 -> "foo"
  //   type  index 0 -> "LTest;", 1 -> "V"
  //   proto index 0 -> ()V (shorty "V", return V)
  //   method index 0 -> LTest;.foo()V, canonical (class, name, proto) order
  // Out-of-order/duplicate identity tables stay covered by the dedicated
  // #8717 identity-table regressions; production dex-*-order-invalid
  // validation is never relaxed to make fixtures pass.
  const buf = new Uint8Array(0x200);
  const view = new DataView(buf.buffer);
  buf.set([0x64, 0x65, 0x78, 0x0a, 0x30, 0x33, 0x35, 0x00], 0);
  view.setUint32(32, 0x200, true);
  view.setUint32(36, 0x70, true);
  view.setUint32(40, 0x12345678, true);
  view.setUint32(52, MAP_OFF, true);
  view.setUint32(104, 0x100, true);
  view.setUint32(108, 0x100, true);
  // Header table sizes/offsets (same layout as the pre-#8717 fixture).
  view.setUint32(56, 3, true); view.setUint32(60, 0x70, true);  // string_ids
  view.setUint32(64, 2, true); view.setUint32(68, 0x80, true);  // type_ids
  view.setUint32(72, 1, true); view.setUint32(76, 0x90, true);  // proto_ids
  view.setUint32(88, 1, true); view.setUint32(92, 0xa0, true);  // method_ids
  view.setUint32(96, 1, true); view.setUint32(100, 0xb0, true); // class_defs
  // string_ids: strictly increasing MUTF-8 data offsets, canonical order.
  view.setUint32(0x70, 0x100, true); // "LTest;"
  view.setUint32(0x74, 0x108, true); // "V"
  view.setUint32(0x78, 0x10b, true); // "foo"
  // type_ids: descriptor indices strictly increasing.
  view.setUint32(0x80, 0, true); // LTest;
  view.setUint32(0x84, 1, true); // V
  // proto_ids: ()V with shorty "V" (string 1) and return type V (type 1).
  view.setUint32(0x90, 1, true); view.setUint32(0x94, 1, true); view.setUint32(0x98, 0, true);
  // method_ids: LTest;.foo()V in canonical (class, name, proto) order.
  view.setUint16(0xa0, 0, true); view.setUint16(0xa2, 0, true); view.setUint32(0xa4, 2, true);
  // class_def: LTest; with one direct method foo (class_data at 0x120).
  view.setUint32(0xb0, 0, true);
  view.setUint32(0xb4, 1, true);
  view.setUint32(0xb8, 0xffffffff, true);
  view.setUint32(0xbc, 0, true);
  view.setUint32(0xc0, 0xffffffff, true);
  view.setUint32(0xc4, 0, true);
  view.setUint32(0xc8, 0x120, true);
  view.setUint32(0xcc, 0, true);
  // string_data items (MUTF-8: uleb length, chars, 0 terminator), contiguous.
  buf.set([6, 0x4c, 0x54, 0x65, 0x73, 0x74, 0x3b, 0], 0x100);
  buf.set([1, 0x56, 0], 0x108);
  buf.set([3, 0x66, 0x6f, 0x6f, 0], 0x10b);
  // class_data: 0 static, 0 instance, 1 direct, 0 virtual; idx 0, flags 9 (ACC_PUBLIC|ACC_STATIC), code 0x140.
  buf.set([0x00, 0x00, 0x01, 0x00, 0x00, 0x09, 0xc0, 0x02], 0x120);
  // code_item for foo()V (static method: ins=0); const/4 v0,1; return-void.
  view.setUint16(0x140, 2, true); view.setUint16(0x142, 0, true); view.setUint16(0x144, 0, true); view.setUint16(0x146, 0, true);
  view.setUint32(0x148, 0, true); view.setUint32(0x14c, 2, true);
  buf.set([0x12, 0x10, 0x0e, 0x00], 0x150);
  writeMap(buf);
  return sealDexIntegrity(buf);
}

function expectTypeError(bytes, code, parser = parseDex) {
  assert.throws(() => parser(bytes), (error) => error instanceof TypeError && error.message === code);
}

const dexBytes = buildMinimalDex();
const probe = probeDex(dexBytes);
assert.equal(probe.supported, true);
assert.equal(probe.formatVersion, 'dex-035');
const parsed = parseDex(dexBytes);
assert.equal(parsed.strings.length, 3);
assert.equal(parsed.strings[0], 'LTest;');
assert.equal(parsed.strings[1], 'V');
assert.equal(parsed.strings[2], 'foo');
assert.equal(parsed.types[0], 'LTest;');
assert.equal(parsed.types[1], 'V');
assert.equal(parsed.methods[0].name, 'foo');
assert.equal(parsed.classes[0].classType, 'LTest;');
assert.equal(parsed.classes[0].directMethods.length, 1);
assert.equal(parsed.classes[0].directMethods[0].codeOff, 0x140);

{
  const bytes = buildMinimalDex(); new DataView(bytes.buffer).setUint32(52, 0, true);
  expectTypeError(bytes, 'dex-invalid-map-offset');
}
{
  const bytes = buildMinimalDex(); new DataView(bytes.buffer).setUint32(52, bytes.length, true);
  expectTypeError(bytes, 'dex-invalid-map-offset');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer);
  view.setUint32(52, 0x1fc, true); view.setUint32(0x1fc, 1, true);
  expectTypeError(bytes, 'dex-truncated-map-list');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer);
  view.setUint32(104, 0x90, true);
  expectTypeError(bytes, 'dex-map-item-outside-data');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer); const last = MAP_OFF + 4 + (MAP_ITEMS.length - 1) * 12;
  view.setUint16(last, 0x2001, true);
  expectTypeError(bytes, 'dex-duplicate-map-item-type');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer); const last = MAP_OFF + 4 + (MAP_ITEMS.length - 1) * 12;
  view.setUint32(last + 8, 0x130, true);
  expectTypeError(bytes, 'dex-map-items-out-of-order');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer); const typeIds = MAP_OFF + 4 + 2 * 12;
  view.setUint32(typeIds + 8, 0x78, true);
  expectTypeError(bytes, 'dex-overlapping-map-items');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer); const methodIds = MAP_OFF + 4 + 4 * 12;
  view.setUint32(methodIds + 4, 2, true);
  expectTypeError(bytes, 'dex-map-header-mismatch');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer); const stringData = MAP_OFF + 4 + 6 * 12;
  view.setUint16(stringData, 0x7777, true);
  expectTypeError(bytes, 'dex-unsupported-map-item-type');
}
for (const type of [0x1002, 0x1003]) {
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer); const item = MAP_OFF + 4 + 6 * 12;
  view.setUint16(item, type, true);
  view.setUint32(item + 8, 0x101, true);
  expectTypeError(bytes, 'dex-invalid-map-item-alignment');
}
{
  const bytes = new Uint8Array(0x70);
  expectTypeError(bytes, 'dex-unsupported-binary');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer);
  bytes.set([0x30, 0x34, 0x31], 4);
  view.setUint32(52, 0, true);
  expectTypeError(bytes, 'dex-unsupported-binary');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer);
  view.setUint32(40, 0x78563412, true);
  view.setUint32(52, 0, true);
  expectTypeError(bytes, 'dex-reverse-endian-unsupported');
}
{
  const bytes = buildMinimalDex(); const view = new DataView(bytes.buffer);
  view.setUint32(52, 0, true);
  bytes[0x100] = 0xff;
  expectTypeError(bytes, 'dex-invalid-map-offset');
}

function buildVariableMapDex(type, payload, version = '035') {
  const bytes = new Uint8Array(0x180);
  const view = new DataView(bytes.buffer);
  bytes.set([0x64,0x65,0x78,0x0a,version.charCodeAt(0),version.charCodeAt(1),version.charCodeAt(2),0x00], 0);
  view.setUint32(32, bytes.length, true);
  view.setUint32(36, 0x70, true);
  view.setUint32(40, 0x12345678, true);
  view.setUint32(52, 0x100, true);
  view.setUint32(104, bytes.length - 0x70, true);
  view.setUint32(108, 0x70, true);
  bytes.set(payload, 0x70);
  view.setUint32(0x100, 3, true);
  for (const [i, itemType, size, offset] of [[0,0x0000,1,0],[1,type,1,0x70],[2,0x1000,1,0x100]]) {
    const pos = 0x104 + i * 12;
    view.setUint16(pos, itemType, true); view.setUint16(pos + 2, 0, true);
    view.setUint32(pos + 4, size, true); view.setUint32(pos + 8, offset, true);
  }
  return sealDexIntegrity(bytes);
}

for (const [type, payload] of [
  [0x1001, [0,0,0,0]],
  [0x1002, [0,0,0,0]],
  [0x1003, [0,0,0,0]],
  [0x2000, [0,0,0,0]],
  [0x2001, new Array(16).fill(0)],
  [0x2002, [0,0]],
  [0x2003, [0,0,0]],
  [0x2004, [0,0,0]],
  [0x2005, [0]],
  [0x2006, new Array(16).fill(0)],
]) {
  const bytes = buildVariableMapDex(type, payload);
  assert.equal(validateDexMap(bytes), true, `variable map type 0x${type.toString(16)}`);
  assert.doesNotThrow(() => parseDex(bytes), `public parse variable map type 0x${type.toString(16)}`);
}

{
  const bytes = buildVariableMapDex(0x1001, [0,0,0,0]);
  const view = new DataView(bytes.buffer);
  view.setUint32(0x70, 0x1000, true);
  assert.throws(() => validateDexMap(bytes), /dex-invalid-map-item-range/);
  expectTypeError(bytes, 'dex-invalid-map-item-range');
}
{
  const bytes = buildVariableMapDex(0xf000, [4,0,0,0], '039');
  assert.equal(validateDexMap(bytes), true);
  assert.doesNotThrow(() => parseDex(bytes));
}
{
  const bytes = buildVariableMapDex(0xf000, [4,0,0,0], '035');
  expectTypeError(bytes, 'dex-unsupported-map-item-type');
}
{
  const bytes = buildVariableMapDex(0xf000, [0x94,0,0,0], '039');
  expectTypeError(bytes, 'dex-overlapping-map-items');
}
{
  const bytes = buildVariableMapDex(0xf000, [0xc1,0,0,0], '039');
  new DataView(bytes.buffer).setUint32(104, 0xc0, true);
  expectTypeError(bytes, 'dex-map-item-outside-data');
}

console.log('  ok dex parser tests passed');
