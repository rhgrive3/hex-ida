#!/usr/bin/env node
/**
 * Deterministic ABI Conformance Vector Generator for ARM64 (AAPCS64 & Darwin ARM64).
 *
 * Calls the canonical JS ABI classifiers (`AAPCS64_ABI`, `DARWIN_ARM64_ABI`) directly
 * without inventing any rules, and emits deterministic JSON fixture files:
 *   - tests/fixtures/abi-vectors/arm64-aapcs64.json
 *   - tests/fixtures/abi-vectors/arm64-darwin.json
 *
 * Usage:
 *   node tools/abi/gen-abi-vectors.mjs           # Generate / overwrite fixture JSONs
 *   node tools/abi/gen-abi-vectors.mjs --check   # Verify byte-for-byte match (exit 1 on diff)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AAPCS64_ABI, DARWIN_ARM64_ABI } from '../../js/targets/abi/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'abi-vectors');

// ---------------------------------------------------------------------------
// Type / descriptor helpers (pure canonical prototype inputs)
// ---------------------------------------------------------------------------

const i8 = () => ({ type: 'int8_t', bits: 8, bytes: 1, signed: true });
const u8 = () => ({ type: 'uint8_t', bits: 8, bytes: 1, signed: false });
const i16 = () => ({ type: 'int16_t', bits: 16, bytes: 2, signed: true });
const u16 = () => ({ type: 'uint16_t', bits: 16, bytes: 2, signed: false });
const i32 = () => ({ type: 'int32_t', bits: 32, bytes: 4, signed: true });
const u32 = () => ({ type: 'uint32_t', bits: 32, bytes: 4, signed: false });
const i64 = () => ({ type: 'int64_t', bits: 64, bytes: 8, signed: true });
const u64 = () => ({ type: 'uint64_t', bits: 64, bytes: 8, signed: false });
const i128 = () => ({ type: '__int128', bits: 128, bytes: 16, signed: true });
const ptr = (type = 'void *') => ({ type, pointer: true, bits: 64, bytes: 8 });
const f16 = () => ({ type: '__fp16', bits: 16, bytes: 2 });
const f32 = () => ({ type: 'float', bits: 32, bytes: 4 });
const f64 = () => ({ type: 'double', bits: 64, bytes: 8 });
const v128 = () => ({ type: 'float32x4_t', abiClass: 'vector', vector: true, bits: 128, bytes: 16 });

function hfaParam(elemType, elemBits, count, extra = {}) {
  const elemBytes = elemBits / 8;
  const totalBits = elemBits * count;
  const totalBytes = elemBytes * count;
  const members = Array.from({ length: count }, (_, idx) => ({
    type: elemType,
    bits: elemBits,
    bytes: elemBytes,
    byteOffset: idx * elemBytes,
    alignment: elemBytes,
  }));
  return {
    type: extra.type ?? `struct HFA_${elemType}_${count}`,
    hfa: true,
    bits: totalBits,
    bytes: totalBytes,
    alignment: elemBytes,
    elementBits: elemBits,
    layout: {
      bits: totalBits,
      bytes: totalBytes,
      members,
      padding: [],
    },
    ...extra,
  };
}

function hvaParam(elemType, elemBits, count, extra = {}) {
  const elemBytes = elemBits / 8;
  const totalBits = elemBits * count;
  const totalBytes = elemBytes * count;
  const members = Array.from({ length: count }, (_, idx) => ({
    type: elemType,
    bits: elemBits,
    bytes: elemBytes,
    byteOffset: idx * elemBytes,
    alignment: elemBytes,
  }));
  return {
    type: extra.type ?? `struct HVA_${elemType}_${count}`,
    hva: true,
    bits: totalBits,
    bytes: totalBytes,
    alignment: elemBytes,
    elementBits: elemBits,
    layout: {
      bits: totalBits,
      bytes: totalBytes,
      members,
      padding: [],
    },
    ...extra,
  };
}

function hfaReturnProto(elemType, elemBits, count, extra = {}) {
  const elemBytes = elemBits / 8;
  const totalBits = elemBits * count;
  const totalBytes = elemBytes * count;
  const members = Array.from({ length: count }, (_, idx) => ({
    type: elemType,
    bits: elemBits,
    bytes: elemBytes,
    byteOffset: idx * elemBytes,
    alignment: elemBytes,
  }));
  return {
    returnType: extra.returnType ?? `struct HFA_${elemType}_${count}`,
    hfa: true,
    returnBits: totalBits,
    elementBits: elemBits,
    layout: {
      bits: totalBits,
      bytes: totalBytes,
      members,
      padding: [],
    },
    ...extra,
  };
}

function hvaReturnProto(elemType, elemBits, count, extra = {}) {
  const elemBytes = elemBits / 8;
  const totalBits = elemBits * count;
  const totalBytes = elemBytes * count;
  const members = Array.from({ length: count }, (_, idx) => ({
    type: elemType,
    bits: elemBits,
    bytes: elemBytes,
    byteOffset: idx * elemBytes,
    alignment: elemBytes,
  }));
  return {
    returnType: extra.returnType ?? `struct HVA_${elemType}_${count}`,
    hva: true,
    returnBits: totalBits,
    elementBits: elemBits,
    layout: {
      bits: totalBits,
      bytes: totalBytes,
      members,
      padding: [],
    },
    ...extra,
  };
}

function structParam({ type, bits, bytes, alignment, members, padding = [], extra = {} }) {
  return {
    type,
    aggregate: true,
    bits,
    bytes,
    alignment,
    layout: {
      bits,
      bytes,
      members,
      padding,
    },
    ...extra,
  };
}

function structReturnProto({ returnType, bits, bytes, alignment, members, padding = [], extra = {} }) {
  return {
    returnType,
    aggregate: true,
    returnBits: bits,
    alignment,
    layout: {
      bits,
      bytes,
      members,
      padding,
    },
    ...extra,
  };
}

// Commonly reused aggregate descriptors
const struct4B = () => structParam({
  type: 'struct S4',
  bits: 32,
  bytes: 4,
  alignment: 4,
  members: [{ type: 'int32_t', bits: 32, bytes: 4, byteOffset: 0, alignment: 4 }],
});

const struct3B = () => structParam({
  type: 'struct Char3',
  bits: 24,
  bytes: 3,
  alignment: 1,
  members: [
    { type: 'uint8_t', bits: 8, bytes: 1, byteOffset: 0, alignment: 1 },
    { type: 'uint8_t', bits: 8, bytes: 1, byteOffset: 1, alignment: 1 },
    { type: 'uint8_t', bits: 8, bytes: 1, byteOffset: 2, alignment: 1 },
  ],
});

const struct8B = () => structParam({
  type: 'struct PairI32',
  bits: 64,
  bytes: 8,
  alignment: 4,
  members: [
    { type: 'int32_t', bits: 32, bytes: 4, byteOffset: 0, alignment: 4 },
    { type: 'int32_t', bits: 32, bytes: 4, byteOffset: 4, alignment: 4 },
  ],
});

const struct16B = (alignment = 8) => structParam({
  type: alignment === 16 ? 'struct PairU64Aligned16' : 'struct PairU64',
  bits: 128,
  bytes: 16,
  alignment,
  members: [
    { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
    { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
  ],
});

const struct24B = () => structParam({
  type: 'struct TripleU64',
  bits: 192,
  bytes: 24,
  alignment: 8,
  members: [
    { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
    { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
    { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 16, alignment: 8 },
  ],
});

const structPadded32B = () => structParam({
  type: 'struct Padded32',
  bits: 72,
  bytes: 32,
  alignment: 32,
  members: [
    { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
    { type: 'uint8_t', bits: 8, bytes: 1, byteOffset: 8, alignment: 1 },
  ],
  padding: [{ byteOffset: 9, bytes: 23 }],
});

const structMixedFloatDouble16B = () => structParam({
  type: 'struct MixedDoubleFloatFloat',
  bits: 128,
  bytes: 16,
  alignment: 8,
  members: [
    { type: 'double', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
    { type: 'float', bits: 32, bytes: 4, byteOffset: 8, alignment: 4 },
    { type: 'float', bits: 32, bytes: 4, byteOffset: 12, alignment: 4 },
  ],
  extra: { hfa: false },
});

const structMixedFloatDoublePadded16B = () => structParam({
  type: 'struct MixedFloatDoublePadded',
  bits: 96,
  bytes: 16,
  alignment: 8,
  members: [
    { type: 'float', bits: 32, bytes: 4, byteOffset: 0, alignment: 4 },
    { type: 'double', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
  ],
  padding: [{ byteOffset: 4, bytes: 4 }],
  extra: { hfa: false },
});

const structMixedFloatDouble24B = () => structParam({
  type: 'struct MixedFloatDoubleFloat',
  bits: 128,
  bytes: 24,
  alignment: 8,
  members: [
    { type: 'float', bits: 32, bytes: 4, byteOffset: 0, alignment: 4 },
    { type: 'double', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
    { type: 'float', bits: 32, bytes: 4, byteOffset: 16, alignment: 4 },
  ],
  padding: [
    { byteOffset: 4, bytes: 4 },
    { byteOffset: 20, bytes: 4 },
  ],
  extra: { hfa: false },
});

const structFloat5NonHFA = () => structParam({
  type: 'struct Float5',
  bits: 160,
  bytes: 20,
  alignment: 4,
  members: Array.from({ length: 5 }, (_, idx) => ({
    type: 'float',
    bits: 32,
    bytes: 4,
    byteOffset: idx * 4,
    alignment: 4,
  })),
  extra: { hfa: false },
});

// ---------------------------------------------------------------------------
// Canonical conformance test case catalog
// ---------------------------------------------------------------------------

function buildVectorSpecs() {
  const specs = [];
  const addArgs = (id, category, description, callPrototype, opts = {}, darwin = null) => {
    specs.push({
      id,
      category,
      operation: 'classifyArguments',
      description,
      darwin,
      input: { callPrototype },
      ...(Object.keys(opts).length > 0 ? { opts } : {}),
    });
  };
  const addCallRet = (id, category, description, callPrototype, opts = {}) => {
    specs.push({
      id,
      category,
      operation: 'classifyCallReturn',
      description,
      input: { callPrototype },
      ...(Object.keys(opts).length > 0 ? { opts } : {}),
    });
  };
  const addFuncRet = (id, category, description, functionPrototype, opts = {}) => {
    specs.push({
      id,
      category,
      operation: 'classifyFunctionReturn',
      description,
      input: { functionPrototype },
      ...(Object.keys(opts).length > 0 ? { opts } : {}),
    });
  };

  // =========================================================================
  // 1. Basic scalar integer / FP / pointer / wide-integer arguments & returns
  // =========================================================================
  addArgs(
    'basic-scalar/int-widths-narrow-and-wide',
    'basic-scalar',
    'Signed and unsigned integer widths (8/16/32/64-bit) plus pointer in GP registers',
    { args: [i8(), u8(), i16(), u16(), i32(), u32(), i64(), ptr()] },
  );
  addArgs(
    'basic-scalar/fp-and-vector-regs',
    'basic-scalar',
    'Half, float, double, and 128-bit SIMD vector in FP/SIMD registers v0..v3',
    { args: [f16(), f32(), f64(), v128()] },
  );
  addArgs(
    'basic-scalar/interleaved-int-fp-ptr',
    'basic-scalar',
    'Interleaved integer, pointer, and FP arguments allocate independent x/v banks',
    { args: [i32(), f32(), ptr('const char *'), f64(), u64(), f16(), i16()] },
  );
  addArgs(
    'basic-scalar/wide-int128-even-gp-align',
    'basic-scalar',
    '128-bit integer skips odd x1 and allocates even-aligned pair x2..x3',
    { args: [i64(), i128(), i32()] },
    {},
    { id: 'basic-scalar/wide-int128-gp-align',
      description: 'Darwin ARM64 allocates 128-bit integer at odd x1..x2 without AAPCS64 C.8 even-register rounding' },
  );
  addArgs(
    'basic-scalar/long-double-64',
    'basic-scalar',
    '64-bit long double scalar (Apple binary64 vs AAPCS64 explicit 64-bit FP)',
    { args: [{ type: 'long double', bits: 64, bytes: 8 }] },
  );
  addArgs(
    'basic-scalar/long-double-128',
    'basic-scalar',
    '128-bit long double scalar (AAPCS64 IEEE quad in v0 vs Darwin binary64 width conflict)',
    { args: [{ type: 'long double', bits: 128, bytes: 16 }] },
  );
  addCallRet(
    'basic-scalar/ret-void',
    'basic-scalar',
    'Void call return classifies to null',
    { returnType: 'void' },
  );
  addCallRet(
    'basic-scalar/ret-int32',
    'basic-scalar',
    '32-bit integer call return in x0',
    { returnType: 'int32_t', returnBits: 32 },
  );
  addCallRet(
    'basic-scalar/ret-pointer',
    'basic-scalar',
    'Pointer call return in x0',
    { returnType: 'void *', pointer: true, returnBits: 64 },
  );
  addCallRet(
    'basic-scalar/ret-int128',
    'basic-scalar',
    '128-bit wide-integer call return in x0..x1',
    { returnType: '__int128', returnBits: 128 },
  );
  addCallRet(
    'basic-scalar/ret-fp-double',
    'basic-scalar',
    '64-bit double call return in v0',
    { returnType: 'double', returnBits: 64 },
  );
  addFuncRet(
    'basic-scalar/func-ret-fp-half',
    'basic-scalar',
    '16-bit __fp16 function return in v0',
    { returnType: '__fp16', returnBits: 16 },
  );
  addFuncRet(
    'basic-scalar/func-ret-vector128',
    'basic-scalar',
    '128-bit SIMD vector function return in v0',
    { returnType: 'float32x4_t', returnClass: 'vector', returnBits: 128 },
  );

  // =========================================================================
  // 2. <8B Stack Packing (Darwin compact natural alignment vs AAPCS64 8B slots)
  // =========================================================================
  addArgs(
    'stack-packing/sub8b-integers-after-x0-x7',
    'stack-packing',
    'Sub-8-byte integers spilled after x0..x7: Darwin compact natural packing vs AAPCS64 8B slots',
    {
      args: [
        u64(), u64(), u64(), u64(), u64(), u64(), u64(), u64(),
        i8(), u8(), i16(), i32(), i8(), i32(), i64(),
      ],
    },
  );
  addArgs(
    'stack-packing/sub8b-fp-after-v0-v7',
    'stack-packing',
    'Sub-8-byte FP scalars (__fp16, float) spilled after v0..v7: Darwin compact vs AAPCS64 8B slots',
    {
      args: [
        f64(), f64(), f64(), f64(), f64(), f64(), f64(), f64(),
        f16(), f16(), f32(), f16(), f64(),
      ],
    },
  );
  addArgs(
    'stack-packing/sub8b-to-int128-align16',
    'stack-packing',
    'Sub-8-byte stack scalars followed by 16B-aligned __int128 on stack',
    {
      args: [
        u64(), u64(), u64(), u64(), u64(), u64(), u64(), u64(),
        i8(), i16(), i8(), i128(), i8(),
      ],
    },
  );
  addArgs(
    'stack-packing/mixed-gp-fp-sub8b-stack',
    'stack-packing',
    'Interleaved spilled GP and FP sub-8-byte arguments sharing stack cursor',
    {
      args: [
        u64(), u64(), u64(), u64(), u64(), u64(), u64(), u64(),
        f64(), f64(), f64(), f64(), f64(), f64(), f64(), f64(),
        i8(), f32(), i16(), f16(), i8(),
      ],
    },
  );
  addArgs(
    'stack-packing/small-aggregate-3b-and-4b-stack',
    'stack-packing',
    'Small non-HFA aggregates (3B, 4B) spilled to stack followed by int8_t',
    {
      args: [
        u64(), u64(), u64(), u64(), u64(), u64(), u64(), u64(),
        struct3B(), i8(), struct4B(), i8(),
      ],
    },
  );

  // =========================================================================
  // 3. Variadic arguments (Darwin named vs anonymous 8B stack slots vs AAPCS64)
  // =========================================================================
  addArgs(
    'variadic/named-only-prefix',
    'variadic',
    'Variadic prototype with only named fixed parameters (int, double)',
    {
      variadic: true,
      fixedParameterCount: 2,
      args: [ptr('const char *'), f64()],
    },
  );
  addArgs(
    'variadic/named-plus-anonymous-scalars',
    'variadic',
    'Named pointer in x0 plus anonymous int8/int32/double/int16: Darwin forces 8B stack slots',
    {
      variadic: true,
      fixedParameterCount: 1,
      args: [
        ptr('const char *'),
        { ...i8(), variadic: true, unnamed: true },
        { ...i32(), variadic: true, unnamed: true },
        { ...f64(), variadic: true, unnamed: true },
        { ...i16(), variadic: true, unnamed: true },
      ],
    },
  );
  addArgs(
    'variadic/named-stack-compact-to-anonymous-8b-boundary',
    'variadic',
    'Named 9th arg (int8_t) uses Darwin compact slot 0..1 before anonymous vararg aligns up to 8B boundary',
    {
      variadic: true,
      fixedParameterCount: 9,
      args: [
        u64(), u64(), u64(), u64(), u64(), u64(), u64(), u64(),
        i8(),
        { ...i8(), variadic: true, unnamed: true },
        { ...f64(), variadic: true, unnamed: true },
      ],
    },
  );
  addArgs(
    'variadic/anonymous-hfa-and-large-aggregate',
    'variadic',
    'Anonymous HFA (float[2]) and 24B indirect-copy aggregate in variadic tail',
    {
      variadic: true,
      fixedParameterCount: 1,
      args: [
        ptr('const char *'),
        hfaParam('float', 32, 2, { variadic: true, unnamed: true }),
        { ...struct24B(), variadic: true, unnamed: true },
      ],
    },
  );

  // =========================================================================
  // 4. HFA (float/double/half x 1..4, nested/array flattening, mixed non-HFA, NSRN spill)
  // =========================================================================
  for (const [label, elemType, elemBits] of [
    ['float', 'float', 32],
    ['double', 'double', 64],
    ['half', '__fp16', 16],
  ]) {
    for (let count = 1; count <= 4; count += 1) {
      addArgs(
        `hfa/${label}-x${count}-arg`,
        'hfa',
        `HFA ${elemType}[${count}] passed in v0..v${count - 1}`,
        { args: [hfaParam(elemType, elemBits, count)] },
      );
    }
    addCallRet(
      `hfa/${label}-x4-ret`,
      'hfa',
      `HFA ${elemType}[4] returned in v0..v3`,
      hfaReturnProto(elemType, elemBits, 4),
    );
  }
  addFuncRet(
    'hfa/float-x3-func-ret',
    'hfa',
    'HFA float[3] function return in v0..v2',
    hfaReturnProto('float', 32, 3),
  );
  addArgs(
    'hfa/nested-struct-and-array-flattened-float4',
    'hfa',
    'Nested struct + array flattened to 4-element float HFA ({ {float, float}, float[2] })',
    {
      args: [
        hfaParam('float', 32, 4, { type: 'struct NestedFloatPairAndArray2' }),
      ],
    },
  );
  addArgs(
    'hfa/nested-array-and-struct-flattened-double3',
    'hfa',
    'Nested array + struct flattened to 3-element double HFA ({ double[2], {double} })',
    {
      args: [
        hfaParam('double', 64, 3, { type: 'struct NestedDoubleArray2AndTail' }),
      ],
    },
  );
  addArgs(
    'hfa/nested-array-flattened-half4',
    'hfa',
    'Nested 2x2 __fp16 matrix flattened to 4-element half HFA',
    {
      args: [
        hfaParam('__fp16', 16, 4, { type: 'struct Half2x2' }),
      ],
    },
  );
  addArgs(
    'hfa/mixed-float-double-non-hfa-16b-regs',
    'hfa',
    'Mixed double + float + float (16B, no padding) is NOT an HFA and allocates x0..x1',
    { args: [structMixedFloatDouble16B()] },
  );
  addArgs(
    'hfa/mixed-float-double-non-hfa-padded-16b-reg-path',
    'hfa',
    'Mixed float + pad4 + double (16B) on register path stays conservative partial',
    { args: [structMixedFloatDoublePadded16B()] },
  );
  addArgs(
    'hfa/mixed-float-double-non-hfa-padded-16b-stack-path',
    'hfa',
    'Mixed float + pad4 + double (16B) after x0..x7 exhaustion allocates exact stack slot',
    {
      args: [
        u64(), u64(), u64(), u64(), u64(), u64(), u64(), u64(),
        structMixedFloatDoublePadded16B(),
      ],
    },
  );
  addArgs(
    'hfa/mixed-float-double-non-hfa-24b-indirect',
    'hfa',
    'Mixed float + double + float (24B) is NOT an HFA and uses indirect-copy pointer in x0',
    { args: [structMixedFloatDouble24B()] },
  );
  addArgs(
    'hfa/mixed-float-double-claimed-hfa-rejected',
    'hfa',
    'Contradictory hfa=true with mixed float(32b) and double(64b) members is rejected as hfa-unproven',
    {
      args: [{
        type: 'struct InvalidMixedHFA',
        hfa: true,
        bits: 96,
        bytes: 16,
        alignment: 8,
        elementBits: 32,
        layout: {
          bits: 96,
          bytes: 16,
          members: [
            { type: 'float', bits: 32, bytes: 4, byteOffset: 0, alignment: 4 },
            { type: 'double', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
          ],
          padding: [{ byteOffset: 4, bytes: 4 }],
        },
      }],
    },
  );
  addArgs(
    'hfa/nsrn-overflow-float3-spills-whole-and-exhausts-vregs',
    'hfa',
    'v0..v5 used + float[3] HFA overflows NSRN: whole HFA spills to stack and trailing float also spills',
    {
      args: [
        f64(), f64(), f64(), f64(), f64(), f64(),
        hfaParam('float', 32, 3),
        f32(),
      ],
    },
  );
  addArgs(
    'hfa/nsrn-overflow-double4-spills-whole-and-exhausts-vregs',
    'hfa',
    'v0..v4 used + double[4] HFA overflows NSRN: whole 32B HFA spills and trailing double spills',
    {
      args: [
        f64(), f64(), f64(), f64(), f64(),
        hfaParam('double', 64, 4),
        f64(),
      ],
    },
  );
  addArgs(
    'hfa/nsrn-overflow-half3-spills-whole-stack-packing',
    'hfa',
    'v0..v5 used + __fp16[3] HFA overflows NSRN: Darwin 6B compact vs AAPCS64 8B rounded stack slot',
    {
      args: [
        f64(), f64(), f64(), f64(), f64(), f64(),
        hfaParam('__fp16', 16, 3),
        f16(),
      ],
    },
  );

  // =========================================================================
  // 5. HVA (64-bit & 128-bit homogeneous short-vector aggregates)
  // =========================================================================
  for (let count = 1; count <= 4; count += 1) {
    addArgs(
      `hva/v64-x${count}-arg`,
      'hva',
      `HVA int32x2_t[${count}] (64-bit vectors) passed in v0..v${count - 1}`,
      { args: [hvaParam('int32x2_t', 64, count)] },
    );
    addArgs(
      `hva/v128-x${count}-arg`,
      'hva',
      `HVA float32x4_t[${count}] (128-bit vectors) passed in v0..v${count - 1}`,
      { args: [hvaParam('float32x4_t', 128, count)] },
    );
  }
  addArgs(
    'hva/v128-x3-nsrn-overflow-spills-whole',
    'hva',
    'v0..v5 used + v128[3] HVA overflows NSRN: whole 48B HVA spills (16B-aligned) and trailing double spills',
    {
      args: [
        f64(), f64(), f64(), f64(), f64(), f64(),
        hvaParam('float32x4_t', 128, 3),
        f64(),
      ],
    },
  );
  addCallRet(
    'hva/v64-x3-call-ret',
    'hva',
    'HVA int32x2_t[3] call return in v0..v2',
    hvaReturnProto('int32x2_t', 64, 3),
  );
  addFuncRet(
    'hva/v128-x4-func-ret',
    'hva',
    'HVA float32x4_t[4] function return in v0..v3',
    hvaReturnProto('float32x4_t', 128, 4),
  );

  // =========================================================================
  // 6. Non-HFA Aggregates (<=16B in x0/x1 vs >16B x8 sret & indirect-copy)
  // =========================================================================
  addArgs(
    'non-hfa-aggregate/arg-8b-single-gpr',
    'non-hfa-aggregate',
    '8B non-HFA aggregate passed by value in x0',
    { args: [struct8B()] },
  );
  addArgs(
    'non-hfa-aggregate/arg-16b-two-gprs',
    'non-hfa-aggregate',
    '16B non-HFA aggregate passed by value in x0..x1',
    { args: [struct16B(8)] },
  );
  addArgs(
    'non-hfa-aggregate/arg-16b-align16-even-gpr',
    'non-hfa-aggregate',
    '16B-aligned 16B aggregate after x0 skips x1 and allocates x2..x3',
    { args: [i64(), struct16B(16), i64()] },
    {},
    { id: 'non-hfa-aggregate/arg-16b-align16-gpr',
      description: 'Darwin ARM64 allocates 16B-aligned 16B aggregate after x0 at odd x1..x2 without even-register rounding' },
  );
  addArgs(
    'non-hfa-aggregate/arg-24b-indirect-copy-gpr',
    'non-hfa-aggregate',
    '24B (>16B) non-HFA aggregate passed via caller-copy pointer in x0',
    { args: [struct24B(), i64()] },
  );
  addArgs(
    'non-hfa-aggregate/arg-float5-20b-indirect-copy',
    'non-hfa-aggregate',
    '5-element float struct (20B) exceeds HFA limit (4) and passes via indirect-copy pointer in x0',
    { args: [structFloat5NonHFA()] },
  );
  addArgs(
    'non-hfa-aggregate/arg-padded-32b-indirect-after-gp-exhaustion',
    'non-hfa-aggregate',
    'Padded 32B aggregate (72-bit payload) after x0..x7 exhaustion passes indirect pointer on stack',
    {
      args: [
        u64(), u64(), u64(), u64(), u64(), u64(), u64(), u64(),
        structPadded32B(),
      ],
    },
  );
  addCallRet(
    'non-hfa-aggregate/call-ret-8b-x0',
    'non-hfa-aggregate',
    '8B non-HFA aggregate call return in x0',
    structReturnProto({
      returnType: 'struct PairI32',
      bits: 64,
      bytes: 8,
      alignment: 4,
      members: [
        { type: 'int32_t', bits: 32, bytes: 4, byteOffset: 0, alignment: 4 },
        { type: 'int32_t', bits: 32, bytes: 4, byteOffset: 4, alignment: 4 },
      ],
    }),
  );
  addCallRet(
    'non-hfa-aggregate/call-ret-16b-x0-x1',
    'non-hfa-aggregate',
    '16B non-HFA aggregate call return in x0..x1',
    structReturnProto({
      returnType: 'struct PairU64',
      bits: 128,
      bytes: 16,
      alignment: 8,
      members: [
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
      ],
    }),
  );
  addCallRet(
    'non-hfa-aggregate/call-ret-24b-x8-sret',
    'non-hfa-aggregate',
    '24B (>16B) non-HFA aggregate call return uses indirect hidden pointer x8',
    structReturnProto({
      returnType: 'struct TripleU64',
      bits: 192,
      bytes: 24,
      alignment: 8,
      members: [
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 16, alignment: 8 },
      ],
    }),
  );
  addFuncRet(
    'non-hfa-aggregate/func-ret-24b-x8-sret',
    'non-hfa-aggregate',
    '24B (>16B) non-HFA aggregate function return uses indirect hidden pointer x8',
    structReturnProto({
      returnType: 'struct TripleU64',
      bits: 192,
      bytes: 24,
      alignment: 8,
      members: [
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 16, alignment: 8 },
      ],
    }),
  );
  addFuncRet(
    'non-hfa-aggregate/func-ret-padded-24b-x8-sret',
    'non-hfa-aggregate',
    'Padded 24B aggregate (72-bit payload, >16B physical) returns indirectly via x8',
    structReturnProto({
      returnType: 'struct Padded24',
      bits: 72,
      bytes: 24,
      alignment: 8,
      members: [
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
        { type: 'uint8_t', bits: 8, bytes: 1, byteOffset: 8, alignment: 1 },
      ],
      padding: [{ byteOffset: 9, bytes: 15 }],
    }),
  );
  addFuncRet(
    'non-hfa-aggregate/func-ret-padded-16b-partial',
    'non-hfa-aggregate',
    'Padded 16B aggregate (72-bit payload, <=16B physical) stays conservative partial',
    structReturnProto({
      returnType: 'struct Padded16',
      bits: 72,
      bytes: 16,
      alignment: 8,
      members: [
        { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 },
        { type: 'uint8_t', bits: 8, bytes: 1, byteOffset: 8, alignment: 1 },
      ],
      padding: [{ byteOffset: 9, bytes: 7 }],
    }),
  );

  // =========================================================================
  // 7. Boundary cases (x0..x7 / v0..v7 exact & overflow, split avoidance)
  // =========================================================================
  addArgs(
    'boundary/gp-exact-8',
    'boundary',
    'Exactly 8 integer arguments fill x0..x7 with zero stack arguments',
    { args: Array.from({ length: 8 }, () => u64()) },
  );
  addArgs(
    'boundary/gp-overflow-9',
    'boundary',
    '9 integer arguments fill x0..x7 and spill 9th to stack offset 0',
    { args: Array.from({ length: 9 }, () => u64()) },
  );
  addArgs(
    'boundary/fp-exact-8',
    'boundary',
    'Exactly 8 double arguments fill v0..v7 with zero stack arguments',
    { args: Array.from({ length: 8 }, () => f64()) },
  );
  addArgs(
    'boundary/fp-overflow-9',
    'boundary',
    '9 double arguments fill v0..v7 and spill 9th to stack offset 0',
    { args: Array.from({ length: 9 }, () => f64()) },
  );
  addArgs(
    'boundary/gp8-and-fp8-exact-16',
    'boundary',
    'Exactly 8 GP + 8 FP arguments fill x0..x7 and v0..v7 with zero stack arguments',
    { args: [...Array.from({ length: 8 }, () => u64()), ...Array.from({ length: 8 }, () => f64())] },
  );
  addArgs(
    'boundary/gp8-and-fp8-both-overflow',
    'boundary',
    '8 GP + 8 FP followed by 1 GP + 1 FP spill to stack offsets 0 and 8 in call order',
    {
      args: [
        ...Array.from({ length: 8 }, () => u64()),
        ...Array.from({ length: 8 }, () => f64()),
        u64(),
        f64(),
      ],
    },
  );
  addArgs(
    'boundary/x6-x7-exact-16b-aggregate',
    'boundary',
    '6 GP args + 16B aggregate fits exactly into x6..x7',
    { args: [...Array.from({ length: 6 }, () => u64()), struct16B(8)] },
  );
  addArgs(
    'boundary/x7-overflow-16b-aggregate-no-split',
    'boundary',
    '7 GP args + 16B aggregate does NOT split across x7/stack: whole 16B spills and trailing u64 also spills',
    { args: [...Array.from({ length: 7 }, () => u64()), struct16B(8), u64()] },
  );
  addArgs(
    'boundary/x7-overflow-int128-no-split',
    'boundary',
    '7 GP args + __int128 cannot use x7: spills 16B-aligned to stack and trailing u64 also spills',
    { args: [...Array.from({ length: 7 }, () => u64()), i128(), u64()] },
  );
  addArgs(
    'boundary/v4-v7-exact-hfa-double4',
    'boundary',
    '4 FP args + double[4] HFA fits exactly into v4..v7',
    { args: [...Array.from({ length: 4 }, () => f64()), hfaParam('double', 64, 4)] },
  );
  addArgs(
    'boundary/v7-overflow-hfa-float2-no-split',
    'boundary',
    '7 FP args + float[2] HFA does NOT split across v7/stack: whole HFA spills and trailing float spills',
    { args: [...Array.from({ length: 7 }, () => f64()), hfaParam('float', 32, 2), f32()] },
  );

  return specs;
}

// ---------------------------------------------------------------------------
// Deterministic serialization & classifier execution
// ---------------------------------------------------------------------------

function toPlainJsonValue(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = toPlainJsonValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  const out = {};
  for (const key of Object.keys(value)) {
    const normalized = toPlainJsonValue(value[key]);
    if (normalized !== undefined) out[key] = normalized;
  }
  return out;
}

function executeSpec(plugin, spec) {
  const opts = spec.opts ? structuredClone(spec.opts) : {};
  const input = structuredClone(spec.input);
  let raw;
  if (spec.operation === 'classifyArguments') {
    raw = plugin.classifyArguments(input, opts);
  } else if (spec.operation === 'classifyCallReturn') {
    raw = plugin.classifyCallReturn(input, opts);
  } else if (spec.operation === 'classifyFunctionReturn') {
    raw = plugin.classifyFunctionReturn({ ...opts, ...input });
  } else {
    throw new Error(`Unsupported operation: ${spec.operation}`);
  }
  return toPlainJsonValue(raw);
}

function buildFixtureDocument(targetName, plugin, specs) {
  const seenIds = new Set();
  const categoryCounts = {};
  const vectors = specs.map((spec) => {
    const { id, description } = targetName === 'arm64-darwin' && spec.darwin ? spec.darwin : spec;
    if (seenIds.has(id)) {
      throw new Error(`Duplicate vector id: ${id}`);
    }
    seenIds.add(id);
    categoryCounts[spec.category] = (categoryCounts[spec.category] || 0) + 1;
    return {
      id,
      category: spec.category,
      operation: spec.operation,
      description,
      input: toPlainJsonValue(spec.input),
      ...(spec.opts ? { opts: toPlainJsonValue(spec.opts) } : {}),
      expected: executeSpec(plugin, spec),
    };
  });

  const sortedCategories = {};
  for (const key of Object.keys(categoryCounts).sort()) {
    sortedCategories[key] = categoryCounts[key];
  }

  const abiContext = targetName === 'arm64-darwin' ? { platform: 'darwin' } : { platform: 'linux' };
  const doc = {
    schemaVersion: 1,
    generator: 'tools/abi/gen-abi-vectors.mjs',
    target: targetName,
    abi: {
      id: plugin.id,
      architectureId: plugin.architectureId,
      semanticVersion: plugin.semanticVersion,
      semanticIdentity: plugin.semanticIdentity,
      callingConventions: [...plugin.callingConventions()],
      redZone: plugin.redZone(),
      stackRules: toPlainJsonValue(plugin.stackRules()),
      unwindRules: toPlainJsonValue(plugin.unwindRules()),
      callerSaved: [...plugin.callerSaved(abiContext)],
      calleeSaved: [...plugin.calleeSaved(abiContext)],
    },
    summary: {
      totalVectors: vectors.length,
      categories: sortedCategories,
    },
    vectors,
  };

  return {
    doc,
    bytes: Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8'),
  };
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);
  const checkMode = args.includes('--check');
  const unknownArgs = args.filter((arg) => arg !== '--check');
  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(', ')}`);
    console.error('Usage: node tools/abi/gen-abi-vectors.mjs [--check]');
    process.exit(2);
  }

  const specs = buildVectorSpecs();
  const targets = [
    {
      name: 'arm64-aapcs64',
      plugin: AAPCS64_ABI,
      filePath: path.join(FIXTURES_DIR, 'arm64-aapcs64.json'),
    },
    {
      name: 'arm64-darwin',
      plugin: DARWIN_ARM64_ABI,
      filePath: path.join(FIXTURES_DIR, 'arm64-darwin.json'),
    },
  ];

  let checkFailed = false;
  for (const target of targets) {
    const { doc, bytes } = buildFixtureDocument(target.name, target.plugin, specs);
    const relPath = path.relative(REPO_ROOT, target.filePath);

    if (checkMode) {
      if (!fs.existsSync(target.filePath)) {
        console.error(`FAIL: missing fixture file ${relPath}`);
        checkFailed = true;
        continue;
      }
      const existing = fs.readFileSync(target.filePath);
      if (Buffer.compare(existing, bytes) !== 0) {
        console.error(
          `FAIL: ${relPath} does not match generated output (existing=${existing.length} bytes, generated=${bytes.length} bytes)`,
        );
        checkFailed = true;
        continue;
      }
      console.log(`PASS: ${relPath} (${doc.summary.totalVectors} vectors, ${bytes.length} bytes)`);
    } else {
      fs.mkdirSync(FIXTURES_DIR, { recursive: true });
      fs.writeFileSync(target.filePath, bytes);
      console.log(`WROTE: ${relPath} (${doc.summary.totalVectors} vectors, ${bytes.length} bytes)`);
    }
  }

  if (checkMode && checkFailed) {
    process.exit(1);
  }
}

main();
