import assert from 'node:assert/strict';
import test from 'node:test';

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
    'incomplete tail': [[list(a, link(0x1002)), struct('S', 2, 0x1000), list(member('z', 4), method('f'))], ['a', 'z'], null],
    'unknown child before the link': [[list(a, method('f'), link(0x1002)), struct('S', 2, 0x1000), tail], ['a', 'z'], null],
  };
  for (const [label, [records, shown, reason]] of Object.entries(cases)) {
    const parsed = parseTpiStream(stream(...records));
    assert.equal(parsed.types.get(0x1000).complete, false, label);
    assert.equal(parsed.complete, false, label);
    assert.deepEqual(layouts(parsed), [], label);
    assert.deepEqual(names(parsed, 0x1000), shown, label);
    assert.deepEqual([...parsed.fieldListIssues.keys()], reason ? [reason] : [], label);
  }
});

test('REG-PDB-LF-INDEX: the declared count is checked against the whole chain', () => {
  const lists = [list(member('b', 4), member('c', 8)), list(member('a', 0), link(0x1000))];
  for (const [count, published] of [[1, 0], [2, 0], [3, 1], [4, 0]]) {
    const parsed = parseTpiStream(stream(...lists, struct('S', count, 0x1001)));
    assert.equal(layouts(parsed).length, published, `struct ${count}`);
    assert.equal(describeTypeIndex(0x1002, parsed.types).complete, published === 1);
    // clang 18 writes 70000 members as 4464 (16 bits): the stream is not whole.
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
