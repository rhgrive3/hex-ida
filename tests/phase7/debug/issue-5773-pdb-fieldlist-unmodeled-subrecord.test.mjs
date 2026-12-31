import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { pdbTypeLayouts } from '../../../js/metadata/engine-pdb.js';

import {
  describeTypeIndex, fieldListSegments, parseTpiStream, PdbDebugInfoProvider,
} from '../../../js/analysis/debug/pdb.js';

// Only LF_MEMBER is modeled inside an LF_FIELDLIST. Any other valid field-list
// subrecord (LF_STMEMBER, LF_BCLASS, LF_METHOD, ...) cannot be skipped
// reliably, so the field list — and the whole TPI result — must fail closed
// instead of publishing a partial member list as an exact layout (#5773).

function tpi(recordBytes, { firstIndex = 0x1000, records = 1 } = {}) {
  const bytes = new Uint8Array(56 + recordBytes.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(4, 56, true);
  view.setUint32(8, firstIndex, true);
  view.setUint32(12, firstIndex + records, true);
  view.setUint32(16, recordBytes.length, true);
  bytes.set(recordBytes, 56);
  return bytes;
}

const fieldlistRecord = (...children) => {
  const body = [0x03, 0x12, ...children.flat()]; // LF_FIELDLIST + children
  const length = body.length;
  return Uint8Array.from([length & 0xff, length >> 8, ...body]);
};

test('#5773: an unsupported field-list subrecord fails the stream closed', () => {
  // LF_STMEMBER (0x150e) child after the fieldlist leaf.
  const record = fieldlistRecord([0x0e, 0x15, 0x00, 0x00]);
  const parsed = parseTpiStream(tpi(record));
  const fieldList = parsed.types.get(0x1000);
  assert.equal(fieldList?.kind, 'field-list');
  assert.equal(fieldList?.members.length, 0);
  assert.equal(fieldList?.complete, false, 'the field list is not a complete fact');
  assert.equal(parsed.complete, false, 'the stream does not claim completeness');
  assert.ok(parsed.unmodelled.has(0x150e), 'the unmodeled child kind is recorded');
});

test('#5773: members after an unsupported child are not claimed as the full layout', () => {
  // LF_STMEMBER first (unmodeled), then an LF_MEMBER that must not be parsed.
  const record = fieldlistRecord(
    [0x0e, 0x15, 0x00, 0x00],
    [0x0d, 0x15, 0x00, 0x00, 0x74, 0x00, 0x00, 0x00, 0x08, 0x00, 0x66, 0x00], // LF_MEMBER "f"
  );
  const parsed = parseTpiStream(tpi(record));
  const fieldList = parsed.types.get(0x1000);
  assert.equal(fieldList?.members.length, 0, 'children after the unmodeled kind are unreachable');
  assert.equal(fieldList?.complete, false);
  assert.equal(parsed.complete, false);
  assert.ok(parsed.unmodelled.has(0x150e));
});

test('#5773: a member-only field list stays complete', () => {
  const member = [
    0x0d, 0x15,             // LF_MEMBER
    0, 0,                   // attributes
    0x74, 0x00, 0x00, 0x00, // typeIndex
    0x08, 0x00,             // offset 8 (plain numeric)
    0x66, 0x00,             // "f\0"
  ];
  const record = fieldlistRecord(member);
  const parsed = parseTpiStream(tpi(record));
  const fieldList = parsed.types.get(0x1000);
  assert.deepEqual(fieldList?.members, [{ name: 'f', typeIndex: 0x74, offset: 8 }]);
  assert.equal(fieldList?.complete, true);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.unmodelled.size, 0);
});

test('#5773: a truncated member child fails closed', () => {
  const record = fieldlistRecord([0x0d, 0x15, 0x00, 0x00, 0x74, 0x00]); // LF_MEMBER cut short
  const parsed = parseTpiStream(tpi(record));
  const fieldList = parsed.types.get(0x1000);
  assert.equal(fieldList?.complete, false);
  assert.equal(parsed.complete, false);
});

test('#5773: an empty field list is a complete (trivial) fact', () => {
  const record = fieldlistRecord();
  const parsed = parseTpiStream(tpi(record));
  const fieldList = parsed.types.get(0x1000);
  assert.deepEqual(fieldList?.members, []);
  assert.equal(fieldList?.complete, true);
  assert.equal(parsed.complete, true);
});

test('#5773: unresolved numeric offsets do not become complete members', () => {
  // These supported numeric encodings have no exact JavaScript value.
  // Knowing their encoded length must not imply knowing a member offset.
  for (const [leaf, width] of [[0x8007, 10], [0x8008, 16], [0x800b, 6]]) {
    const record = fieldlistRecord([
      0x0d, 0x15, 0, 0, 0x74, 0, 0, 0,
      leaf & 0xff, leaf >> 8, ...new Array(width).fill(0),
      0x66, 0,
    ]);
    const parsed = parseTpiStream(tpi(record));
    const fieldList = parsed.types.get(0x1000);
    assert.deepEqual(fieldList?.members, [], `numeric leaf ${leaf} has no known offset`);
    assert.equal(fieldList?.complete, false);
    assert.equal(parsed.complete, false);
  }
});

test('#5773: aggregate publication requires the entire field list', () => {
  const member = [0x0d, 0x15, 0, 0, 0x74, 0, 0, 0, 0, 0, 0x66, 0];
  const provider = new PdbDebugInfoProvider();
  for (const partial of [false, true]) {
    const tail = partial ? [0x0e, 0x15, 0, 0] : [];
    const parsed = parseTpiStream(tpi(fieldlistRecord(member, tail)));
    assert.equal(parsed.types.get(0x1000).members.length, 1, 'the known prefix remains available to the parser');
    parsed.types.set(0x1001, {
      kind: 'aggregate', name: 'Example', sizeBytes: 8, memberCount: 1,
      fieldList: 0x1000, forwardReference: false,
    });
    const aggregates = provider.aggregates({ parsed: { tpi: parsed } });
    assert.equal(aggregates.length, partial ? 0 : 1, 'a partial prefix cannot stand for the complete aggregate');
    if (!partial) assert.deepEqual(aggregates[0].members.map(({ name, offset }) => ({ name, offset })), [{ name: 'f', offset: 0 }]);
  }
});

test('#5773: a trailing byte must be consumed as padding, not an unfinished child', () => {
  // This member's name leaves one byte to reach the record's 4-byte alignment.
  const member = [0x0d, 0x15, 0, 0, 0x74, 0, 0, 0, 0, 0, 0x66, 0x66, 0x66, 0x66, 0];
  const provider = new PdbDebugInfoProvider();
  for (const [tail, complete] of [[0xf1, true], [0x01, false]]) {
    const parsed = parseTpiStream(tpi(fieldlistRecord(member, [tail])));
    const fields = parsed.types.get(0x1000);
    assert.equal(fields.members.length, 1, 'the known member remains parsed');
    assert.equal(fields.complete, complete, 'completion requires consuming the final byte');
    assert.equal(parsed.complete, complete);
    parsed.types.set(0x1001, {
      kind: 'aggregate', name: 'Example', sizeBytes: 8, memberCount: 1,
      fieldList: 0x1000, forwardReference: false,
    });
    assert.equal(provider.aggregates({ parsed: { tpi: parsed } }).length, complete ? 1 : 0);
  }
});

test('#10044: a padding byte at an aligned field boundary is invalid', () => {
  const member = [0x0d, 0x15, 0, 0, 0x74, 0, 0, 0, 0, 0, 0x66, 0];
  const parsed = parseTpiStream(tpi(fieldlistRecord(member, [0xf1])));
  assert.equal(parsed.types.get(0x1000).members.length, 1);
  assert.equal(parsed.types.get(0x1000).complete, false);
  assert.equal(parsed.complete, false);
});

// REG-PDB-LF-INDEX: a list too long for one record ends in LF_INDEX, which
// names the list that holds the rest. Only the first part was read.
const u16 = (value) => [value & 0xff, value >> 8];
const u32 = (value) => [...u16(value & 0xffff), ...u16(value >>> 16)];
const padded = (bytes) => [...bytes, ...[0xf3, 0xf2, 0xf1].slice(3 - (-bytes.length & 3))];
const text = (value) => [...Buffer.from(value), 0];
const member = (name, offset, type = 0x74) => padded([...u16(0x150d), 3, 0, ...u32(type), ...u16(offset), ...text(name)]);
const enumerate = (name, value) => padded([...u16(0x1502), 3, 0, ...u16(value), ...text(name)]);
const method = (name) => padded([...u16(0x1511), 3, 0, ...u32(0x1000), ...text(name)]);
const link = (index, pad = 0) => [...u16(0x1404), ...u16(pad), ...u32(index)];
const list = (...children) => [...u16(0x1203), ...children.flat()];
const struct = (name, count, fieldList, size = 64) => padded([
  ...u16(0x1505), ...u16(count), 0, 0, ...u32(fieldList), ...u32(0), ...u32(0), ...u16(size), ...text(name)]);
const enumeration = (name, count, fieldList) => padded([
  ...u16(0x1507), ...u16(count), 0, 0, ...u32(0x74), ...u32(fieldList), ...text(name)]);
const stream = (...records) => tpi(Uint8Array.from(records.flatMap((body) => [...u16(body.length), ...body])), { records: records.length });
const layouts = (parsed) => new PdbDebugInfoProvider().aggregates({ parsed: { tpi: parsed } });
const names = (parsed, index) => [...fieldListSegments(parsed.types, parsed.types.get(index))]
  .flatMap((segment) => segment.members.map(({ name }) => name));

test('REG-PDB-LF-INDEX: a list split by LLVM keeps every name, type, offset and value in order', () => {
  // Written by llvm-pdbutil 18.1.3 yaml2pdb from the layout clang gives to
  //   struct Split { int first; float ratio; double total; int last; };
  //   enum Color : int { Red, Green, Blue = 7 };
  // with each list split in two (docs/ENGINE_METADATA.md has the commands).
  const parsed = parseTpiStream(new Uint8Array(Buffer.from(
    '0bca3101380000000010000006100000d00000000600ffff04000000ffff0300000000000000000000000000080000000000000000000000'
    + '220003120d150300410000000800746f74616c000d1503007400000010006c61737400f1'
    + '2a0003120d1503007400000000006669727374000d150300400000000400726174696f000414000000100000'
    + '2600051504000002011000000000000000000000180053706c6974002e3f415553706c69744040000e000312021503000700426c756500f1'
    + '2200031202150300000052656400f2f1021503000100477265656e000414000003100000'
    + '22000715030000027400000004100000436f6c6f72002e3f415734436f6c6f72404000f1', 'hex')));
  assert.equal(parsed.complete, true);
  assert.equal(parsed.unmodelled.size, 0);
  const [split] = layouts(parsed);
  assert.deepEqual(split.members.map(({ name, offset, type }) => [name, offset, type.name]),
    [['first', 0, 'int'], ['ratio', 4, 'float'], ['total', 8, 'double'], ['last', 16, 'int']]);
  assert.deepEqual(describeTypeIndex(0x1002, parsed.types), { name: 'struct Split', sizeBytes: 24, isAggregate: true, complete: true });
  assert.equal(parsed.types.get(0x1005).complete, true);
  assert.deepEqual([...fieldListSegments(parsed.types, parsed.types.get(0x1004))].flatMap((segment) => segment.enumerators)
    .map(({ name, value }) => [name, value]), [['Red', 0], ['Green', 1], ['Blue', 7]]);
});

test('REG-PDB-LF-INDEX: one, two and many parts give the same layout, in either record order', () => {
  const all = Array.from({ length: 6 }, (_, i) => member(`m${i}`, i * 4));
  const expected = layouts(parseTpiStream(stream(list(...all), struct('S', 6, 0x1000))));
  assert.equal(expected[0].members.length, 6);
  const same = (parsed, label) => {
    assert.equal(parsed.complete, true, label);
    assert.deepEqual(layouts(parsed).map(({ typeIndex, ...rest }) => rest), expected.map(({ typeIndex, ...rest }) => rest), label);
  };
  same(parseTpiStream(stream(list(...all.slice(3)), list(...all.slice(0, 3), link(0x1000)), struct('S', 6, 0x1001))), 'two');
  same(parseTpiStream(stream(list(all[5]), ...[4, 3, 2, 1, 0].map((i, at) => list(all[i], link(0x1000 + at))),
    struct('S', 6, 0x1005))), 'six');
  same(parseTpiStream(stream(struct('S', 6, 0x1001), list(...all.slice(0, 2), link(0x1002)),
    list(...all.slice(2, 4), link(0x1003)), list(...all.slice(4)))), 'forward');
});

test('REG-PDB-LF-INDEX: types may share a tail without changing it', () => {
  const parsed = parseTpiStream(stream(
    list(member('shared', 8)), list(member('a', 0), link(0x1000)), list(member('b', 4), link(0x1000)),
    struct('A', 2, 0x1001), struct('B', 2, 0x1002), struct('T', 1, 0x1000)));
  assert.equal(parsed.complete, true);
  assert.deepEqual(layouts(parsed).map(({ name, members }) => [name, members.map((m) => m.name)]),
    [['A', ['a', 'shared']], ['B', ['b', 'shared']], ['T', ['shared']]]);
  assert.deepEqual(parsed.types.get(0x1000).members.map((m) => m.name), ['shared']);
  assert.deepEqual(parsed.types.get(0x1001).members.map((m) => m.name), ['a'], 'each record keeps its own members');
});

test('REG-PDB-LF-INDEX: a link that is not backed by a whole list stays incomplete', () => {
  const a = member('a', 0);
  const tail = list(member('z', 4));
  const cases = {
    // name: [records, what 0x1000 may still show, reason]
    self: [[list(a, link(0x1000))], ['a'], 'cycle'],
    cycle: [[list(a, link(0x1002)), struct('S', 2, 0x1000), list(member('b', 4), link(0x1000))], ['a'], 'cycle'],
    'before a cycle': [[list(a, link(0x1002)), struct('S', 2, 0x1000), list(member('b', 4), link(0x1002))], ['a', 'b'], 'cycle'],
    'past the end': [[list(a, link(0x1002)), struct('S', 2, 0x1000)], ['a'], 'missing'],
    'index zero': [[list(a, link(0)), struct('S', 1, 0x1000)], ['a'], 'missing'],
    'primitive index': [[list(a, link(0x74)), struct('S', 2, 0x1000)], ['a'], 'missing'],
    'largest index': [[list(a, link(0xffffffff)), struct('S', 2, 0x1000)], ['a'], 'missing'],
    'another record kind': [[list(a, link(0x1001)), struct('S', 2, 0x1000)], ['a'], 'not-a-field-list'],
    'unmodelled record kind': [[list(a, link(0x1002)), struct('S', 2, 0x1000), [...u16(0x1206), ...link(0x1000)]], ['a'], 'not-a-field-list'],
    'non-zero padding': [[list(a, link(0x1002, 1)), struct('S', 2, 0x1000), tail], ['a'], 'malformed'],
    'not last': [[list(a, link(0x1002), member('b', 4)), struct('S', 2, 0x1000), tail], ['a'], 'malformed'],
    'trailing filler': [[list(a, link(0x1002), [0xf1]), struct('S', 2, 0x1000), tail], ['a'], 'malformed'],
    'not aligned': [[list(member('a', 0).slice(0, 12), [...u16(0x150d), 3, 0, ...u32(0x74), 4, 0, 0x62, 0x62, 0], link(0x1002)),
      struct('S', 3, 0x1000), tail], ['a', 'bb'], 'malformed'],
    'cut short': [[list(a, link(0x1002).slice(0, 6)), struct('S', 2, 0x1000), tail], ['a'], 'malformed'],
    'incomplete tail': [[list(a, link(0x1002)), struct('S', 2, 0x1000), list(member('z', 4), method('f'))], ['a', 'z'], 'unbacked-reference'],
    'unknown child before the link': [[list(a, method('f'), link(0x1002)), struct('S', 2, 0x1000), tail], ['a', 'z'], 'unbacked-reference'],
  };
  for (const [label, [records, shown, reason]] of Object.entries(cases)) {
    const parsed = parseTpiStream(stream(...records));
    assert.equal(parsed.types.get(0x1000).complete, false, label);
    assert.equal(parsed.complete, false, label);
    assert.deepEqual(layouts(parsed), [], label);
    assert.deepEqual(names(parsed, 0x1000), shown, label);
    assert.deepEqual([...parsed.fieldListIssues.keys()], [reason], label);
  }
});

test('REG-PDB-LF-INDEX: the declared count is checked against the whole chain', () => {
  const lists = [list(member('b', 4), member('c', 8)), list(member('a', 0), link(0x1000))];
  for (const [count, published] of [[1, 0], [2, 0], [3, 1], [4, 0]]) {
    const parsed = parseTpiStream(stream(...lists, struct('S', count, 0x1001)));
    assert.equal(layouts(parsed).length, published, `struct ${count}`);
    assert.equal(describeTypeIndex(0x1002, parsed.types).complete, published === 1);
    assert.equal(parsed.complete, published === 1);
    assert.deepEqual([...parsed.fieldListIssues], published ? [] : [['count-mismatch', 1]]);
  }
  const values = [list(enumerate('C', 2)), list(enumerate('B', 1), link(0x1000)), list(enumerate('A', 0), link(0x1001))];
  for (const [count, complete] of [[1, false], [2, false], [3, true], [4, false]]) {
    const parsed = parseTpiStream(stream(...values, enumeration('E', count, 0x1002)));
    assert.equal(parsed.types.get(0x1003).complete, complete, `enum ${count}`);
    assert.equal(parsed.complete, complete);
  }
  // A member behind the link must not pass for an enumerator, nor the reverse.
  for (const [tail, head] of [[member('x', 0), enumerate('A', 0)], [enumerate('A', 0), member('x', 0)]]) {
    const parsed = parseTpiStream(stream(list(tail), list(head, link(0x1000)), enumeration('E', 1, 0x1001), struct('S', 1, 0x1001)));
    assert.equal(parsed.types.get(0x1002).complete, false);
    assert.deepEqual(layouts(parsed), []);
  }
});

test('REG-PDB-LF-INDEX: the record budget admits an exact fit and nothing beyond it', () => {
  const bytes = stream(list(member('c', 8)), list(member('b', 4), link(0x1000)), list(member('a', 0), link(0x1001)), struct('S', 3, 0x1002));
  const exact = parseTpiStream(bytes, { maxRecords: 4 });
  assert.equal(exact.complete, true);
  assert.equal(layouts(exact)[0].members.length, 3);
  assert.deepEqual(layouts(parseTpiStream(bytes, { maxRecords: 3 })), []);
  // The tail comes after the budget ends: the read part must not look whole.
  const forward = stream(struct('S', 2, 0x1001), list(member('a', 0), link(0x1002)), list(member('b', 4)));
  const short = parseTpiStream(forward, { maxRecords: 2 });
  assert.equal(short.types.get(0x1001).complete, false);
  assert.deepEqual([...short.fieldListIssues], [['missing', 1]]);
  assert.deepEqual(layouts(short), []);
  assert.equal(layouts(parseTpiStream(forward, { maxRecords: 3 })).length, 1);
});

test('REG-PDB-LF-INDEX: a first record that holds only the link is valid', () => {
  // clang 18 writes this for `struct LongF { int <65260 characters>; int last; }`.
  const parsed = parseTpiStream(stream(list(member('long', 0), member('last', 4)), list(link(0x1000)), struct('LongF', 2, 0x1001)));
  assert.equal(parsed.complete, true);
  assert.deepEqual(layouts(parsed)[0].members.map((m) => m.name), ['long', 'last']);
});

test('REG-PDB-LF-INDEX: a split type does not use up the type budget of the others', () => {
  // `Wide` with 4096 ints before `Small` turned the types of Small into `unknown`.
  const parsed = parseTpiStream(stream(
    list(member('c', 8)), list(member('a', 0), member('b', 4), link(0x1000)), struct('Wide', 3, 0x1001),
    list(member('x', 0), member('y', 4)), struct('Small', 2, 0x1003)));
  const published = new PdbDebugInfoProvider().aggregates({ parsed: { tpi: parsed, maxTypeWork: 3 } });
  assert.deepEqual(published.map(({ name, members }) => [name, members.map((m) => [m.name, m.offset, m.type.name])]), [
    ['Wide', [['a', 0, 'int'], ['b', 4, 'unknown'], ['c', 8, 'unknown']]],
    ['Small', [['x', 0, 'int'], ['y', 4, 'int']]],
  ]);
  assert.equal(published.status.stopReason, 'budget-exhausted');
});

test('REG-PDB-LF-INDEX: long shared chains need no recursion and are copied a bounded number of times', () => {
  const depth = 20000;
  const lists = Array.from({ length: depth }, (_, i) => (i ? list(member('m', 0), link(0x1000 + i - 1)) : list(member('m', 0))));
  const owners = Array.from({ length: 2000 }, (_, i) => struct('S', depth - i, 0x1000 + depth - 1 - i));
  const parsed = parseTpiStream(stream(...lists, ...owners));
  assert.equal(parsed.complete, true);
  const published = layouts(parsed);
  assert.equal(published[0].members.length, depth);
  // 200000 records may be copied; each copy costs its members and its records.
  assert.equal(published.length, 5);
  assert.equal(published.status.stopReason, 'budget-exhausted');
  assert.ok(published.typeRender.reasons.includes('split-field-list-budget'));
  // Links without members cost the same: 2000 owners must not walk 20000 each.
  const empty = Array.from({ length: depth }, (_, i) => list(...(i ? [link(0x1000 + i - 1)] : [])));
  const none = Array.from({ length: 2000 }, () => struct('N', 0, 0x1000 + depth - 1));
  assert.equal(layouts(parseTpiStream(stream(...empty, ...none))).length, 10);
  const two = parseTpiStream(stream(list(member('b', 4)), list(member('a', 0), link(0x1000)), struct('S', 2, 0x1001)));
  for (const [maxRecords, count] of [[3, 0], [4, 1]]) {
    assert.equal(new PdbDebugInfoProvider().aggregates({ parsed: { tpi: two, maxRecords } }).length, count, `budget ${maxRecords}`);
  }
  // The same chain closed into one cycle.
  const closed = parseTpiStream(stream(list(member('m', 0), link(0x1000 + depth - 1)), ...lists.slice(1)));
  assert.deepEqual([...closed.fieldListIssues], [['cycle', depth]]);
  assert.deepEqual(names(closed, 0x1000 + depth - 1), ['m']);
});

// REG-PDB-STATIC-MEMBER: LF_STMEMBER has a type and a name but no offset. It
// counts towards the declared members, so `struct Plain` (2 of each) was never
// complete although every member had been read.
const statics = (name, type = 0x74) => padded([...u16(0x150e), 3, 0, ...u32(type), ...text(name)]);

test('REG-PDB-STATIC-MEMBER: the clang layout keeps static and instance members apart', () => {
  // struct Plain { static int count; int first; static double label; double second; };
  // The first child as clang 18.1.3 writes it:
  assert.equal(Buffer.from(statics('count')).toString('hex'), '0e15030074000000636f756e7400f2f1');
  const fields = list(statics('count'), member('first', 0), statics('label', 0x41), member('second', 8, 0x41));
  const parsed = parseTpiStream(stream(fields, struct('Plain', 4, 0x1000, 16)));
  assert.equal(parsed.complete, true);
  assert.equal(parsed.unmodelled.size, 0);
  const [plain] = layouts(parsed);
  assert.deepEqual(plain.members.map(({ name, offset, type }) => [name, offset, type.name]), [['first', 0, 'int'], ['second', 8, 'double']]);
  assert.deepEqual(plain.staticMembers.map(({ type, ...rest }) => [rest, type.name]), [[{ name: 'count' }, 'int'], [{ name: 'label' }, 'double']]);
  assert.equal(describeTypeIndex(0x1001, parsed.types).complete, true);
});

test('REG-PDB-STATIC-MEMBER: statics are counted across a split list, and never as anything else', () => {
  const parts = [list(statics('t')), list(member('b', 4), link(0x1000)), list(statics('s'), member('a', 0), link(0x1001))];
  for (const [count, published] of [[2, 0], [3, 0], [4, 1], [5, 0]]) {
    assert.equal(layouts(parseTpiStream(stream(...parts, struct('S', count, 0x1002)))).length, published, `declared ${count}`);
  }
  const [whole] = layouts(parseTpiStream(stream(...parts, struct('S', 4, 0x1002))));
  assert.deepEqual([whole.members.map((m) => m.name), whole.staticMembers.map((m) => m.name)], [['a', 'b'], ['s', 't']]);
  const only = parseTpiStream(stream(list(statics('z')), struct('OnlyStatic', 1, 0x1000, 1)));
  assert.deepEqual(layouts(only).map(({ members, staticMembers }) => [members.length, staticMembers.length]), [[0, 1]]);
  for (const [records, at] of [
    [[list(enumerate('A', 0), statics('s')), enumeration('E', 1, 0x1000)], 0x1001],
    [[list(statics('s')), list(enumerate('A', 0), link(0x1000)), enumeration('E', 1, 0x1001)], 0x1002],
  ]) assert.equal(parseTpiStream(stream(...records)).types.get(at).complete, false, 'an enum has no static member');
});

test('REG-PDB-STATIC-MEMBER: a record that is not whole proves nothing', () => {
  const s = statics('s');
  for (const [label, child] of [
    ['no name', s.slice(0, 8)], ['name not ended', [...s.slice(0, 8), 0x73]],
    ['no filler', [...u16(0x150e), 3, 0, ...u32(0x74), 0x73, 0]],
    ['wrong filler', [...u16(0x150e), 3, 0, ...u32(0x74), 0x73, 0, 0xf1, 0xf2]],
  ]) {
    const parsed = parseTpiStream(stream(list(member('a', 0), child, label === 'no filler' ? member('b', 4) : []), struct('S', 2, 0x1000)));
    assert.equal(parsed.types.get(0x1000).complete, false, label);
    assert.ok(parsed.unmodelled.has(0x150e), label);
    assert.deepEqual(parsed.types.get(0x1000).members[0], { name: 'a', typeIndex: 0x74, offset: 0 }, label);
    assert.deepEqual(layouts(parsed), [], label);
  }
});

test('REG-PDB-LF-INDEX: a count that needs more than 16 bits is compared by its low 16', () => {
  // clang 18 declares 70000 members as 4464 and 65536 as 0.
  const chain = (total, child) => {
    const records = [];
    for (let left = total; left > 0; left -= Math.min(left, 3000)) {
      records.push(list(...Array.from({ length: Math.min(left, 3000) }, () => child), records.length ? link(0x1000 + records.length - 1) : []));
    }
    return records;
  };
  for (const [total, declared, whole] of [[70000, 4464, true], [65536, 0, true], [65535, 65535, true], [70000, 4465, false], [4464, 4463, false], [3001, 0, false]]) {
    const records = chain(total, member('m', 0));
    const parsed = parseTpiStream(stream(...records, struct('Huge', declared, 0x1000 + records.length - 1)));
    assert.equal(parsed.complete, whole, `${total} as ${declared}`);
    assert.deepEqual(layouts(parsed).map((l) => l.members.length), whole ? [total] : []);
  }
  const values = chain(65537, enumerate('A', 0));
  assert.equal(parseTpiStream(stream(...values, enumeration('E', 1, 0x1000 + values.length - 1))).complete, true);
});

test('REG-PDB-CLASS-CHILDREN: classes with bases, vtables, methods and nested types are read whole', () => {
  // TPI stream clang 18.1.3 and lld-link 18.1.3 write for
  //   struct A { int a; };  struct Plain { int p; };
  //   struct V1 { virtual void f(); virtual int g(int); int v; };
  //   struct D1 : A, Plain { short s; void m(); void m(int); static int st; struct N { long q; } n; enum E { X, Y } e; typedef int TD; };
  //   struct VB : virtual A { int b; virtual ~VB(); };
  //   struct VI : VB { __int64 w; bool t; unsigned short us; };
  //   struct Over : V1 { void f() override; float o; };
  //   struct T { short a; unsigned short b; long c; unsigned long d; __int64 e; unsigned __int64 f; bool g; char16_t h; char32_t i;
  //     signed char j; char k; wchar_t l; long double m; char8_t *n; };
  const parsed = parseTpiStream(new Uint8Array(gunzipSync(Buffer.from('H4sIAAAAAAACA32U204UQRCGv+5ZluXg0jsw8RiUg0YwIRANHm4cCGC8QS8A9dIDIgrISU3QGC99Fh/Fp3HXB8BUde/s7OziJJut7v6ru6r+qn/g95y5'
    + 'B+DgkYM/vdDH6WkJOD2N5IQrxv8qwZZvnJ4Efljavo05Zh4urG/MpSmNepl+LOv1fqwzDgYxsuPkrcGSoYyJxesSfS4KMUTO31QK//2YWJ48DrjjNpyh'
    + 'HHDzRHHfCHI755JI8RU+U0uG6QmYtzTqsu51PpctGnXJo4S1lYCROF0hjyxmzBl5L3n8ksePdsUsKGQhTbnR9fzpzsvtPcWoleF+drz14MGq4lZTfbAe'
    + 'E8U2kQo+R/4NLxinN7FUrNRhyHmvZfF6dmc5XWrlNRC4aHIg61qBg86zVt1jyrGcxcIJMOzghChmJGJQMY262OcclGjUhZuacnNENfB0dIzuV7XGe8qf'
    + 'Ux42GUosIw52adRdgmJWgy2Y5WDLPWtLKJ8DOJu4VsVGCvxUieJmj8BLhC8D9nzOp5Tjqx2/r7wI/mIbvpO/pp82OQfBr2Ivt/l18pnxcma/bSz6/lzM'
    + '5swgfkbnwwRur+Vm7mrOHi1wLuuJAucyTyZwOKbzYpD5Gs/Nl+OVztdk8Pm+sUhznq6HPXn3WiHeLAbMGbPw5PPmoXqIkfncLMQt66lC3DdC7xF6T2JN'
    + 'NdaP1JJepp3XAXk3wtpbubm/8L93MVQxsQQalWECqFLxuoVlxuXXPp4OXbOdM5XV3uY1z7rZjC+vf7fD/b4HDXfcmRr82Nf6sca/EuoxGuphC5xKfYaR'
    + '3L+oPYvwdaz2mOr8pyP+ep3swdq7OV5nC29J3PMFjmR9v0t+8yG/DlwX3cl4zt3RqoXfa9ZJuGnxYHjooLser2noa2nKrzCntaAHzdwtr2jOb4nXao+r'
    + 'dr3J6iYaJfaE1vBtroZbap9oDd+p/RWYZNvrm+TFe7X3gSk+qH0ATLOj9gJS4121v5XhHnuaSxXsYk5D0lwu3XtixXf1ymEX/TtRH9Gz5TZdavf5B6Rn'
    + 'DAYoCAAA', 'base64'))));
  assert.equal(parsed.complete, true);
  assert.equal(parsed.fieldListIssues.size, 0);
  const of = new Map(layouts(parsed).map((l) => [l.name, l]));
  const shown = (name) => of.get(name).members.map((m) => `${m.offset} ${m.type.name} ${m.name}`);
  assert.deepEqual(shown('V1'), ['8 int v']);
  assert.equal(of.get('V1').hasVtablePointer, true);
  assert.deepEqual(shown('D1'), ['8 short s', '12 struct D1::N n', '16 enum D1::E e']);
  assert.deepEqual(of.get('D1').bases.map((b) => [b.offset, b.type.name]), [[0, 'struct A'], [4, 'struct Plain']]);
  assert.deepEqual(of.get('D1').staticMembers.map((m) => m.name), ['st']);
  assert.equal(of.get('D1').hasVtablePointer, false);
  assert.deepEqual(shown('VB'), ['16 int b']);
  assert.deepEqual(of.get('VB').virtualBases.map(({ type, ...rest }) => [type.name, rest]), [['struct A', { pointerOffset: 8, tableIndex: 1, indirect: false }]]);
  assert.deepEqual(shown('VI'), ['24 __int64 w', '32 bool t', '34 unsigned short us']);
  assert.equal(of.get('VI').virtualBases[0].indirect, true);
  assert.deepEqual(of.get('VI').bases.map((b) => b.type.name), ['struct VB']);
  assert.deepEqual(shown('Over'), ['16 float o']);
  assert.deepEqual(shown('T'), ['0 short a', '2 unsigned short b', '4 long c', '8 unsigned long d', '16 __int64 e', '24 unsigned __int64 f',
    '32 bool g', '34 char16_t h', '36 char32_t i', '40 char j', '41 char k', '42 wchar_t l', '48 double m', '56 char8_t * n']);
  assert.ok(of.get('T').members.every((m) => m.type.complete));
});

const base = (type, at = 0) => padded([...u16(0x1400), 3, 0, ...u32(type), ...u16(at)]);
const vbase = (type, pointer, leaf = 0x1401) => padded([...u16(leaf), 3, 0, ...u32(type), ...u32(pointer), ...u16(8), ...u16(1)]);
const vtable = (type, pad = 0) => [...u16(0x1409), ...u16(pad), ...u32(type)];
const nested = (name, type, pad = 0) => padded([...u16(0x1510), ...u16(pad), ...u32(type), ...text(name)]);
const overloads = (name, count, methods) => padded([...u16(0x150f), ...u16(count), ...u32(methods), ...text(name)]);
const oneMethod = (name, type, attributes = 3) => padded([...u16(0x1511), ...u16(attributes), ...u32(type), ...(attributes & 16 ? u32(0) : []), ...text(name)]);
const pointerTo = (type) => [...u16(0x1002), ...u32(type), ...u32(0x1000c)];
const memberFunction = [...u16(0x1009), ...u32(3), ...u32(0x1000), ...u32(0), 0, 0, 0, 0, ...u32(0), ...u32(0)];

test('REG-PDB-CLASS-CHILDREN: a child backs a class only with the record it names', () => {
  const a = member('a', 16);
  // 0x1000 list, 0x1001 the class, then the records the children may name.
  const others = [struct('B', 0, 0, 4), pointerTo(0x1002), memberFunction,
    [...u16(0x1206), 3, 0, 0, 0, ...u32(0x1004), 0x13, 0, 0, 0, ...u32(0x1004), ...u32(8)], [...u16(0x1206), 3, 0, 1, 0, ...u32(0x1004)],
    [...u16(0x1206), 3, 0, 0, 0, ...u32(0x1004), ...u32(0)], [...u16(0x1206)]];
  const B = 0x1002, P = 0x1003, M = 0x1004, L = 0x1005, BAD = 0x1006, LONG = 0x1007, EMPTY = 0x1008, NONE = 0x1009;
  const minusOne = [0, 0x80, 0xff];
  const read = (count, ...children) => parseTpiStream(stream(list(...children, a), struct('C', count, 0x1000), ...others));
  for (const [label, count, ...children] of [
    ['base', 2, base(B)], ['interface base', 2, [...u16(0x151a), ...base(B).slice(2)]],
    ['virtual base', 2, vbase(B, P)], ['indirect virtual base', 2, vbase(B, 0x603, 0x1402)],
    ['vtable', 2, vtable(P)], ['nested', 2, nested('N', B)], ['nested primitive', 2, nested('N', 0x74)],
    ['nested with attributes', 2, [...u16(0x1512), 3, 0, ...nested('N', B).slice(4)]],
    ['method', 2, oneMethod('m', M)], ['new virtual method', 2, oneMethod('m', M, 0x13)], ['new pure virtual method', 2, oneMethod('m', M, 0x1b)], ['two overloads', 3, overloads('m', 2, L)],
  ]) {
    const parsed = read(count, ...children);
    assert.equal(parsed.complete, true, label);
    assert.deepEqual(layouts(parsed).map((l) => l.name), ['C'], label);
    for (const wrong of [count - 1, count + 1]) {
      const refused = read(wrong, ...children);
      assert.deepEqual(layouts(refused), [], `${label} declared ${wrong}`);
      assert.equal(refused.complete, false, `${label} declared ${wrong}`);
      assert.deepEqual([...refused.fieldListIssues], [['count-mismatch', 1]]);
    }
  }
  for (const [label, count, child, kept = 1] of [
    ['base that is a pointer', 2, base(P)], ['base that is missing', 2, base(NONE)], ['base that is an int', 2, base(0x74)],
    ['virtual base without its pointer', 2, vbase(B, NONE)], ['virtual base of a method', 2, vbase(M, P)], ['vbptr that is an int', 2, vbase(B, 0x74)], ['vbptr of an unknown kind', 2, vbase(B, 0x803)],
    ['vtable that is a class', 2, vtable(B)], ['vtable with padding set', 2, vtable(P, 1)],
    ['nested type that is missing', 2, nested('N', NONE)], ['nested type zero', 2, nested('N', 0)], ['nested with padding set', 2, nested('N', B, 1)],
    ['method that is a class', 2, oneMethod('m', B)], ['method that is a list', 2, oneMethod('m', L)],
    ['one overload of two', 2, overloads('m', 1, L)], ['three overloads of two', 4, overloads('m', 3, L)], ['no overload', 1, overloads('m', 0, L)],
    ['overloads that are a method', 2, overloads('m', 1, M)], ['overload list with padding set', 2, overloads('m', 1, BAD)],
    ['overload list with a rest', 2, overloads('m', 1, LONG)], ['no overload in an empty list', 1, overloads('m', 0, EMPTY)],
    ['base before the object', 2, padded([...base(B).slice(0, 8), ...minusOne])],
    ['vbptr before the object', 2, padded([...vbase(B, P).slice(0, 12), ...minusOne, ...u16(1)])],
    ['base without filler', 2, base(B).slice(0, 10)], ['base cut short', 2, base(B).slice(0, 8), 0],
    ['virtual base cut short', 2, vbase(B, P).slice(0, 12), 0], ['a kind nobody knows', 2, [...u16(0x1530), 0, 0, ...u32(0)], 0],
  ]) {
    const parsed = read(count, child);
    const fields = parsed.types.get(0x1000);
    assert.equal(fields.complete, false, label);
    assert.equal(parsed.complete, false, label);
    assert.deepEqual(layouts(parsed), [], label);
    if (kept) assert.deepEqual(fields.members.map((m) => m.name), ['a'], `${label}: the member behind it stays readable`);
  }
  // The same check holds behind a link, in either part.
  for (const [head, tail, count, whole] of [[base(B), a, 2, true], [base(P), a, 2, false], [a, base(B), 2, true], [a, base(P), 2, false]]) {
    const parsed = parseTpiStream(stream(list(head, link(0x1009)), struct('C', count, 0x1000), ...others, list(tail)));
    assert.equal(parsed.complete, whole);
    assert.equal(layouts(parsed).length, whole ? 1 : 0);
  }
});

test('REG-PDB-CLASS-CHILDREN: overloads need the type of every method', () => {
  const read = (...types) => parseTpiStream(stream(memberFunction, [...u16(0x1206), ...types.flatMap((type) => [3, 0, 0, 0, ...u32(type)])],
    list(overloads('m', types.length, 0x1001), member('a', 0)), struct('C', types.length + 1, 0x1002)));
  assert.equal(read(0x1000, 0x1000).complete, true);
  for (const types of [[0x7777, 0x8888], [0x1000, 0x7777], [0x1001], [0x74]]) {
    const parsed = read(...types);
    assert.equal(parsed.complete, false);
    assert.deepEqual(layouts(parsed), []);
    assert.deepEqual([...parsed.fieldListIssues], [['unbacked-reference', 1]]);
  }
});

test('REG-PDB-CLASS-CHILDREN: classes with many methods leave the other types where they were', () => {
  // clang 18: 26 classes with 8000 methods each hid `struct Small` and `Wide`.
  const methods = overloads('m', 3, 0x1001);
  const records = [memberFunction, [...u16(0x1206), ...[0, 1, 2].flatMap(() => [3, 0, 0, 0, ...u32(0x1000)])],
    list(methods, member('v', 0)), struct('Heavy', 4, 0x1002), struct('Heavier', 7, 0x1005),
    list(methods, methods, member('v', 0)),
    list(member('b', 4), member('c', 8)), list(member('a', 0), link(0x1006)), struct('Wide', 3, 0x1007),
    list(member('y', 4)), list(methods, member('x', 0), link(0x1009)), struct('Split', 5, 0x100a),
    list(member('t', 0)), struct('Tiny', 1, 0x100c)];
  const names = (maxRecords) => {
    const result = { parsed: { tpi: parseTpiStream(stream(...records)), maxRecords } };
    const published = new PdbDebugInfoProvider().aggregates(result);
    assert.ok(published.every((layout) => layout.members.every((m) => m.type.name === 'int')));
    return published.map((layout) => layout.name);
  };
  // `Wide` costs 3 members and 2 records, `Split` 2 and 2: no method is copied.
  assert.deepEqual(names(9), ['Heavy', 'Heavier', 'Wide', 'Split', 'Tiny']);
  assert.deepEqual(names(8), ['Heavy', 'Heavier', 'Wide', 'Tiny']);
  // One that does not fit leaves the room to the next.
  assert.deepEqual(names(4), ['Heavy', 'Heavier', 'Split', 'Tiny']);
});

test('REG-PDB-CLASS-CHILDREN: the bases of a split class count as copies in either record', () => {
  const parsed = parseTpiStream(stream(struct('B', 0, 0, 4), pointerTo(0x1000), list(base(0x1000, 4), vbase(0x1000, 0x1001), member('b', 8)),
    list(base(0x1000), vbase(0x1000, 0x1001), member('a', 12), link(0x1002)), struct('Derived', 6, 0x1003)));
  // 6 children and 2 records.
  const published = (maxRecords) => new PdbDebugInfoProvider().aggregates({ parsed: { tpi: parsed, maxRecords } });
  assert.deepEqual(published(8).map((l) => [l.name, l.bases.map((b) => b.offset), l.virtualBases.length]), [['Derived', [0, 4], 2]]);
  assert.deepEqual(published(7), []);
});

test('REG-PDB-CLASS-CHILDREN: the type budget goes to members, then statics, then split lists, then classes', () => {
  const parsed = parseTpiStream(stream(struct('B', 0, 0, 4),
    list(base(0x1000), member('d', 4)), struct('Class', 2, 0x1001), list(member('s2', 4)), list(member('s1', 0), link(0x1003)), struct('Split', 2, 0x1004),
    list(statics('n'), member('c', 0)), struct('Counted', 2, 0x1006), list(member('p', 0)), struct('Plain', 1, 0x1008)));
  const known = (maxTypeWork) => new PdbDebugInfoProvider().aggregates({ parsed: { tpi: parsed, maxTypeWork } })
    .filter(({ members }) => members.every((m) => m.type.name === 'int')).map(({ name }) => name).sort();
  assert.deepEqual([1, 3, 5, 6].map(known), [['Plain'], ['Counted', 'Plain'], ['Counted', 'Plain', 'Split'], ['Class', 'Counted', 'Plain', 'Split']]);
});

test('REG-PDB-ENUM-BOOL: an enum over bool has the width of bool', () => {
  const values = list(enumerate('No', 0), enumerate('Yes', 1));
  const over = (type) => parseTpiStream(stream(values, padded([...u16(0x1507), ...u16(2), 0, 0, ...u32(type), ...u32(0x1000), ...text('E')])));
  assert.deepEqual(describeTypeIndex(0x1001, over(0x30).types), { name: 'enum E', widthBits: 8, class: 'integer', complete: true });
  assert.equal(describeTypeIndex(0x1001, over(0x40).types).complete, false);
});

test('REG-PDB-CLASS-CHILDREN: classes do not take the type budget of plain structures', () => {
  const parsed = parseTpiStream(stream(struct('B', 0, 0, 4), list(base(0x1000), member('a', 4)), struct('C', 2, 0x1001),
    list(member('x', 0), member('y', 4)), struct('Small', 2, 0x1003)));
  const published = new PdbDebugInfoProvider().aggregates({ parsed: { tpi: parsed, maxTypeWork: 2 } });
  assert.deepEqual(published.map(({ name, members }) => [name, members.map((m) => m.type.name)]), [['C', ['unknown']], ['Small', ['int', 'int']]]);
});

// TPI stream clang 18.1.3 and lld-link 18.1.3 write for
//   struct Fwd; enum class Flag : unsigned char { None, All };
//   struct Fwd { short a, b; };
//   struct Bits { unsigned a : 3; unsigned b : 5; int c : 24; bool d : 1; Flag e : 2; unsigned long long f : 40; int plain; };
//   struct Arrays { int one[10]; short two[2][3]; Fwd three[4]; const Fwd four[2]; int *five[5]; Flag six[7]; bool seven[1]; Bits eight[2][2]; int tail[]; };
//   enum Big : unsigned long long { Zero = 0, Edge = 0x1fffffffffffff, Above = 0x20000000000001, Top = 0xffffffffffffffff };
//   enum Low : long long { Bottom = -0x7fffffffffffffff - 1, Minus = -1 };
//   struct Uses { Big big; Low low; };
const bitsAndArrays = () => parseTpiStream(new Uint8Array(gunzipSync(Buffer.from('H4sIAAAAAAACA3WTz04TURTGfzPTfxTQS3G0okGsSogLggkLd7ZEWRg0LiQmrCx2KJPUDmkHiiv7DD6BC5/Gp+AV7vgA1XPnIMXUSZr5vjn3fuf2++6Z'
    + '//nMew5gYMPAjwLMMZkUgMkkkArf9VfRtzwlvJq8b1AxqX4TjXWKIYx9rj07cTpk80VrX0CzSWarFGunQDCFi0GORa9eyfEW4JHZFYKaH8p53ib9CCvY'
    + 'o9XrkdkG5dAHfw0oG9jttbvS7cO2oGaTX7lWxYDv5fgRsEFmDwhqi2FAYOScbQQXHD50uOjwJ4dLBgp0HJ5zOHK4asSbI4dTZ8NJrx33nRdl8OfNlRP1'
    + 'GV48nelZazBof8lX5lB9882igQU8bhCE0i//L1jhS8pLyo3J+QLYxsw+u6OOa7I76jSbTrOmewzYKp4RLhlI7ZbWKqqflq73r2i9rHxLz+Mp97W+pfyu'
    + '8o+XeroesN80m5vOP4k9s8KX5K6SjhLlywa2SY8HUZ5HaOAlR8npAFe/beAdR/FZlPM7Bs4Zxue6v27gK8PoLOq7/St/+o2J4u5x6vg9Axek7biHy2oO'
    + '378/lenFf7Ja0fMvcXW3BPscIlnInV2d0in8k8XsWdofRnknAa7P67+zcRANknw2quOJex7wqtONLr95TmGN1mFyFjG9bjJ5n5yQ2VXKYQF8yeChkcnV'
    + 'UdqJZZLspvaqjvU4450kTZPPMmPX9d7E/dMhqzqby5Krgb1klOvtJSPRa6hHjXzm4q5m8tjNVC8Zkdl19erJlFdmhg/T96cO9jduyQou3AQAAA==', 'base64'))));
const shownMembers = (parsed, name) => layouts(parsed).find((l) => l.name === name).members.map((m) => [m.offset, m.name, m.type]);

test('REG-PDB-BIT-FIELD: a bit-field has its type, width and first bit', () => {
  const parsed = bitsAndArrays();
  assert.equal(parsed.complete, true);
  assert.equal(parsed.unmodelled.size, 0);
  const field = (name, sizeBytes, bitOffset, bitSize) => ({ name, sizeBytes, class: 'bit-field', bitOffset, bitSize, complete: true });
  assert.deepEqual(shownMembers(parsed, 'Bits').slice(0, 6), [
    [0, 'a', field('unsigned : 3', 4, 0, 3)], [0, 'b', field('unsigned : 5', 4, 3, 5)], [0, 'c', field('int : 24', 4, 8, 24)],
    [4, 'd', field('bool : 1', 1, 0, 1)], [4, 'e', field('enum Flag : 2', 1, 1, 2)], [8, 'f', field('unsigned __int64 : 40', 8, 0, 40)],
  ]);
  const [, , shown] = pdbTypeLayouts(parsed.types, new Set(['Bits'])).get('Bits').fields;
  assert.deepEqual(shown, { name: 'c', offset: 0, type: 'int : 24 (bit 8)', size: 4, isBitfield: true, bitOffset: 8, bitSize: 24 });
});

test('REG-PDB-BIT-FIELD: one that does not fit its type stays unknown', () => {
  const bits = (type, size, at) => [...u16(0x1205), ...u32(type), size, at];
  const read = (record, sizeBytes = 4) => parseTpiStream(stream(padded(record), list(member('b', 0, 0x1000)), struct('S', 1, 0x1001, sizeBytes)));
  const type = (record) => describeTypeIndex(0x1000, read(record).types);
  assert.equal(type(bits(0x74, 32, 0)).name, 'int : 32');
  assert.equal(type(bits(0x74, 1, 31)).complete, true);
  for (const [label, ...record] of [['no bits', 0x74, 0, 0], ['past the unit', 0x74, 2, 31], ['too wide', 0x74, 33, 0], ['over a float', 0x40, 3, 0],
    ['over a pointer', 0x674, 3, 0], ['over itself', 0x1000, 3, 0], ['over a missing type', 0x1009, 3, 0], ['over a structure', 0x1002, 3, 0]]) {
    assert.deepEqual(type(bits(...record)), { name: 'unknown', complete: false }, label);
  }
  const cut = parseTpiStream(stream(bits(0x74, 3, 0).slice(0, 7)));
  assert.deepEqual([...cut.unmodelled], [0x1205]);
  assert.equal(describeTypeIndex(0x1000, cut.types).name, 'unknown');
  // Only a member has bits: a pointer to them is no exact type.
  const pointed = parseTpiStream(stream(padded(bits(0x74, 3, 0)), pointerTo(0x1000)));
  assert.deepEqual([describeTypeIndex(0x1001, pointed.types).name, describeTypeIndex(0x1001, pointed.types).complete], ['unknown *', false]);
  // The panel drops a field that ends behind its structure; the unit may.
  assert.equal(pdbTypeLayouts(read(bits(0x74, 3, 0), 1).types, new Set(['S'])).get('S').fields[0].size, undefined);
});

test('REG-PDB-ARRAY: an array has its bounds, also when the element is declared before it is defined', () => {
  const arrays = shownMembers(bitsAndArrays(), 'Arrays');
  assert.deepEqual(arrays.map(([offset, name, type]) => [offset, type.name, name, type.sizeBytes, type.complete]), [
    [0, 'int[10]', 'one', 40, true], [40, 'short[2][3]', 'two', 12, true], [52, 'struct Fwd[4]', 'three', 16, true],
    [68, 'const struct Fwd[2]', 'four', 8, true], [80, 'int *[5]', 'five', 40, true], [120, 'enum Flag[7]', 'six', 7, true],
    [127, 'bool[1]', 'seven', 1, true], [128, 'struct Bits[2][2]', 'eight', 96, true], [224, 'int[]', 'tail', 0, false],
  ]);
  assert.deepEqual(arrays[1][2].dims, [2, 3]);
  assert.deepEqual(arrays[8][2].dims, []);
});

test('REG-PDB-ARRAY: bounds that the records do not prove are left open', () => {
  const array = (element, size) => [...u16(0x1503), ...u32(element), ...u32(0x23), ...u16(size), 0, 0xf1];
  const declared = (name, keyword = 0x1505) => { const record = struct(name, 0, 0, 0); record[0] = keyword & 255; record[4] = 0x80; return record; };
  const type = (...records) => { const t = describeTypeIndex(0x1000, parseTpiStream(stream(...records)).types); return [t.name, t.complete]; };
  assert.deepEqual(type(array(0x74, 12)), ['int[3]', true]);
  assert.deepEqual(type(array(0x74, 10)), ['int[]', false]);
  assert.deepEqual(type(array(0x3, 10)), ['void[]', false]);
  assert.deepEqual(type(array(0x1000, 8)), ['unknown', false]);
  assert.deepEqual(type(array(0x1001, 12), array(0x1000, 12)).at(1), false);
  assert.deepEqual(type(array(0x1001, 12), array(0x74, 8)), ['int[][2]', false]);
  const fields = list(member('a', 0)), other = list(member('b', 0));
  const F = declared('F');
  const unique = (record, name) => padded([...record.slice(0, 5), record[5] | 2, ...record.slice(6, 20), ...text('F'), ...text(name)]);
  assert.deepEqual(type(array(0x1001, 8), unique(F, 'X'), fields, unique(struct('F', 1, 0x1002, 4), 'X')), ['struct F[2]', true]);
  assert.deepEqual(type(array(0x1001, 8), F, fields, struct('F', 1, 0x1002, 4)), ['struct F[2]', true]);
  // cl marks a class of floats (0x0800); a property nobody knows leaves the size.
  const marked = (high) => { const record = struct('F', 1, 0x1002, 4); record[5] = high; return record; };
  assert.deepEqual(type(array(0x1001, 8), F, fields, marked(0x08)), ['struct F[2]', true]);
  assert.deepEqual(type(array(0x1001, 8), F, fields, marked(0x40)), ['struct F[2]', false]);
  for (const [label, ...rest] of [
    ['no definition', F, fields], ['of another name', F, fields, struct('G', 1, 0x1002, 4)], ['a class of that name', F, fields, [...u16(0x1504), ...struct('F', 1, 0x1002, 4).slice(2)]],
    ['another unique name', unique(F, 'X'), fields, unique(struct('F', 1, 0x1002, 4), 'Y')], ['a modifier of an unknown kind', [...u16(0x1001), ...u32(0x1004), 0x10, 0, 0xf2, 0xf1], fields, struct('F', 1, 0x1002, 4), F],
    ['a definition with a wrong count', F, fields, struct('F', 2, 0x1002, 4)], ['two that differ', F, fields, struct('F', 1, 0x1002, 4), other, struct('F', 1, 0x1004, 8)],
    ['unnamed', declared('<unnamed-tag>'), fields, struct('<unnamed-tag>', 1, 0x1002, 4)],
  ]) assert.equal(type(array(0x1001, 8), ...rest)[1], false, label);
  // The element itself is still a declaration.
  assert.equal(describeTypeIndex(0x1001, parseTpiStream(stream(array(0x1001, 8), F, fields, struct('F', 1, 0x1002, 4))).types).complete, false);
  // An enum keeps the width of its declaration, and is exact with its values.
  const E = [...u16(0x1507), ...u16(0), 0x80, 0, ...u32(0x74), ...u32(0), ...text('E'), 0xf2, 0xf1];
  const bitsOf = [...u16(0x1205), ...u32(0x1001), 3, 0, 0xf2, 0xf1];
  assert.deepEqual(type(array(0x1001, 8), E), ['enum E[2]', false]);
  assert.deepEqual(type(array(0x1001, 8), E, list(enumerate('A', 0)), enumeration('E', 1, 0x1002)), ['enum E[2]', true]);
  assert.deepEqual(type(array(0x1001, 8), E, list(enumerate('A', 0)), enumeration('E', 2, 0x1002)), ['enum E[2]', false]);
  // An incomplete definition is no declaration that another one could answer.
  assert.deepEqual(type(array(0x1001, 8), struct('F', 2, 0x1002, 4), fields, struct('F', 1, 0x1002, 4)), ['struct F[2]', false]);
  assert.deepEqual(type(bitsOf, E), ['enum E : 3', false]);
  assert.deepEqual(type(bitsOf, E, list(enumerate('A', 0)), enumeration('E', 1, 0x1002)), ['enum E : 3', true]);
  // int tail[][3], and nullptr_t x[2][3], whose element has no known size.
  assert.deepEqual(type(array(0x1001, 0), array(0x74, 12)), ['int[][3]', false]);
  assert.deepEqual(type(array(0x1001, 48), array(0x103, 24)), ['unknown[2][]', false]);
  // typedef int Row[4]; volatile Row x[2]; const Row y;
  const modifier = (underlying, bits) => [...u16(0x1001), ...u32(underlying), ...u16(bits), 0xf2, 0xf1];
  assert.deepEqual(type(array(0x1001, 32), modifier(0x1002, 2), array(0x74, 16)), ['volatile int[2][4]', true]);
  assert.deepEqual(type(modifier(0x1001, 1), array(0x74, 16)), ['const int[4]', true]);
  assert.equal(type(array(0x1001, 32), modifier(0x1002, 0x10), array(0x74, 16))[1], false);
  // clang 18: `ext_vector_type(3)` floats v[3] are 48 bytes of 12-byte records.
  assert.deepEqual(type(array(0x1001, 48), array(0x40, 12)), ['float[4][3]', false]);
  assert.deepEqual(type(array(0x1001, 24), array(0x40, 12)), ['float[2][3]', true]);
  assert.deepEqual(type(array(0x1001, 96), array(0x674, 24)), ['int *[4][3]', true]);
  // 200 nested arrays end at the depth limit.
  const deep = Array.from({ length: 200 }, (_, i) => array(0x1001 + i, 4));
  assert.equal(type(...deep, array(0x74, 4))[1], false);
  assert.equal(describeTypeIndex(0x1000, parseTpiStream(stream(...deep, array(0x74, 4))).types).sizeBytes, 4);
});

test('REG-PDB-ARRAY: arrays and bit-fields cost no more type budget than before', () => {
  // Each member took 2 steps as `int[][][]` and 1 as an unknown bit-field.
  const array = (element, size) => [...u16(0x1503), ...u32(element), ...u32(0x23), ...u16(size), 0, 0xf1];
  const spent = (count, budget, ...records) => {
    const parsed = parseTpiStream(stream(...records, list(...Array.from({ length: count }, (_, i) => member('m', 0, 0x1000 + i)), member('last', 0)),
      struct('S', count + 1, 0x1000 + records.length, 4096)));
    const [layout] = new PdbDebugInfoProvider().aggregates({ parsed: { tpi: parsed, maxTypeWork: budget } });
    return layout.members.map((m) => m.type.name);
  };
  const arrays = [array(0x1003, 24), array(0x1003, 48), array(0x1003, 72), array(0x1004, 24), array(0x74, 12)];
  assert.deepEqual(spent(3, 7, ...arrays), ['int[1][2][3]', 'int[2][2][3]', 'int[3][2][3]', 'int']);
  const enumOf = [...u16(0x1507), ...u16(0), 0x80, 0, ...u32(0x74), ...u32(0), ...text('E'), 0xf2, 0xf1];
  const bits = (type, at) => [...u16(0x1205), ...u32(type), 1, at, 0xf2, 0xf1];
  assert.deepEqual(spent(3, 4 + 1, bits(0x74, 0), bits(0x74, 1), bits(0x1003, 2), enumOf), ['int : 1', 'int : 1', 'enum E : 1', 'int']);
});

test('REG-PDB-ENUM-64: enumerators above 2^53 are kept exactly', () => {
  const parsed = bitsAndArrays();
  const values = new Map([...parsed.types.values()].filter((r) => r.kind === 'enum')
    .map((r) => [r.name, [r.complete, ...parsed.types.get(r.fieldList).enumerators.map((e) => e.value)]]));
  assert.deepEqual(values.get('Big'), [true, 0, 2 ** 53 - 1, 2n ** 53n + 1n, 2n ** 64n - 1n]);
  assert.deepEqual(values.get('Low'), [true, 2n ** 63n, 2n ** 64n - 1n]);
  assert.deepEqual(shownMembers(parsed, 'Uses').map(([, , type]) => [type.name, type.widthBits, type.complete]), [['enum Big', 64, true], ['enum Low', 64, true]]);
  const numeric = (leaf, ...bytes) => parseTpiStream(stream(list(padded([...u16(0x1502), 3, 0, ...u16(leaf), ...bytes, ...text('A')])), enumeration('E', 1, 0x1000)));
  const low = numeric(0x8009, 0, 0, 0, 0, 0, 0, 0, 0x80);
  assert.equal(low.complete, true);
  assert.equal(low.types.get(0x1000).enumerators[0].value, -(2n ** 63n));
  // A floating-point value is no enumerator, and an offset has to be a number.
  assert.equal(numeric(0x8006, 0, 0, 0, 0, 0, 0, 0xf8, 0x3f).complete, false);
  const far = padded([...u16(0x150d), 3, 0, ...u32(0x74), ...u16(0x800a), 255, 255, 255, 255, 255, 255, 255, 255, ...text('m')]);
  assert.equal(parseTpiStream(stream(list(far))).complete, false);
});

test('REG-PDB-CLASS-CHILDREN: interfaces and the older children of cvinfo.h are read', () => {
  const interfaceOf = (...args) => { const record = struct(...args); record[0] = 0x19; return record; };
  const a = member('a', 8);
  const read = (count, child) => parseTpiStream(stream(interfaceOf('I', 0, 0, 8), pointerTo(0x1000), memberFunction, list(child, a), interfaceOf('J', count, 0x1003)));
  const friendClass = (type, pad = 0) => [...u16(0x140a), ...u16(pad), ...u32(type)];
  const named = (leaf, type, attributes = 0) => padded([...u16(leaf), ...u16(attributes), ...u32(type), ...text('f')]);
  const vtableAt = (type, at, pad = 0) => [...u16(0x140c), ...u16(pad), ...u32(type), ...u32(at)];
  for (const [label, child] of [['interface', [...u16(0x151a), ...base(0x1000).slice(2)]], ['friend class', friendClass(0x1000)], ['friend function', named(0x150c, 0x1002)],
    ['changed access', named(0x1513, 0x1000, 3)], ['vtable at an offset', vtableAt(0x1001, 4)]]) {
    const parsed = read(2, child);
    assert.equal(parsed.complete, true, label);
    const [, layout] = layouts(parsed).length === 2 ? layouts(parsed) : [null, layouts(parsed)[0]];
    assert.deepEqual([layout.name, layout.members.map((m) => m.name)], ['J', ['a']], label);
    assert.equal(layout.hasVtablePointer, label.startsWith('vtable'), label);
    assert.equal(read(3, child).complete, false, label);
  }
  assert.equal(describeTypeIndex(0x1004, read(2, friendClass(0x1000)).types).name, '__interface J');
  for (const [label, child] of [['friend that is missing', friendClass(0x1009)], ['friend with padding set', friendClass(0x1000, 1)], ['friend function with padding set', named(0x150c, 0x1002, 1)],
    ['access in no class', named(0x1513, 0x1001, 3)], ['vtable that is a class', vtableAt(0x1000, 4)], ['vtable before the object', vtableAt(0x1001, 0xfffffffc)], ['vtable with padding set', vtableAt(0x1001, 4, 1)]]) {
    const parsed = read(2, child);
    assert.equal(parsed.complete, false, label);
    assert.deepEqual(parsed.types.get(0x1003).members.map((m) => m.name), ['a'], label);
  }
  assert.equal(parseTpiStream(stream(pointerTo(0x74), list(member('a', 0), vtableAt(0x1000, 4).slice(0, 8)))).types.get(0x1001).complete, false);
  // A broken interface is passed over, as before: `Next` stays readable.
  const next = [list(member('a', 0)), struct('Next', 1, 0x1001, 4)];
  for (const broken of [interfaceOf('I', 0, 0, 8).slice(0, 10), interfaceOf('I', 0, 0, 0xffff), interfaceOf('I', 0, 0, 8).slice(0, 21)]) {
    const parsed = parseTpiStream(stream(broken, ...next));
    assert.deepEqual([[...parsed.unmodelled], layouts(parsed).map((l) => l.name)], [[0x1519], ['Next']]);
  }
  // At the end of the stream there are no bytes behind the cut either.
  const cutAtEnd = (leaf) => parseTpiStream(stream([...u16(leaf), 1, 0, 0, 0]));
  for (const leaf of [0x1504, 0x1505, 0x1506]) assert.equal(cutAtEnd(leaf).complete, false);
  assert.deepEqual([...cutAtEnd(0x1519).unmodelled], [0x1519]);
  // Nothing says how long a child of another kind is.
  assert.equal(read(2, [...u16(0x1530), 0, 0, ...u32(0)]).complete, false);
});
