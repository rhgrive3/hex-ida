import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DW_OP,
  DwarfDebugInfoProvider,
  decodeDwarfFrameBase,
  decodeDwarfLocation,
  parseDebugInfo,
} from '../js/analysis/debug/dwarf.js';
import { emptyAnalysis, extractDwarfStructTypesAndFunctions } from '../js/platform/analysis-result.js';
import { SymbolIndex } from '../js/symbols.js';

function uleb(value) {
  let n = BigInt(value);
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return out;
}

function sleb(value) {
  let n = BigInt(value);
  const out = [];
  let more = true;
  while (more) {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if ((n === 0n && (byte & 0x40) === 0) || (n === -1n && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function u64le(value) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(value), true);
  return [...b];
}

function u32le(value) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value >>> 0, true);
  return [...b];
}

function cstr(s) {
  return [...new TextEncoder().encode(s), 0];
}

function exprloc(bytes) {
  return [...uleb(bytes.length), ...bytes];
}

function abbrevEntry(code, tag, hasChildren, attrs) {
  return [
    ...uleb(code),
    ...uleb(tag),
    hasChildren ? 1 : 0,
    ...attrs.flatMap(([a, f]) => [...uleb(a), ...uleb(f)]),
    0,
    0,
  ];
}

function makeDebugInfoCU(bodyBytes) {
  // DWARF4 32-bit CU header: length(4) + version(2)=4 + abbrev_off(4)=0 + addr_size(1)=8 => 11 bytes
  const out = Uint8Array.from([
    0, 0, 0, 0,
    0x04, 0x00,
    0, 0, 0, 0,
    0x08,
    ...bodyBytes,
  ]);
  new DataView(out.buffer).setUint32(0, out.length - 4, true);
  return out;
}

test('decodeDwarfLocation decodes fbreg, breg31, breg29, reg29/31, cfa, addr, plus_uconst, and fails closed', () => {
  const cfaFb = decodeDwarfFrameBase(Uint8Array.from([DW_OP.call_frame_cfa]));
  assert.deepEqual(cfaFb, { base: 'cfa', offset: 0 });

  const spFb = decodeDwarfFrameBase(Uint8Array.from([DW_OP.reg31]));
  assert.deepEqual(spFb, { base: 'sp_post', offset: 0 });

  const fpFb = decodeDwarfFrameBase(Uint8Array.from([DW_OP.breg29, ...sleb(16)]));
  assert.deepEqual(fpFb, { base: 'fp', offset: 16 });

  // DW_OP_fbreg -32 with CFA frame_base
  assert.deepEqual(
    decodeDwarfLocation(Uint8Array.from([DW_OP.fbreg, ...sleb(-32)]), cfaFb),
    { kind: 'stack', base: 'cfa', offset: -32 },
  );

  // DW_OP_fbreg -8 with fp+16 frame_base => fp + 8
  assert.deepEqual(
    decodeDwarfLocation(Uint8Array.from([DW_OP.fbreg, ...sleb(-8)]), fpFb),
    { kind: 'stack', base: 'fp', offset: 8 },
  );

  // DW_OP_breg31 +24 + DW_OP_plus_uconst 4 => sp_post + 28
  assert.deepEqual(
    decodeDwarfLocation(Uint8Array.from([DW_OP.breg31, ...sleb(24), DW_OP.plus_uconst, ...uleb(4)])),
    { kind: 'stack', base: 'sp_post', offset: 28, reg: 31 },
  );

  // DW_OP_breg29 -16
  assert.deepEqual(
    decodeDwarfLocation(Uint8Array.from([DW_OP.breg29, ...sleb(-16)])),
    { kind: 'stack', base: 'fp', offset: -16, reg: 29 },
  );

  // DW_OP_addr 0x402000 + DW_OP_plus_uconst 8
  assert.deepEqual(
    decodeDwarfLocation(Uint8Array.from([DW_OP.addr, ...u64le(0x402000n), DW_OP.plus_uconst, ...uleb(8)])),
    { kind: 'addr', address: 0x402008n, addrHex: '402008' },
  );

  // Fail closed on DW_OP_deref (0x06) or trailing garbage
  assert.equal(decodeDwarfLocation(Uint8Array.from([DW_OP.fbreg, ...sleb(-16), 0x06]), cfaFb), null);
  assert.equal(decodeDwarfLocation(Uint8Array.from([0x9f]), cfaFb), null); // DW_OP_stack_value
  assert.equal(decodeDwarfLocation(new Uint8Array(0), cfaFb), null);
});

test('parseDebugInfo supports lexical_block and subrange_type cleanly and extracts multi-D dims, stackVars, and dwarfGlobals without structs', () => {
  // CU layout (offsets computed dynamically):
  //   1: DW_TAG_compile_unit (hasChildren=true)
  //   2: DW_TAG_base_type (name, byte_size, encoding)
  //   3: DW_TAG_array_type (type, hasChildren=true)
  //   4: DW_TAG_subrange_type (upper_bound)
  //   5: DW_TAG_subprogram (name, low_pc, frame_base, hasChildren=true)
  //   6: DW_TAG_lexical_block (hasChildren=true)
  //   7: DW_TAG_variable (name, type, location)
  //   8: DW_TAG_pointer_type (type)
  //   9: DW_TAG_formal_parameter (name, type)
  const debug_abbrev = Uint8Array.from([
    ...abbrevEntry(1, 0x11, true, []),
    ...abbrevEntry(2, 0x24, false, [[0x03, 0x08], [0x0b, 0x0b], [0x3e, 0x0b]]),
    ...abbrevEntry(3, 0x01, true, [[0x49, 0x13]]),
    ...abbrevEntry(4, 0x21, false, [[0x2f, 0x0b]]),
    ...abbrevEntry(5, 0x2e, true, [[0x03, 0x08], [0x11, 0x01], [0x40, 0x18]]),
    ...abbrevEntry(6, 0x0b, true, []),
    ...abbrevEntry(7, 0x34, false, [[0x03, 0x08], [0x49, 0x13], [0x02, 0x18]]),
    ...abbrevEntry(8, 0x0f, false, [[0x49, 0x13]]),
    ...abbrevEntry(9, 0x05, false, [[0x03, 0x08], [0x49, 0x13]]),
    0,
  ]);

  const body = [];
  const HDR = 11;
  const curOff = () => HDR + body.length;

  body.push(1); // compile_unit

  const intOff = curOff();
  body.push(2, ...cstr('int'), 4, 0x05); // signed 4-byte int

  // 3D array int[2][3][4]
  const arr3dOff = curOff();
  body.push(3, ...u32le(intOff));
  body.push(4, 1); // upper_bound=1 => dim 2
  body.push(4, 2); // upper_bound=2 => dim 3
  body.push(4, 3); // upper_bound=3 => dim 4
  body.push(0);    // end array_type children

  // Pointer to 2D array int (*)[5][5]
  const arr2dOff = curOff();
  body.push(3, ...u32le(intOff));
  body.push(4, 4); // 5
  body.push(4, 4); // 5
  body.push(0);
  const arrPtrOff = curOff();
  body.push(8, ...u32le(arr2dOff));

  // Global variable g_grid at 0x404000 of type int[2][3][4]
  body.push(7, ...cstr('g_grid'), ...u32le(arr3dOff), ...exprloc([DW_OP.addr, ...u64le(0x404000n)]));

  // Subprogram array_3d at 0x1000 with DW_OP_call_frame_cfa
  body.push(5, ...cstr('array_3d'), ...u64le(0x1000n), ...exprloc([DW_OP.call_frame_cfa]));
  // Param mat: int (*)[5][5]
  body.push(9, ...cstr('mat'), ...u32le(arrPtrOff));
  // Direct stack local: int cube[2][3][4] at fbreg -128
  body.push(7, ...cstr('cube'), ...u32le(arr3dOff), ...exprloc([DW_OP.fbreg, ...sleb(-128)]));
  // Lexical block with nested scalar local: int acc at fbreg -132
  body.push(6);
  body.push(7, ...cstr('acc'), ...u32le(intOff), ...exprloc([DW_OP.fbreg, ...sleb(-132)]));
  body.push(0); // end lexical_block
  body.push(0); // end subprogram
  body.push(0); // end compile_unit

  const parsed = parseDebugInfo({ debug_abbrev, debug_info: makeDebugInfoCU(body) });
  assert.equal(parsed.complete, true, `unexpected diagnostics: ${JSON.stringify(parsed.diagnostics)}`);
  assert.deepEqual(parsed.diagnostics, []);

  // Verify DwarfDebugInfoProvider.types formats multi-D dims
  const provider = new DwarfDebugInfoProvider();
  const typePage = provider.types({ parsed, providerId: 'test', providerVersion: '1', identity: { observed: null } });
  const cubeTypeRec = typePage.records.find((r) => r.name === 'cube');
  assert.equal(cubeTypeRec?.descriptor?.claim?.name, 'int[2][3][4]');

  // Verify extractDwarfStructTypesAndFunctions does NOT bail when dwarfTypes is empty
  const { dwarfTypes, functionDwarfTypes, dwarfGlobals } = extractDwarfStructTypesAndFunctions(parsed);
  assert.deepEqual(dwarfTypes, {});

  const fnInfo = functionDwarfTypes['4096'];
  assert.ok(fnInfo, 'functionDwarfTypes must be populated even with no structs');
  assert.deepEqual(fnInfo.params.mat?.arrayPtr, {
    elemType: 'int32_t',
    elemSize: 4,
    dims: [5, 5],
    isConst: false,
  });

  assert.equal(fnInfo.stackVars.length, 2);
  assert.deepEqual(fnInfo.stackVars[0], {
    name: 'acc',
    base: 'cfa',
    offset: -132,
    byteSize: 4,
    elemSize: 4,
    kind: 'scalar',
    cType: 'int32_t',
    elemType: null,
    dims: [],
    structName: null,
    isSigned: true,
  });
  assert.deepEqual(fnInfo.stackVars[1], {
    name: 'cube',
    base: 'cfa',
    offset: -128,
    byteSize: 96,
    elemSize: 4,
    kind: 'array',
    cType: 'int32_t',
    elemType: 'int32_t',
    dims: [2, 3, 4],
    structName: null,
    isSigned: false,
  });

  // Verify dwarfGlobals Map
  assert.ok(dwarfGlobals instanceof Map);
  assert.deepEqual(dwarfGlobals.get('404000'), {
    name: 'g_grid',
    cType: 'int32_t[2][3][4]',
    byteSize: 96,
    elemSize: 4,
    dims: [2, 3, 4],
    structName: null,
  });

  // Verify SymbolIndex plumbing (populated vs stripped no-op)
  const symWithDwarf = new SymbolIndex({ ...emptyAnalysis(), dwarfGlobals });
  assert.equal(symWithDwarf.allDwarfGlobals()?.size, 1);
  assert.equal(symWithDwarf.dwarfGlobalAt(0x404000n)?.name, 'g_grid');

  const symStripped = new SymbolIndex(emptyAnalysis());
  assert.equal(symStripped.allDwarfGlobals(), null);
  assert.equal(symStripped.dwarfGlobalAt(0x404000n), null);
});

test('extractDwarfStructTypesAndFunctions handles byValIndirect (>16B struct), value-struct stackVars, and struct-ptr returnType', () => {
  const debug_abbrev = Uint8Array.from([
    ...abbrevEntry(1, 0x11, true, []),
    ...abbrevEntry(2, 0x24, false, [[0x03, 0x08], [0x0b, 0x0b], [0x3e, 0x0b]]), // base_type
    ...abbrevEntry(3, 0x13, true, [[0x03, 0x08], [0x0b, 0x0b]]), // structure_type
    ...abbrevEntry(4, 0x0d, false, [[0x03, 0x08], [0x49, 0x13], [0x38, 0x0b]]), // member
    ...abbrevEntry(5, 0x0f, false, [[0x49, 0x13]]), // pointer_type
    ...abbrevEntry(6, 0x2e, true, [[0x03, 0x08], [0x11, 0x01], [0x49, 0x13], [0x40, 0x18]]), // subprogram w/ ret type
    ...abbrevEntry(7, 0x05, false, [[0x03, 0x08], [0x49, 0x13]]), // formal_parameter
    ...abbrevEntry(8, 0x34, false, [[0x03, 0x08], [0x49, 0x13], [0x02, 0x18]]), // variable
    0,
  ]);

  const body = [];
  const HDR = 11;
  const curOff = () => HDR + body.length;

  body.push(1);
  const i64Off = curOff();
  body.push(2, ...cstr('long'), 8, 0x05);

  // struct Big { long a; long b; long c; } => 24 bytes (>16B)
  const bigOff = curOff();
  body.push(3, ...cstr('Big'), 24);
  body.push(4, ...cstr('a'), ...u32le(i64Off), 0);
  body.push(4, ...cstr('b'), ...u32le(i64Off), 8);
  body.push(4, ...cstr('c'), ...u32le(i64Off), 16);
  body.push(0);

  const bigPtrOff = curOff();
  body.push(5, ...u32le(bigOff));

  // struct Big *make_big(struct Big in_val) at 0x2000, frame_base = DW_OP_reg31
  body.push(6, ...cstr('make_big'), ...u64le(0x2000n), ...u32le(bigPtrOff), ...exprloc([DW_OP.reg31]));
  body.push(7, ...cstr('in_val'), ...u32le(bigOff));
  body.push(8, ...cstr('local_big'), ...u32le(bigOff), ...exprloc([DW_OP.breg31, ...sleb(16)]));
  body.push(0);
  body.push(0);

  const parsed = parseDebugInfo({ debug_abbrev, debug_info: makeDebugInfoCU(body) });
  assert.equal(parsed.complete, true);

  const { dwarfTypes, functionDwarfTypes } = extractDwarfStructTypesAndFunctions(parsed);
  assert.ok(dwarfTypes.Big);
  const fnInfo = functionDwarfTypes['8192'];
  assert.equal(fnInfo.params.in_val?.byValIndirect, true);
  assert.equal(fnInfo.params.in_val?.structName, 'Big');
  assert.deepEqual(fnInfo.returnType, {
    type: 'struct Big *',
    structName: 'Big',
    isStructPtr: true,
  });
  assert.deepEqual(fnInfo.stackVars, [
    {
      name: 'local_big',
      base: 'sp_post',
      offset: 16,
      byteSize: 24,
      elemSize: 24,
      kind: 'struct',
      cType: 'struct Big',
      elemType: null,
      dims: [],
      structName: 'Big',
      isSigned: false,
    },
  ]);
});

test('dwarfGlobals sets structName=null for global struct pointers and params tracks AAPCS64 gpRegIdx skipping float/double', () => {
  const debug_abbrev = Uint8Array.from([
    ...abbrevEntry(1, 0x11, true, []),
    ...abbrevEntry(2, 0x24, false, [[0x03, 0x08], [0x0b, 0x0b], [0x3e, 0x0b]]), // base_type
    ...abbrevEntry(3, 0x13, true, [[0x03, 0x08], [0x0b, 0x0b]]), // structure_type
    ...abbrevEntry(4, 0x0d, false, [[0x03, 0x08], [0x49, 0x13], [0x38, 0x0b]]), // member
    ...abbrevEntry(5, 0x0f, false, [[0x49, 0x13]]), // pointer_type
    ...abbrevEntry(6, 0x2e, true, [[0x03, 0x08], [0x11, 0x01]]), // subprogram
    ...abbrevEntry(7, 0x05, false, [[0x03, 0x08], [0x49, 0x13]]), // formal_parameter
    ...abbrevEntry(8, 0x34, false, [[0x03, 0x08], [0x49, 0x13], [0x02, 0x18]]), // variable
    0,
  ]);

  const body = [];
  const HDR = 11;
  const curOff = () => HDR + body.length;

  body.push(1);
  const i32Off = curOff();
  body.push(2, ...cstr('int'), 4, 0x05);
  const f32Off = curOff();
  body.push(2, ...cstr('float'), 4, 0x04);
  const f64Off = curOff();
  body.push(2, ...cstr('double'), 8, 0x04);

  // struct Pair { int x; int y; }
  const pairOff = curOff();
  body.push(3, ...cstr('Pair'), 8);
  body.push(4, ...cstr('x'), ...u32le(i32Off), 0);
  body.push(4, ...cstr('y'), ...u32le(i32Off), 4);
  body.push(0);

  const pairPtrOff = curOff();
  body.push(5, ...u32le(pairOff));

  // Global value struct Pair g_pair_val at 0x500000
  body.push(8, ...cstr('g_pair_val'), ...u32le(pairOff), ...exprloc([DW_OP.addr, ...u64le(0x500000n)]));
  // Global pointer struct Pair *g_pair_ptr at 0x500010
  body.push(8, ...cstr('g_pair_ptr'), ...u32le(pairPtrOff), ...exprloc([DW_OP.addr, ...u64le(0x500010n)]));

  // void mix(double d0, float f1, struct Pair *p, int n, struct Pair *q) at 0x3000
  body.push(6, ...cstr('mix'), ...u64le(0x3000n));
  body.push(7, ...cstr('d0'), ...u32le(f64Off));
  body.push(7, ...cstr('f1'), ...u32le(f32Off));
  body.push(7, ...cstr('p'), ...u32le(pairPtrOff));
  body.push(7, ...cstr('n'), ...u32le(i32Off));
  body.push(7, ...cstr('q'), ...u32le(pairPtrOff));
  body.push(0);
  body.push(0);

  const parsed = parseDebugInfo({ debug_abbrev, debug_info: makeDebugInfoCU(body) });
  assert.equal(parsed.complete, true);

  const { functionDwarfTypes, dwarfGlobals } = extractDwarfStructTypesAndFunctions(parsed);
  assert.equal(dwarfGlobals.get('500000')?.structName, 'Pair');
  assert.equal(dwarfGlobals.get('500010')?.structName, null);
  assert.equal(dwarfGlobals.get('500010')?.cType, 'struct Pair *');

  const fnInfo = functionDwarfTypes['12288'];
  assert.equal(fnInfo.params.p?.paramIndex, 2);
  assert.equal(fnInfo.params.p?.regIdx, 0);
  assert.equal(fnInfo.params.q?.paramIndex, 4);
  assert.equal(fnInfo.params.q?.regIdx, 2);
});
