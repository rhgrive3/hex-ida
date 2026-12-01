import test from 'node:test';
import assert from 'node:assert/strict';

import { parseDebugInfo, extractFunctionPrototypes } from '../../../js/analysis/debug/dwarf.js';

function u32le(v) {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function u64le(v) {
  const b = BigInt(v);
  const out = [];
  for (let i = 0; i < 8; i += 1) out.push(Number((b >> BigInt(i * 8)) & 0xffn));
  return out;
}

function strBytes(s) {
  return [...Buffer.from(s, 'utf8'), 0];
}

function buildSection(name, bytes) {
  return { name, bytes: new Uint8Array(bytes), address: 0n };
}

function buildDwarf4AbstractOriginBinary({ cyclic = false } = {}) {
  // Abbrev 1: compile_unit (DW_TAG=0x11, children=1, DW_AT_name=strp)
  // Abbrev 2: base_type (DW_TAG=0x24, children=0, DW_AT_name=strp, DW_AT_byte_size=data1, DW_AT_encoding=data1)
  // Abbrev 3: subprogram abstract (DW_TAG=0x2e, children=1, DW_AT_name=strp, DW_AT_type=ref4, DW_AT_inline=data1)
  // Abbrev 4: formal_parameter abstract (DW_TAG=0x05, children=0, DW_AT_name=strp, DW_AT_type=ref4)
  // Abbrev 5: subprogram concrete (DW_TAG=0x2e, children=0, DW_AT_abstract_origin=ref4, DW_AT_low_pc=addr, DW_AT_high_pc=data4)
  const abbrev = [
    1, 0x11, 1, 0x03, 0x0e, 0, 0,
    2, 0x24, 0, 0x03, 0x0e, 0x0b, 0x0b, 0x3e, 0x0b, 0, 0,
    3, 0x2e, 1, 0x03, 0x0e, 0x49, 0x13, 0x20, 0x0b, 0, 0,
    4, 0x05, 0, 0x03, 0x0e, 0x49, 0x13, 0, 0,
    5, 0x2e, 0, 0x31, 0x13, 0x11, 0x01, 0x12, 0x06, 0, 0,
    0,
  ];

  const debugStr = [];
  const addStr = (s) => {
    const off = debugStr.length;
    debugStr.push(...strBytes(s));
    return off;
  };
  const sCu = addStr('unit.c');
  const sShort = addStr('short');
  const sFn = addStr('process_short');
  const sA = addStr('a');
  const sB = addStr('b');

  // Construct .debug_info body (CU header = 11 bytes: unit_length(4), version=4(2), abbrev_off=0(4), addr_size=8(1))
  const body = [];
  const pushUleb = (v) => body.push(v);

  // Offset 11: CU DIE (abbrev 1) -> 1 + 4 = 5 bytes -> next = 16
  pushUleb(1);
  body.push(...u32le(sCu));

  // Offset 16: base_type short (abbrev 2) -> 1 + 4 + 1 + 1 = 7 bytes -> next = 23
  const shortTypeOff = 11 + body.length;
  pushUleb(2);
  body.push(...u32le(sShort));
  body.push(2); // byte_size = 2
  body.push(5); // DW_ATE_signed = 5

  // Offset 23: abstract subprogram (abbrev 3) -> 1 + 4 + 4 + 1 = 10 bytes -> next = 33
  const absFnOff = 11 + body.length;
  pushUleb(3);
  body.push(...u32le(sFn));
  body.push(...u32le(shortTypeOff));
  body.push(1);

  // Offset 33: formal_param a (abbrev 4) -> 1 + 4 + 4 = 9 bytes -> next = 42
  pushUleb(4);
  body.push(...u32le(sA));
  body.push(...u32le(shortTypeOff));

  // Offset 42: formal_param b (abbrev 4) -> 1 + 4 + 4 = 9 bytes -> next = 51
  pushUleb(4);
  body.push(...u32le(sB));
  body.push(...u32le(shortTypeOff));

  // Offset 51: end of children (0) -> next = 52
  body.push(0);

  // Offset 52: concrete subprogram (abbrev 5)
  const concFnOff = 11 + body.length;
  pushUleb(5);
  body.push(...u32le(cyclic ? concFnOff : absFnOff));
  body.push(...u64le(0x8e8));
  body.push(...u32le(0xc));

  // Offset end of CU children (0)
  body.push(0);

  const unitLen = 7 + body.length;
  const info = [
    ...u32le(unitLen),
    4, 0,
    ...u32le(0),
    8,
    ...body,
  ];

  return {
    debug_info: new Uint8Array(info),
    debug_abbrev: new Uint8Array(abbrev),
    debug_str: new Uint8Array(debugStr),
  };
}

test('buildDwarfFunctionPrototypes inherits name, returnType, and params via DW_AT_abstract_origin', () => {
  const sections = buildDwarf4AbstractOriginBinary({ cyclic: false });
  const protos = extractFunctionPrototypes(parseDebugInfo(sections, undefined, { endian: 'little' }));
  const p = protos[String(0x8e8)];
  assert.ok(p, 'expected DWARF prototype at 0x8e8');
  assert.equal(p.name, 'process_short');
  assert.equal(p.returnType, 'short');
  assert.deepEqual(p.params, [
    { name: 'a', type: 'short' },
    { name: 'b', type: 'short' },
  ]);
});

test('buildDwarfFunctionPrototypes fails closed on cyclic DW_AT_abstract_origin chains', () => {
  const sections = buildDwarf4AbstractOriginBinary({ cyclic: true });
  const protos = extractFunctionPrototypes(parseDebugInfo(sections, undefined, { endian: 'little' }));
  const p = protos[String(0x8e8)];
  assert.ok(p);
  assert.equal(p.name, null);
  assert.equal(p.returnType, 'void');
  assert.deepEqual(p.params, []);
});
