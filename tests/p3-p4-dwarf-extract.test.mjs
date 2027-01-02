import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DW_OP,
  DwarfDebugInfoProvider,
  decodeDwarfFrameBase,
  decodeDwarfLocation,
  parseDebugInfo,
  extractFunctionPrototypes,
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

// Complete C debug definitions can establish one FP scalar ABI; neither a
// spelling nor a partial/variadic or aggregate declaration can establish it.
test('local homogeneous scalar FP evidence is exact and fails closed', () => {
  const abbrev = Uint8Array.from([
    ...abbrevEntry(1, 0x11, true, [[0x13, 0x0b]]),
    ...abbrevEntry(2, 0x24, false, [[0x03, 0x08], [0x0b, 0x0b], [0x3e, 0x0b]]),
    ...abbrevEntry(3, 0x2e, true, [[0x03, 0x08], [0x11, 0x01], [0x12, 0x06], [0x27, 0x0c], [0x49, 0x13]]),
    ...abbrevEntry(4, 0x05, false, [[0x49, 0x13]]),
    ...abbrevEntry(5, 0x18, false, []),
    0,
  ]);
  const get = ({ type='double', size=8, enc=4, argType='same', prototyped=1,
                 language=0x1d, variadic=false, count=2 } = {}) => {
    const b = [1, language];
    const result = 11 + b.length;
    b.push(2, ...cstr(type), size, enc);
    const other = 11 + b.length;
    b.push(2, ...cstr('int'), 4, 5);
    b.push(3, ...cstr('norm'), ...u64le(0x1000n), ...u32le(16), prototyped, ...u32le(result));
    for (let i = 0; i < count; ++i) b.push(4, ...u32le(argType === 'same' ? result : other));
    if (variadic) b.push(5);
    b.push(0, 0);
    const parsed = parseDebugInfo({ debug_abbrev:abbrev, debug_info:makeDebugInfoCU(b) });
    return extractFunctionPrototypes(parsed)['4096']?.dwarfLinkedScalarFpCall;
  };
  assert.deepEqual(get(), {name:'norm',size:16,abi:'scalar-double',argCount:2});
  assert.deepEqual(get({type:'float',size:4,count:1}), {name:'norm',size:16,abi:'scalar-float',argCount:1});
  for (const c of [{type:'int'}, {size:4}, {enc:7}, {prototyped:0}, {count:0}, {count:9},
                   {argType:'gp'}, {variadic:true}, {language:0x04}]) {
    assert.equal(get(c), undefined, JSON.stringify(c));
  }
});

test('REG-DWARF-GP-FORMAL-BITS local complete GP declaration excludes split banks and incomplete types', () => {
  const abbrev = Uint8Array.from([
    ...abbrevEntry(1, 0x11, true, [[0x13, 0x0b]]),
    ...abbrevEntry(2, 0x24, false, [[0x03, 0x08], [0x0b, 0x0b], [0x3e, 0x0b]]),
    ...abbrevEntry(3, 0x2e, true, [[0x03, 0x08], [0x11, 0x01], [0x12, 0x06], [0x27, 0x0c], [0x49, 0x13]]),
    ...abbrevEntry(4, 0x05, false, [[0x49, 0x13]]),
    ...abbrevEntry(5, 0x18, false, []),
    0,
  ]);
  const get = ({ type='int32_t', size=4, enc=5, argType='same', prototyped=1,
                 language=0x1d, variadic=false, count=2 } = {}) => {
    const b = [1, language];
    const result = 11 + b.length;
    b.push(2, ...cstr(type), size, enc);
    const other = 11 + b.length;
    b.push(2, ...cstr('double'), 8, 4);
    b.push(3, ...cstr('norm'), ...u64le(0x1000n), ...u32le(16), prototyped, ...u32le(result));
    for (let i = 0; i < count; ++i) b.push(4, ...u32le(argType === 'same' ? result : other));
    if (variadic) b.push(5);
    b.push(0, 0);
    const parsed = parseDebugInfo({ debug_abbrev:abbrev, debug_info:makeDebugInfoCU(b) });
    return extractFunctionPrototypes(parsed)['4096']?.dwarfIntegerFormals;
  };
  assert.deepEqual(get(), {name:'norm',size:16,returnType:'int32_t',params:['int32_t','int32_t']});
  assert.deepEqual(get({type:'uint16_t',size:2,enc:7,count:1}), {name:'norm',size:16,returnType:'uint16_t',params:['uint16_t']});
  for (const c of [{enc:4}, {size:3}, {prototyped:0}, {count:0}, {count:9},
                   {argType:'fp'}, {variadic:true}, {language:0x04}]) {
    assert.equal(get(c), undefined, JSON.stringify(c));
  }
});

// clang 18 --target=aarch64-linux-gnu -g -O2 -ffreestanding -fPIE -fno-math-errno
// -nostdlib -fuse-ld=lld -Wl,-pie,--build-id=none,-e,forward; source:
// #define KEEP __attribute__((noinline,used))
// KEEP double norm(double x, double y) {return __builtin_sqrt(x*x+y*y);}
// KEEP float normf(float x, float y) {return __builtin_sqrtf(x*x+y*y);}
// KEEP double forward(void) {double d=norm(3.,4.);return d+1.;}
// KEEP float forwardf(void) {float f=normf(3.f,4.f);return f+1.f;}

test('actual ELF queries keep FP leaf result and the dependent calculation', async () => {
  const { openProduct } = await import('../tools/validation/public-benchmark/product-host.mjs');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { gunzipSync } = await import('node:zlib');
  const { createHash } = await import('node:crypto');
  const bytes = gunzipSync(Buffer.from([
    'H4sIAAAAAAACA6VWTWwbRRR+u95xN3Z+nJ+ShCSOU2KSCrJNmrRN04omJUX5a6MCFa1UyaxjO7Zq70ZruyQUKIJLkXoIEggJlVYVFyoEqipBTxXhhN',
    'QLN6QeOSBxQ0jQA1UIM7Nv7N1Ntm7Fk+a9eW/eN/Nm5s3P5RMLr8iSBIICcBeYtirbtkm0q6GKC7WNg0r5bmiFINUVh59XbkhuqVbGsXEgo8Eju8At',
    'JYdUwJ/OyG4pkIwTWs6i/SzOT8gsemdhO47NcQNxG7Lsku+L+Ta4cfIT4oQU6/Lqb6WU8hTjiXU5TXFBeHral88l9+VTQ/mcUV4d0nVrKXtwTCua2s',
    'jjcZKjPLtDe5+qR0GZ7IUNPboRSPzSp/ZRHajex/XNSz/c2gzAxxDRo1IkGf1ra+szKWJEYVCPbl768Su3Tx/12RP9g/to1Kev4vNoa8t0LuFuTxxi',
    'TWK4nmHUO1ASlK9je8iTb3//a/c/Lu+8DgbvQ+XjsD4HmS8tMyy3aEnwfFXl9UlFjZAvqbxBdUVen1IUrk9RPdLB2jtioj3SxtrbYqJ9/Ci1g3L+TS',
    'akZikebyWBuNUeae+KN3e1BIvtV6V2mnOaxLTJjrc7A/GJ8JHwQOds67FOetgIyHts02wrjWfMpZIZuNz6Lj1owX4IxF8Kh9kafcvnJan2WvRgjSd2',
    'Fte6nmsR5mAGQL7FT3UdVqSQXQFZsj0IBL5hDXIdVgIhuwKy3M88CrtAYQhFCdsVMsB7lBW7WQXC3BVSb1fILA8xqChqkDK+6mw3e2h5hpYmWpppmc',
    'bAz9GyiBkxjzvzBi0n2S6aViEDGdN6S7dSGdC4gTNtCc4ky0apHFvK68Zy7GLaKuZMIzYyro1oo7HBkTJvHdkLKbOczKdhFSodQQoyeVMvwRqMYZpU',
    'rhuU4pq9ivIaytson3TwhZxxIW1NxNB9YWEanUSettGyRYnmIkjvROt7HXbnPRjx2LMeezdKEXg/6jP1PZHr8heKaL/m076OC3GI7akkPWpsYAJvEl',
    'rp5bCA1Cs3kajED92DunuLbfcfrt+8cm8oPvzP5wqQ4yGok0XIrWQyOEe0OTIwR6aCoXlyjKovzpH4HM2OeRIPfRD8nhw+RUbCzPAh6aeG78iRRTIa',
    'npPpakia2Oka950Cf2557SreIiIYQQ2uW71KLZzXbbO3u26fKnW7bi3H/cp5Pc92Jz3vGN1JL3DeuM0+zHnTNvsB165XaYLz5m328/wkByvvFDj+AS',
    '2O9RE9nkC7N7/m0e7Nr9fQ7s0r0HJGKW2tgJZaM4prBdCWjbKW1YtZ21KyQCulV0tc0wu5JdCsdN4yEyt6KpUzlqk9nSwvJ/LmUj5XLBWFrieTVvqi',
    '0HJGxhR12mXCzGSK6aozHwVxqRStL5mFQtooCWPG0gvpykg5w1W30TT0kp6kMktVu2ZLkZv9q9ow9Kfou0zZfsZGGRtj7ABjBxk7xNg4Y4e583D1Jq',
    'teS5V7LjF97tTUydmX4f+T+AtUdt/nPwee91VQHWa57HmvhRTvtYJY1fOOs4x8SP8CAi/eayG7PWF5T2YX/kllz39ASKlG/M85/oru/6X3X1mdh5P2',
    'IjYA3n+f+5+oeOIX52Y/2gR+MiCjxP7qHx//1A42J96qMf/TPvg7iM/UwCd88B044Ts18Bd88PcRf7QG/j20DXv/j/hB1H3wQn7kM/4y4sdrjP+pz/',
    'g3EH+8xvjXfcb/HfFXdny3qvS1D34FE/qTGvHf9Ylf2QU7vnje+H9y3h0OiiD+tlT9lzTucP5/duS+kzbQ8dca8T/wwd/EwNM18P8B7ptIDkgPAAA=',
  ].join(''), 'base64'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '1a6bea62641d8e70aadfc81cb10832c45479c97ad246baa18a4988636c924ecf');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hex-dwarf-fp-call-'));
  let product;
  try {
    const file = path.join(dir, 'norm.elf');
    await fs.writeFile(file, bytes);
    product = await openProduct(file);
    const {app,query} = product;
    for (const [name, callee, type, suffix] of [
      ['forward', 'norm', 'double', ''], ['forwardf', 'normf', 'float', 'f'],
    ]) {
      const addr = Array.from(app.symbols.funcs).find(a => app.symbols.nameAt(a) === name);
      const result = await query.decompile(await query.snapshot(), addr, {globalDataDisplay:true,engineOnly:true});
      assert.equal(result.value?.wasmAccelerated, true);
      const code = result.value.pseudocode;
      assert.ok(code.includes('extern ' + type + ' ' + callee + '('), code);
      assert.ok(code.includes('return ' + callee + '(3.0' + suffix + ', 4.0' + suffix + ') + 1.0' + suffix + ';'), code);
      // The previous query populated its cache. An alternate image including
      // the "bytes" alias must not inherit our active file's declaration.
      for (const alternate of [{bytes}, {fileBytes:bytes}]) {
        const lookups = [];
        const original = app.symbols.functionPrototypeAt;
        app.symbols.functionPrototypeAt = function(a) { lookups.push(a); return original.call(this, a); };
        try {
          await query.decompile(await query.snapshot(), addr, {globalDataDisplay:true,engineOnly:true,...alternate});
          const target = Array.from(app.symbols.funcs).find(a => app.symbols.nameAt(a) === callee);
          assert.ok(!lookups.includes(target), 'alternate bytes consulted original callee DWARF: ' + callee);
        } finally { app.symbols.functionPrototypeAt = original; }
      }
    }
  } finally {
    await product?.close();
    await fs.rm(dir, {recursive:true,force:true});
  }
});


// GCC14.2 AArch64 -nostdlib -Wl,-e,word_as_u -static -O2 -g -gdwarf-4.
// Source: #include <stdint.h>
// uint64_t word_as_u(int32_t x){return (uint32_t)x;}
test('REG-DWARF-GP-FORMAL-BITS ordinary product query keeps signed formal and independent raw view', async () => {
  const {openProduct} = await import('../tools/validation/public-benchmark/product-host.mjs');
  const {NoteStore} = await import('../js/names.js');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const {gunzipSync} = await import('node:zlib');
  const {createHash} = await import('node:crypto');
  const bytes = gunzipSync(Buffer.from([
    'H4sIAAAAAAACA6VWzW8bRRSf8fordWKa2rRxgpoVCjStumvHmMhpaTBNaRSpooEK6G016x3bW+zdaHeWOHyoRzhy44KEuFUcUE9wQvTGP1CBEBWK',
    'KlUKR24IDubNesasTVauxJNn35vfvN/bN2/e7vru6zeuJzBGUhLoO8RnKm6E84bAP82MXACrIwWuc2g29E2hqDTG9K4IvTu6xdBIinEk0CPhL/WK',
    'wKVOCv3mE2al0dPLyQi/CEOBsf3G2+jxX7d+MfofFhov7jzzzZn7pdLDm7eP4x8q6MIDxfhJxsEfvIWS/bN4aXY5jL0A49FgMMiK9e2trUvq6jVq',
    '2sRR12p6Va9oaxvnhYkuhiXmMiTIMmdj0n802noWb8J19ke4nIshJnC2wlUi8zVXycwiV9nMs+FauhqupR7yKnzP7fPFJg+fTNkOQ8oJDl04fTnk',
    'pL7iXr9xW1u6Ooy9waEf+GWx8C5Xs5y9WLzD7UNuLxU/lu2AEyfuHZMm/iLdh7XnPuP2Lox5/EK+kFPyS/l5fCpz8gzcaQXlcpsAQdTTSMlfyl3O',
    'beR2ChBfrECwlI5fLcm1c6WdAmc3Fj6/WkIonUJKVrIS/IB+Dqv4Lb9i/Hd+DmEctjwMXN53vff8PdKkZb/pEdbslCmpv2yRdbNV36iXTeo0Oxrx',
    'eus1jblut9khtqPdIU6lWvZcl5UD3ysT4jU74NC1naCvtZ2gbDvNbmDRsmkzHyGfEcciXdehOi85Ygd71Nc7PAGfWVB+DYYzBgT/Iih1Fs0kZCkL',
    'qWWcqqaxmsCwD8jeMohvBMgwOOWlqsEQ3KitBo5vtx1qqfx0yy27zwKPohEK+/D4k6Bura2J7lS1XtdmrEs16li8f7UeMe0r3b31mqq14WftE6+l',
    'weRmVdUgzyuwU2BrLeIfQJU813EDXwucfduxNEbMLvWHufAU/I7rsfGsDENmPFagoefQge9pvQYeTyEKFOto9P6J4olRI47jClo9Fk/GxE/F4OkY',
    'PBODZ2Pwmf9gOGzdPwaTeF68rSf3NS8ivTKBa+G7UEFHg9fG8GIM/jyMU5H4MuOLMf71GPxaDH4jBr8Vg493yEofrVjQHabvG7DgMcNA0SeB49DD',
    'gEZ8wBYYtQgjiM8Q0v2DHrQqaOYNdUdajsuoDi2um4HdtTTbQjqjfYZ02jFaHulRpDfdXo9Co+oWNYO2QTzitKHpxdR2Wu5oyTQ9+r6cwYuCShtu',
    'h/63LMHIjD4u0e/p+HcUTXxPpeii12Qny3NXxXd7smPViXlN8OX95XO1KvirE/6T8TYFvzKBy/8Ny8c8F1G9HbGj4gqwEsOX8k4M/0sBHk7hmzH8',
    'u6IgrSn8vRj+E8H/dQr/o5j6PVCG+vcp9YueXVTui0b5UzjmYMxFzm9B6Bnx32pS7omGuj0l//kYvnyFfjKF/w9BqXdYyAoAAA==',
  ].join(''),'base64'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '8751a02dc8f690dd5edd4fdf8ba44498160ee08de9e2a608d8b6e857f75d8840');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'hex-dwarf-gp-formals-'));
  let product;
  try {
    const file = path.join(dir,'word.elf');
    await fs.writeFile(file,bytes);
    product = await openProduct(file);
    const {app,query} = product;
    const addr = Array.from(app.symbols.funcs).find(a=>app.symbols.nameAt(a)==='word_as_u');
    assert.deepEqual(app.symbols.functionPrototypeAt(addr)?.dwarfIntegerFormals?.params,['int32_t']);
    // Input with a getter supplies MOV W0,W0 on proof reads and LSR W0,W0,#1
    // on later engine reads. A source declaration for one image must never
    // authenticate execution of the other, including ordinary display mode.
    const {wasmDecompileArm64Function}=await import('../js/core/hex-engine-bridge.js');
    for (const globalDataDisplay of [false,true]) {
      let reads=0;
      const unstable=[0x2a0003e0,0xd65f03c0];
      Object.defineProperty(unstable,0,{get:()=>++reads<=2 ? 0x2a0003e0 : 0x53017c00});
      const changed=wasmDecompileArm64Function({words:unstable,baseAddr:addr,funcName:'word_as_u',
        fileBytes:new Uint8Array(bytes),functionPrototype:app.symbols.functionPrototypeAt(addr),
        allowLinkedStorageDisplay:false,globalDataDisplay});
      assert.ok(changed?.pseudocode);
      assert.doesNotMatch(changed.pseudocode,/hex_formal_1/);
      assert.ok(reads>2);
    }

    // The formal witness must also match the current symbol table, not a
    // previous parse keyed by mutable Uint8Array identity. Preserve every
    // instruction and DWARF byte, changing only this symbol's spelling.
    const mutableImage = new Uint8Array(bytes);
    const view = new DataView(mutableImage.buffer, mutableImage.byteOffset, mutableImage.byteLength);
    const shoff = Number(view.getBigUint64(40,true));
    const stride = view.getUint16(58,true);
    const count = view.getUint16(60,true);
    const symName = Buffer.from('word_as_u\0');
    const offsets = [];
    for (let i = 0; i < count; i++) {
      const section = shoff + i * stride;
      if (view.getUint32(section + 4,true) !== 2) continue; // SHT_SYMTAB
      const str = shoff + view.getUint32(section + 40,true) * stride;
      const symStart = Number(view.getBigUint64(section + 24,true));
      const symSize = Number(view.getBigUint64(section + 32,true));
      const symStride = Number(view.getBigUint64(section + 56,true));
      const strStart = Number(view.getBigUint64(str + 24,true));
      for (let off = symStart; off < symStart + symSize; off += symStride) {
        if ((mutableImage[off + 4] & 15) !== 2 || view.getBigUint64(off + 8,true) !== addr) continue;
        const nameOff = strStart + view.getUint32(off,true);
        if (Buffer.from(mutableImage.subarray(nameOff,nameOff + symName.length)).equals(symName)) offsets.push(nameOff);
      }
    }
    assert.equal(offsets.length,1);
    const direct = fileBytes => wasmDecompileArm64Function({words:[0x2a0003e0,0xd65f03c0],baseAddr:addr,
      funcName:'word_as_u',fileBytes,functionPrototype:app.symbols.functionPrototypeAt(addr),
      allowLinkedStorageDisplay:false,globalDataDisplay:false})?.pseudocode;
    assert.match(direct(mutableImage),/word_as_u\(int32_t hex_formal_1\)/);
    mutableImage[offsets[0] + symName.length - 2] = 'v'.charCodeAt(0);
    const cold = direct(new Uint8Array(mutableImage));
    assert.match(cold,/word_as_u\(uint32_t a1\)/);
    assert.equal(direct(mutableImage),cold);
    mutableImage[offsets[0] + symName.length - 2] = 'u'.charCodeAt(0);
    assert.match(direct(mutableImage),/word_as_u\(int32_t hex_formal_1\)/);

    // #10314: change only DW_AT_type on the parameter from int32_t to
    // uint32_t. The instruction stream, symbol, extent and build ID agree.
    const paramRef = 0x19f + 0xd8;
    assert.equal(view.getUint32(paramRef,true), 0x90);
    view.setUint32(paramRef,0x9c,true);
    assert.match(direct(mutableImage), /word_as_u\(uint32_t a1\)/);
    assert.match(direct(new Uint8Array(mutableImage)), /word_as_u\(uint32_t a1\)/);
    view.setUint32(paramRef,0x90,true);
    assert.match(direct(mutableImage), /word_as_u\(int32_t hex_formal_1\)/);

    const unaligned = new Uint8Array(bytes.length + 1).subarray(1);
    unaligned.set(bytes);
    assert.match(direct(unaligned), /word_as_u\(int32_t hex_formal_1\)/);
    unaligned[paramRef] = 0x9c;
    assert.match(direct(unaligned), /word_as_u\(uint32_t a1\)/);

    // A malformed table claiming bytes beyond the current image must
    // not authenticate the valid record that occurs before the overrun.
    const malformed = new Uint8Array(bytes);
    const broken = new DataView(malformed.buffer);
    for (let i = 0; i < count; i++) {
      const section = shoff + i * stride;
      if (view.getUint32(section + 4, true) === 2) {
        broken.setBigUint64(section + 32, BigInt(malformed.length), true);
      }
    }
    assert.match(direct(malformed), /word_as_u\(uint32_t a1\)/);

    // #10314: ordinary LP64 C keywords must agree with the separately
    // decoded integer kind. Keep names that could be typedefs exact.
    const original = app.symbols.functionPrototypeAt(addr);
    // Keep the compiler's DWARF base types and redirect the subprogram's
    // DW_AT_type to each one. Decode each distinct image in the worker,
    // including the BL variant, rather than editing the witness by hand.
    const {workerClient} = await import('./helpers/performance-worker.mjs');
    const client = await workerClient(new URL('../js/platform/worker.js?formal-types', import.meta.url));
    const variants = new Map();
    try {
      for (const [kind, die] of [
        ['uint64_t',0x42], ['int64_t',0x76], ['int32_t',0x63], ['uint32_t',0x3b],
        ['int16_t',0x50], ['uint16_t',0x34], ['int8_t',0x49], ['uint8_t',0x2d], ['call',0xa8],
      ]) {
        const fileBytes = new Uint8Array(bytes);
        const image = new DataView(fileBytes.buffer);
        assert.equal(image.getUint32(0x19f + 0xbc, true),0xa8);
        image.setUint32(0x19f + 0xbc,die,true);
        if (kind === 'call') image.setUint32(Number(addr - 0x400000n),0x94000040,true);
        await client.request({t:'open', file:{size:fileBytes.length,
          read:async (offset, length) => fileBytes.slice(Number(offset),Number(offset)+length)}});
        const analysis = await client.request({t:'analyze'});
        const proto = analysis.funcPrototypes[String(addr)];
        assert.equal(proto.dwarfIntegerFormals.returnType,kind === 'call' ? 'uint64_t' : kind);
        variants.set(kind,{fileBytes,proto});
      }
    } finally { client.close(); }
    const render = (functionPrototype, autoWasm, objcSyntax, fileBytes = new Uint8Array(bytes)) => {
      const words = [new DataView(fileBytes.buffer).getUint32(Number(addr - 0x400000n), true),0xd65f03c0];
      return wasmDecompileArm64Function({
        words, baseAddr:addr, funcName:'word_as_u', fileBytes, functionPrototype,
        autoWasm, userOverlayOpts:{functionPrototype, objcSyntax},
        symbolFor:a => a === addr + 0x100n ? '_objc_msgSend$description' : null,
      });
    };
    for (const autoWasm of [false, true]) {
      for (const [returnType, kind] of [
        ['unsigned long', 'uint64_t'], ['long unsigned int', 'uint64_t'],
        ['unsigned long long int', 'uint64_t'], ['long int', 'int64_t'],
        ['int', 'int32_t'], ['unsigned int', 'uint32_t'], ['short int', 'int16_t'],
        ['unsigned short', 'uint16_t'], ['signed char', 'int8_t'], ['unsigned char', 'uint8_t'],
      ]) {
        const {proto,fileBytes} = variants.get(kind);
        const prototype = {...proto, returnType, params:[{type:'int'}]};
        const result = render(prototype, autoWasm, 'c', fileBytes);
        assert.match(result?.pseudocode, /word_as_u\(int32_t hex_formal_1\)/, returnType);
        assert.match(result.pseudocode, /uint32_t a1 = \(uint32_t\)hex_formal_1;/);
      }
      for (const type of ['uint32_t', 'unsigned int', 'long int', 'int_alias', 'signed signed int', 'char']) {
        assert.doesNotMatch(render({...original,params:[{type}]}, autoWasm, 'c').pseudocode, /hex_formal_1/, type);
      }
      const editedWitness = {...original, params:[{type:'unsigned int'}],
        dwarfIntegerFormals:{...original.dwarfIntegerFormals, params:['uint32_t']}};
      assert.doesNotMatch(render(editedWitness, autoWasm, 'c').pseudocode, /hex_formal_1/);
      // A BL to a selector stub consumes the same native context as the
      // verified return type. The JS overlay no longer renders this call.
      const call = variants.get('call');
      assert.match(render(call.proto, autoWasm, 'objc', call.fileBytes).pseudocode, /\[a1 description\]/);
      const c = render(call.proto, autoWasm, 'c', call.fileBytes);
      assert.equal(c.userContextApplied, true);
      assert.match(c.pseudocode, /return objc_msgSend\(a1, "description"\);/);
    }

    for (const options of [{}, {autoWasm:true}]) {
      const q=await query.decompile(await query.snapshot(),addr,options);
      assert.equal(q.value?.wasmAccelerated,true);
      assert.match(q.value.pseudocode,/word_as_u\(int32_t hex_formal_1\)/);
      // Assignment to uint32_t is the same defined modulo conversion if the printer elides the cast.
      assert.match(q.value.pseudocode,/uint32_t a1 = (?:\(uint32_t\))?hex_formal_1;/);
    }
    const unit=await query.translationUnit(await query.snapshot(),[addr]);
    assert.equal(unit.status?.completeness,'complete');
    assert.match(unit.value.source,/word_as_u\(int32_t hex_formal_1\)/);
    // Alternate supplied bytes cannot establish the active file's declaration.
    for (const alternate of [{bytes},{fileBytes:bytes}]) {
      const q=await query.decompile(await query.snapshot(),addr,alternate);
      assert.match(q.value.pseudocode,/word_as_u\(uint32_t a1\)/);
    }
    app.notes=new NoteStore(null);
    app.notes.types.set(String(addr)+':a1','uint32_t');
    app.projectRevision++;
    const edited=await query.decompile(await query.snapshot(),addr);
    assert.match(edited.value.pseudocode,/word_as_u\(uint32_t a1\)/);
  } finally {
    await product?.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
});


// GCC14.2 AArch64 -nostdlib -Wl,-e,type_alias_return -static -O2 -g -gdwarf-4.
// Deliberately misleading source typedef names, not the definitions in stdint.h:
// typedef unsigned long int64_t; typedef signed int int32_t;
// int64_t type_alias_return(int32_t x){return (unsigned int)x;}
test('REG-DWARF-GP-FORMAL-BITS return typedef spelling cannot activate the trusted wire', async () => {
  const {openProduct}=await import('../tools/validation/public-benchmark/product-host.mjs');
  const fs=await import('node:fs/promises');
  const os=await import('node:os');
  const path=await import('node:path');
  const {gunzipSync}=await import('node:zlib');
  const {createHash}=await import('node:crypto');
  const bytes=gunzipSync(Buffer.from([
    'H4sIAAAAAAACA61Wz2/TMBR+bpquU7eKscE2Jo1IbLANErZRTWxQGAyYEAgGEkhwiZLF7SK17pS40PFDcECCExx3QULiX+DACQnxLyA4ceAC2pUb',
    'EodiZ3bJQq1y4CnO8/vyvmf7+bnuo/OXL6QQAikpeAvcMtBiZC8KfD3TcmHYcdDYuxd6Il8d4rK4Q6+I0CutIbY7adG2BLol/KUeE7jUaaGvfaNe',
    'Bv5ddsX4A6xprC1fuQGfnFujCwtk88PDty82i1MnX7+7/7wd/6sGU+81+7OMg+5dh3RjFI307I9iD7H2pdlsZsX35aWlBWPiHHZ9hxgzBWvWmjZn',
    '5idFF45EKeayTZBpziqmf7+19CxaYe+eonBuR4wCo9TgPF9ntuswhw5wSBu4zOOkdZ9Q0Ps4lO4220RBLzMN9u0AR/l4qA+N5/tzWn4k34d2d+0a',
    'ZBH3gpZfyJ3Izecu9rNxxiCXO8U8WHzRZcF0C50elm6Hhi/2c/bi0ObZYYCMziYnA6R4/i5Fi5zib4R+5XsBoagiEX+qflh16Ooa9kyn4juhtRrN',
    'VB+H7pSc/h79INKLGWSkEOOyRc4VbApHS36D1gMMdGMd2xHZDjBDCDCXY7PMpVIjZaNOQr9MsGfw7LQZjpWLsTQzI7bQMKsVn9IKNjHx+CabVcf1',
    'i5X1uYJhltnj3XWCksmMq7OGGVKvWCZ1xjZLTrhBVteCGqnVQ7NO7vrEM6njVnDYoYY1loat1rmK46nWDu7ENZhoi6cV8XUFnlHgXQo8q8C7/8JQ',
    'tOc/mkl8QFRycl2DItLJBD4ZnXENtppnduD7FPiEAi8ocD7a7th85AqvK/xvK3BHgbcruLEGjHlg224Y2iF1AmrbwmIl1+pHX9rUti29sOdQB7gF',
    'YIUbVVZrTNNgW6/JHqlRbLEatdy6X/FM3wOL4gYFC6/ZpcCpYrBWa9UqZofD8rBbL9tO4JAyq1ph+qRUa31y3QDfkVbFJ1j22XDwH2SEta7Wj2j8',
    '3th5X0Di3pBiidqTlS331RD3U7KCjYRdEHw5vjxnE+hPfcUlGe+U4E8ncHk/7m9zTuJ6OdaPS02A0wq+lJsK/isBPurAdxX8UZGQUgf+uoL/RPCv',
    'duA/UOTvo+C/6ZC/+N7F5Zm2rX8KxxxrvbH9GxK6W/yHSMpj/d/W36fgfxf8px34vwGl9T9LsAkAAA==',
  ].join(''),'base64'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '74a27f56e62dea3a9a76d85cf93fff06390a5ec03a155a59fb3f03141b3222e0');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'hex-dwarf-gp-alias-'));
  let product;
  try {
    const file=path.join(dir,'alias.elf');
    await fs.writeFile(file,bytes);
    product=await openProduct(file);
    const {app,query}=product;
    const addr=Array.from(app.symbols.funcs).find(a=>app.symbols.nameAt(a)==='type_alias_return');
    const proto=app.symbols.functionPrototypeAt(addr);
    assert.equal(proto.returnType,'int64_t');
    assert.equal(proto.dwarfIntegerFormals.returnType,'uint64_t');
    for (const options of [{},{autoWasm:true}]) {
      const q=await query.decompile(await query.snapshot(),addr,options);
      assert.equal(q.value?.wasmAccelerated,true);
      // Existing display may retain the user typedef spelling. It is not a
      // trustworthy canonical return kind for the new signed-formal wire.
      assert.match(q.value.pseudocode,/type_alias_return\(uint32_t a1\)/);
      assert.doesNotMatch(q.value.pseudocode,/hex_formal_1/);
    }
  } finally {
    await product?.close();
    await fs.rm(dir,{recursive:true,force:true});
  }
});
