import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';

import { DwarfDebugInfoProvider, parseDebugInfo } from '../../../js/analysis/debug/dwarf.js';

const abbrev = Uint8Array.from([
  0x01, 0x11, 0x00, 0x00, 0x00, // abbrev 1: DW_TAG_compile_unit
  0x02, 0x3c, 0x00, 0x00, 0x00, // abbrev 2: DW_TAG_partial_unit
  0x03, 0x41, 0x00, 0x00, 0x00, // abbrev 3: DW_TAG_type_unit
  0x04, 0x4a, 0x00, 0x00, 0x00, // abbrev 4: DW_TAG_skeleton_unit
  0x05, 0x24, 0x00, 0x00, 0x00, // abbrev 5: DW_TAG_base_type (non-unit root)
  0x06, 0x12, 0x00, 0x00, 0x00, // abbrev 6: DW_TAG_string_type (non-unit root)
  0x07, 0x11, 0x01, 0x00, 0x00, // abbrev 7: unit with children
  0x08, 0x2e, 0x00, 0x11, 0x01, 0x12, 0x0b, 0x03, 0x0e, 0x00, 0x00, // low_pc, high_pc, name
  0x00,                         // abbreviation table terminator
]);

const DW_UT = {
  compile: 0x01,
  type: 0x02,
  partial: 0x03,
  skeleton: 0x04,
  splitCompile: 0x05,
  splitType: 0x06,
};

function le32(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function le64(value) {
  let remaining = BigInt(value);
  const bytes = [];
  for (let index = 0; index < 8; index += 1) {
    bytes.push(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  return bytes;
}

function dwarf5Unit({ unitType, offsetSize = 4, addressSize = 8, extraHeader = [], die = [0x01] }) {
  const commonHeader = [
    0x05, 0x00, // version 5
    unitType,
    addressSize,
    ...(offsetSize === 8 ? le64(0n) : le32(0)), // abbrev offset
  ];
  const payload = [...commonHeader, ...extraHeader, ...die];
  return Uint8Array.from(offsetSize === 8
    ? [0xff, 0xff, 0xff, 0xff, ...le64(BigInt(payload.length)), ...payload]
    : [...le32(payload.length), ...payload]);
}

function parse(info) {
  return parseDebugInfo({ debug_info: info, debug_abbrev: abbrev });
}

function typeHeader(offsetSize) {
  const dieOffset = offsetSize === 8 ? 40 : 24;
  return [
    ...le64(0x1122334455667788n),
    ...(offsetSize === 8 ? le64(BigInt(dieOffset)) : le32(dieOffset)),
  ];
}

test('DWARF5 consumes unit_type-specific headers before the first DIE', () => {
  const cases = [
    { name: 'compile', unitType: DW_UT.compile, offsetSize: 4, extraHeader: [], die: [0x01], tag: 0x11, dieOffset: 12 },
    { name: 'partial', unitType: DW_UT.partial, offsetSize: 4, extraHeader: [], die: [0x02], tag: 0x3c, dieOffset: 12 },
    { name: 'type DWARF32', unitType: DW_UT.type, offsetSize: 4, extraHeader: typeHeader(4), die: [0x03], tag: 0x41, dieOffset: 24 },
    { name: 'type DWARF64', unitType: DW_UT.type, offsetSize: 8, extraHeader: typeHeader(8), die: [0x03], tag: 0x41, dieOffset: 40 },
    { name: 'skeleton', unitType: DW_UT.skeleton, offsetSize: 4, extraHeader: le64(0x8877665544332211n), die: [0x04], tag: 0x4a, dieOffset: 20 },
    { name: 'split compile', unitType: DW_UT.splitCompile, offsetSize: 4, extraHeader: le64(0x0102030405060708n), die: [0x01], tag: 0x11, dieOffset: 20 },
    { name: 'split type', unitType: DW_UT.splitType, offsetSize: 4, extraHeader: typeHeader(4), die: [0x03], tag: 0x41, dieOffset: 24 },
  ];

  for (const fixture of cases) {
    const result = parse(dwarf5Unit(fixture));
    assert.equal(result.complete, true, fixture.name);
    assert.deepEqual(result.diagnostics, [], fixture.name);
    assert.deepEqual([...result.dies.keys()], [fixture.dieOffset], fixture.name);
    assert.equal(result.dies.get(fixture.dieOffset)?.tag, fixture.tag, fixture.name);
  }
});

test('DWARF5 rejects unknown unit_type and mismatched root DIE tags', () => {
  const unknown = parse(dwarf5Unit({ unitType: 0x7f, offsetSize: 4, extraHeader: [], die: [0x01] }));
  assert.equal(unknown.complete, false);
  assert.ok(unknown.diagnostics.some((d) => d.includes('unsupported DWARF5 unit type')));

  const wrongRoot = parse(dwarf5Unit({ unitType: DW_UT.compile, offsetSize: 4, extraHeader: [], die: [0x05] }));
  assert.equal(wrongRoot.complete, false);
  assert.ok(wrongRoot.diagnostics.some((d) => d.includes('unexpected root DIE tag')));

  const stringRoot = parse(dwarf5Unit({ unitType: DW_UT.partial, die: [0x06] }));
  assert.equal(stringRoot.complete, false);
  assert.ok(stringRoot.diagnostics.some((d) => d.includes('unexpected root DIE tag 0x12')));
});

test('malformed DWARF5 roots invalidate only the affected unit DIEs', () => {
  for (const die of [[0x05], [0x01, 0x05]]) {
    const malformed = dwarf5Unit({ unitType: DW_UT.compile, die });
    const valid = dwarf5Unit({ unitType: DW_UT.compile });
    const parsed = parse(Uint8Array.from([...malformed, ...valid]));
    assert.equal(parsed.complete, false);
    assert.deepEqual([...parsed.dies.values()].map((entry) => entry.complete), [
      ...die.map(() => false),
      true,
    ]);
  }
});

test('truncated DWARF5 unit_type-specific headers fail closed', () => {
  const cases = [
    { name: 'type DWARF32', unitType: DW_UT.type, offsetSize: 4, extraHeader: typeHeader(4) },
    { name: 'type DWARF64', unitType: DW_UT.type, offsetSize: 8, extraHeader: typeHeader(8) },
    { name: 'skeleton', unitType: DW_UT.skeleton, offsetSize: 4, extraHeader: le64(1n) },
    { name: 'split compile', unitType: DW_UT.splitCompile, offsetSize: 4, extraHeader: le64(1n) },
    { name: 'split type', unitType: DW_UT.splitType, offsetSize: 4, extraHeader: typeHeader(4) },
  ];

  for (const fixture of cases) {
    const truncated = fixture.extraHeader.slice(0, -1);
    const result = parse(dwarf5Unit({ ...fixture, extraHeader: truncated, die: [] }));
    assert.equal(result.complete, false, fixture.name);
    assert.equal(result.dies.size, 0, fixture.name);
    assert.deepEqual(result.diagnostics, ['truncated DWARF5 unit header at 0x0'], fixture.name);
  }
});

test('#10044: a three-byte address consumes exactly its width before the next attribute', () => {
  const info = dwarf5Unit({
    unitType: DW_UT.compile, addressSize: 3,
    die: [7, 8, 0x20, 0x10, 0, 0x04, ...le32(0), 0],
  });
  const result = parseDebugInfo({ debug_info: info, debug_abbrev: abbrev, debug_str: Uint8Array.of(0x66, 0) });
  const die = result.dies.get(13);
  assert.equal(result.complete, true);
  assert.equal(die.attributes.get(0x11).value, 0x1020n);
  assert.equal(Number(die.attributes.get(0x12).value), 4);
  assert.equal(die.attributes.get(0x03).value, 'f');
});

test('#10044: scanning referenced strings is independent of the decompression cap', () => {
  const strings = new Uint8Array(512);
  strings[0] = 0x66;
  const compressed = Uint8Array.from([
    0x5a, 0x4c, 0x49, 0x42, ...le64(strings.length).reverse(), ...deflateSync(strings),
  ]);
  const provider = new DwarfDebugInfoProvider();
  const info = dwarf5Unit({
    unitType: DW_UT.compile, addressSize: 4,
    die: [7, 8, ...le32(0x1020), 0x04, ...le32(0), 0],
  });
  const probe = (stringSection, budget) => provider.probe({
    debugSections: { '.debug_info': info, '.debug_abbrev': abbrev, ...stringSection },
  }, { budget });
  const plain = probe({ '.debug_str': strings }, { maxBytesScanned: 128 });
  const inflated = probe({ '.zdebug_str': compressed }, { maxBytesScanned: 128 });
  assert.equal(provider.symbols(plain).records[0]?.name, 'f');
  assert.equal(provider.symbols(inflated).records[0]?.name, 'f');
  const explicitlyPermitted = probe({ '.zdebug_str': compressed }, { maxBytesScanned: 128, maxDecompressedBytes: 512 });
  assert.equal(provider.symbols(explicitlyPermitted).records[0]?.name, 'f');
  assert.equal(explicitlyPermitted.diagnostics.includes('DWARF decompression budget exhausted'), false);

  const exhausted = probe({ '.zdebug_str': compressed }, { maxBytesScanned: 128, maxDecompressedBytes: 128 });
  assert.ok(exhausted.diagnostics.includes('DWARF decompression budget exhausted'));
  assert.equal(exhausted.status.stopReason, 'budget-exhausted');
});

test('#10044: distinguishes absent .debug_info from a non-byte buffer', () => {
  assert.deepEqual(parseDebugInfo({}).diagnostics, ['missing .debug_info']);
  assert.deepEqual(parseDebugInfo({ debug_info:[0, 0, 0, 0] }).diagnostics, ['invalid .debug_info buffer']);
});
