import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDarwinArm64Arguments } from '../../../js/targets/abi/darwin-arm64.js';

// Issue #5607 / WO-1 E18: Verified against `clang --target=arm64-apple-darwin -O1 -S`
// (arm64-apple-darwin, arm64-apple-macos11/14, arm64-apple-ios14/17).
// On Apple ARM64, fundamental sub-word scalars pack compactly on the stack,
// whereas non-HFA composite (aggregate) arguments follow AAPCS64 C.13/C.14:
// NSAA aligns to max(8, align) and the aggregate occupies alignUp(size, 8) bytes
// (S3 -> 8B slot, S12 -> 16B slot).

const struct3 = {
  type:'struct S3', aggregate:true, bits:24, alignmentBytes:1,
  layout:{ bits:24, bytes:3, alignmentBytes:1, members:[
    { type:'char', bits:8, bytes:1, byteOffset:0, alignmentBytes:1 },
    { type:'char', bits:8, bytes:1, byteOffset:1, alignmentBytes:1 },
    { type:'char', bits:8, bytes:1, byteOffset:2, alignmentBytes:1 },
  ] },
};
const struct12 = {
  type:'struct S12', aggregate:true, bits:96, alignmentBytes:4,
  layout:{ bits:96, bytes:12, alignmentBytes:4, members:[
    { type:'int32_t', bits:32, bytes:4, byteOffset:0, alignmentBytes:4 },
    { type:'int32_t', bits:32, bytes:4, byteOffset:4, alignmentBytes:4 },
    { type:'int32_t', bits:32, bytes:4, byteOffset:8, alignmentBytes:4 },
  ] },
};
const struct8 = {
  type:'struct S8', aggregate:true, bits:64, alignmentBytes:8,
  layout:{ bits:64, bytes:8, alignmentBytes:8, members:[
    { type:'uint64_t', bits:64, bytes:8, byteOffset:0, alignmentBytes:8 },
  ] },
};
const struct24 = {
  type:'struct S24', aggregate:true, bits:192, alignmentBytes:8,
  layout:{ bits:192, bytes:24, alignmentBytes:8, members:[
    { type:'uint64_t', bits:64, bytes:8, byteOffset:0, alignmentBytes:8 },
    { type:'uint64_t', bits:64, bytes:8, byteOffset:8, alignmentBytes:8 },
    { type:'uint64_t', bits:64, bytes:8, byteOffset:16, alignmentBytes:8 },
  ] },
};
const gprs = Array.from({ length:8 }, () => ({ type:'uint64_t', bits:64 }));

test('#5607 / WO-1 E18: a 3-byte non-HFA aggregate occupies an 8-byte aligned stack slot (clang arm64-apple-darwin)', () => {
  const result = classifyDarwinArm64Arguments({ callPrototype:{ args:[...gprs, struct3, { type:'char', bits:8 }] } });
  const s = result.arguments[8];
  const tail = result.arguments[9];
  assert.equal(s.location, 'stack');
  assert.equal(s.offset, 0);
  assert.equal(s.bytes, 8);
  assert.equal(tail.offset, 8, 'clang --target=arm64-apple-darwin places the following char at +8 after S3');
  assert.equal(tail.bytes, 1);
});

test('#5607 / WO-1 E18: a 12-byte non-HFA aggregate occupies a 16-byte stack slot (clang arm64-apple-darwin)', () => {
  const result = classifyDarwinArm64Arguments({ callPrototype:{ args:[...gprs, struct12, { type:'char', bits:8 }] } });
  const s = result.arguments[8];
  const tail = result.arguments[9];
  assert.equal(s.bytes, 16);
  assert.equal(tail.offset, 16);
});

test('#5607 / WO-1 E18: the next 8-aligned argument after a 3-byte aggregate starts at offset 8', () => {
  const result = classifyDarwinArm64Arguments({ callPrototype:{ args:[...gprs, struct3, { type:'uint64_t', bits:64 }] } });
  const s = result.arguments[8];
  const next = result.arguments[9];
  assert.equal(s.bytes, 8);
  assert.equal(next.offset, 8, 'next 8-byte arg starts at offset 8 after 8-byte aggregate slot');
  assert.equal(next.bytes, 8);
});

test('#5607 an 8-byte aggregate keeps its full-slot layout (control)', () => {
  const result = classifyDarwinArm64Arguments({ callPrototype:{ args:[...gprs, struct8, { type:'char', bits:8 }] } });
  const s = result.arguments[8];
  const tail = result.arguments[9];
  assert.equal(s.bytes, 8);
  assert.equal(tail.offset, 8);
});

test('#5607 an anonymous variadic aggregate forced to the stack keeps the indirect-copy marker', () => {
  const result = classifyDarwinArm64Arguments({ callPrototype:{
    variadic:true,
    fixedParameterCount:0,
    args:[{ ...struct24, unnamed:true, variadic:true }],
  } });
  const argument = result.arguments[0];
  assert.equal(argument.location, 'stack');
  assert.equal(argument.abiClass, 'aggregate-indirect-copy');
  assert.equal(argument.pointer, true);
  assert.equal(argument.variadicAnonymous, true);
  assert.equal(argument.bytes, 8, 'the stack entry is an indirect pointer slot, not the widened aggregate');
});
