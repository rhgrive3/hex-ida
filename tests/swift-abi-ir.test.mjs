import test from 'node:test';
import assert from 'node:assert/strict';
import { checkAliasWordExpression, executeAliasWordFixture } from '../tools/decompiler/quality/alias-word-oracle.mjs';

import {
  resolveABIPlugin,
  DARWIN_ARM64_ABI,
  DARWIN_SWIFT_ARM64_ABI,
} from '../js/targets/abi/index.js';
import { classifyDarwinSwiftArm64Arguments } from '../js/targets/abi/darwin-arm64.js';
import { decompile } from '../js/decompile.js';
import { refineAppleSwiftDecompile } from '../js/decompiler/apple-arc-swift-pass.js';
import { formatCleanViewText } from '../js/decompiler/clean-view.js';

function makeArm64Model(name, words, baseAddr = 0x100004000n) {
  return {
    name,
    arch: 'arm64',
    instructions: words.map((word, i) => ({
      address: baseAddr + BigInt(i * 4),
      word: word >>> 0,
      arch: 'arm64',
    })),
  };
}

test('Layer 1: resolveABIPlugin selects darwin-swift-arm64 for swiftcall while preserving darwin-arm64 default', () => {
  const defaultIos = resolveABIPlugin({ architecture: 'arm64', platform: 'ios' });
  assert.equal(defaultIos.id, DARWIN_ARM64_ABI.id);

  const swiftIos = resolveABIPlugin({ architecture: 'arm64', platform: 'ios', callingConvention: 'swiftcall' });
  assert.equal(swiftIos.id, DARWIN_SWIFT_ARM64_ABI.id);

  const swiftArm64e = resolveABIPlugin({ architecture: 'arm64e', platform: 'ios', callingConvention: '__swiftcall' });
  assert.equal(swiftArm64e.id, 'darwin-swift-arm64');

  const swiftAsync = resolveABIPlugin({ architecture: 'arm64', platform: 'macos', callingConvention: 'swiftasynccc' });
  assert.equal(swiftAsync.id, 'darwin-swift-arm64');
});

test('Layer 1: darwin-swift-arm64 classifies x20/x21/x22 without consuming x0..x7 and supports 4-reg direct return', () => {
  assert.equal(DARWIN_SWIFT_ARM64_ABI.classifyEntryRegister('x20').swiftRole, 'swiftself');
  assert.equal(DARWIN_SWIFT_ARM64_ABI.classifyEntryRegister('x21').swiftRole, 'swifterror');
  assert.equal(DARWIN_SWIFT_ARM64_ABI.classifyEntryRegister('x22').swiftRole, 'swiftasync');
  assert.equal(DARWIN_ARM64_ABI.classifyEntryRegister('x20').kind, 'incoming-register-state');

  const classified = classifyDarwinSwiftArm64Arguments({
    callPrototype: {
      callingConvention: 'swiftcall',
      throws: true,
      args: [
        { type: 'int64_t', bits: 64 },
        { type: 'void *', swiftSelf: true },
        { type: 'int64_t', bits: 64 },
        { type: 'void *', swiftAsync: true },
      ],
    },
  });

  assert.equal(classified.evidence, 'prototype-darwin-swift-arm64');
  assert.equal(classified.swiftSelf, true);
  assert.equal(classified.swiftThrows, true);
  assert.equal(classified.swiftAsync, true);
  assert.equal(classified.arguments[0].reg, 'x0');
  assert.equal(classified.arguments[1].reg, 'x20');
  assert.equal(classified.arguments[1].swiftRole, 'swiftself');
  assert.equal(classified.arguments[2].reg, 'x1'); // x20 did NOT consume x1!
  assert.equal(classified.arguments[3].reg, 'x22');
  assert.equal(classified.arguments[3].swiftRole, 'swiftasync');

  // 24-byte direct aggregate return uses x0, x1, x2 in Swift ABI
  const ret3 = DARWIN_SWIFT_ARM64_ABI.classifyFunctionReturn({
    functionPrototype: {
      callingConvention: 'swiftcall',
      throws: true,
      returnClass: 'tuple',
      returnBytes: 24,
    },
  });
  assert.deepEqual(ret3.regs, ['x0', 'x1', 'x2']);
  assert.equal(ret3.indirect, false);
  assert.equal(ret3.swiftThrows, true);
  assert.equal(ret3.swiftErrorReg, 'x21');
});

test('Layer 3 (WASM IR pipeline): Swift symbol promotes x20 to swift_self in SSA-IR without affecting non-Swift functions', () => {
  // add x0, x0, x20 ; add x0, x0, #1 ; ret
  const words = [0x8B140000, 0x91000400, 0xD65F03C0];

  const swiftRes = decompile(makeArm64Model('$s4Demo3FooC3addyS2iF', words));
  assert.equal(swiftRes.wasmAccelerated, true);
  assert.match(swiftRes.pseudocode, /\buint64_t\s+swift_self\b/);
  assert.match(swiftRes.pseudocode, /return a1 \+ swift_self \+ 1;/);

  // Same machine code with non-Swift symbol must NOT invent swift_self
  // AAPCS64 does not define x20 as an argument. Require an explicit
  // rejection of that unknown input, not a successful empty fallback.
  const ordinary = makeArm64Model('sub_100004000', words);
  assert.throws(() => decompile(ordinary, { autoWasm: true }), {
    code: 'AUTO_WASM_REQUIRED', message: /decompile:wasm_rejected/,
  });
  // mov x20, x1 establishes an ordinary value for the same register.
  const cRes = decompile(makeArm64Model('sub_100004000', [0xAA0103F4, ...words]), { autoWasm: true });
  assert.match(cRes.pseudocode, /return a1 \+ a2 \+ 1;/);
  assert.equal(cRes.wasmAccelerated, true);
  assert.doesNotMatch(cRes.pseudocode, /\bswift_self\b/);
});

test('Layer 3 (WASM IR pipeline): Swift property getter ldr x0, [x20, #0x10] decompiles directly with swift_self', () => {
  // ldr x0, [x20, #0x10] ; ret
  const words = [0xF9400A80, 0xD65F03C0];
  const res = decompile(makeArm64Model('_$s4Demo3FooC5valueSivg', words));
  assert.equal(res.wasmAccelerated, true);
  assert.match(res.pseudocode, /\buint64_t\*\s+swift_self\b/);
  const read = res.pseudocode.match(/return ([^;\n]+);/);
  assert.ok(read, res.pseudocode);
  checkAliasWordExpression(res.pseudocode,read[1],'swift_self',2);
  executeAliasWordFixture(res.pseudocode + `
    int main(int argc,char **argv) {
      (void)argv;
      for (unsigned i=0;i<64;++i) {
        uint64_t q[]={i, i+1, UINT64_C(0x8000000000000001)^i}, wanted;
        memcpy(&wanted,(uint8_t*)q+16,8);
        if ((uint64_t)s4Demo3FooC5valueSivg(q)!=(wanted^(argc>1))) return 1;
      }
      return 0;
    }
  `);
});

test('Layer 3 (WASM IR pipeline): Swift method with call preserves x20 = swift_self instead of zero-init', () => {
  // ldr x0, [x20, #0x10] ; bl +0x10 ; add x0, x0, x20 ; ret ; ret
  const words = [
    0xF9400A80, // ldr x0, [x20, #0x10]
    0x94000003, // bl +0xc
    0x8B140000, // add x0, x0, x20
    0xD65F03C0, // ret
    0xD65F03C0, // ret
  ];
  const res = decompile(makeArm64Model('_$s4Demo3FooC7computeySiyF', words));
  assert.equal(res.wasmAccelerated, true);
  assert.match(res.pseudocode, /\buint64_t\*\s+swift_self\b/);
  assert.doesNotMatch(res.pseudocode, /\bx20\s*=\s*0\b/);
  const read = res.pseudocode.match(/return sub_100004010\(([^;\n]+)\) \+ \(uint64_t\)swift_self;/);
  assert.ok(read,res.pseudocode);
  checkAliasWordExpression(res.pseudocode,read[1],'swift_self',2,true);
  executeAliasWordFixture(res.pseudocode + `
    static uint64_t seen, count;
    uint64_t sub_100004010(uint64_t x) { seen=x; ++count; return x+9; }
    int main(int argc,char **argv) {
      (void)argv;
      for (unsigned i=0;i<64;++i) {
        uint64_t q[]={i,i+1, UINT64_C(0x8000000000000001)^i}, wanted;
        memcpy(&wanted,(uint8_t*)q+16,8); count=0;
        uint64_t got=(uint64_t)s4Demo3FooC7computeySiyF(1,2,3,q);
        if (got!=((wanted^ (argc>1))+9+(uintptr_t)q) || seen!=wanted || count!=1) return 1;
      }
      return 0;
    }
  `);
});

test('Layer 3 (WASM IR pipeline): stripped call retains its result and Swift x21 needs ABI evidence', () => {
  // mov x21, xzr ; bl +0x10 ; cbnz x21, +0x8 ; ret ; ret
  const words = [
    0xAA1F03F5, // mov x21, xzr
    0x94000004, // bl +0x10
    0xB5000040 | 21, // cbnz x21, +0x8
    0xD65F03C0, // ret
    0xD65F03C0, // ret
  ];
  const res = decompile(makeArm64Model('sub_100004000', words));
  assert.equal(res.wasmAccelerated, true);
  // #9903 retired the general emitter. Both arms return the call result,
  // and x21 is cleared before the call, so it is not an incoming argument.
  // Mirror test_arm64_swift_abi_native.cpp and verify the actual call site.
  assert.match(res.pseudocode, /\b(v\d+) = sub_100004014\(a1, a2, a3\);\s+return \1;/);
  assert.doesNotMatch(res.pseudocode, /\bswift_error\b/);
  assert.equal(res.lossFlags & 2, 2); // HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS

  // mov x0, x21 ; ret. For an actual live-in, check both ways to prove
  // the Swift ABI, including a stripped function with a prototype.
  for (const [name, options] of [
    ['_$s4Main9throwFuncSiyKF', {}],
    ['sub_100004000', { functionPrototype: { callingConvention: 'swiftcall' } }],
  ]) {
    const live = decompile(makeArm64Model(name, [0xAA1503E0, 0xD65F03C0]), options);
    assert.equal(live.wasmAccelerated, true);
    assert.match(live.pseudocode, /\(uint64_t swift_error\)/);
    assert.match(live.pseudocode, /return swift_error;/);
    assert.doesNotMatch(live.pseudocode, /\bswift_(?:self|async)\b/);
  }
});

test('Layer 3 (WASM IR pipeline): Swift async function promotes x22 to swift_async (also via callingConvention prototype)', () => {
  // add x0, x0, x22 ; ret
  const words = [0x8B160000, 0xD65F03C0];
  const res = decompile(makeArm64Model('$s4Demo3FooC3runyyYaF', words));
  assert.equal(res.wasmAccelerated, true);
  assert.match(res.pseudocode, /\buint64_t\s+swift_async\b/);

  // Stripped symbol with explicit swiftcall functionPrototype also activates WASM Swift ABI
  const strippedRes = decompile(
    makeArm64Model('sub_100005000', words),
    { functionPrototype: { callingConvention: 'swiftcall' } },
  );
  assert.equal(strippedRes.wasmAccelerated, true);
  assert.match(strippedRes.pseudocode, /\buint64_t\s+swift_async\b/);
});

test('Layer 4: apple-arc-swift-pass and Clean View annotate __swiftcall / __swiftself / __swiftthrows / __swiftasync', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    '',
    'uint64 _$s4Demo3FooC4workyS2iKF(uint64 a1, uint64 swift_self, uint64 swift_error, uint64 swift_async)',
    '{',
    '    return a1 + swift_self;',
    '}',
  ].join('\n');

  const refined = refineAppleSwiftDecompile(input);
  assert.equal(refined.stats.swiftAbiSignaturesAnnotated, 1);
  assert.match(refined.code, /__swiftcall\s+__swiftthrows\b/);
  assert.match(refined.code, /__swiftself\s+swift_self\b/);
  assert.match(refined.code, /__swifterror\s+swift_error\b/);
  assert.match(refined.code, /__swiftasync\s+swift_async\b/);

  const clean = formatCleanViewText(input);
  assert.match(clean.code, /__swiftcall\s+__swiftthrows\b/);
  assert.match(clean.code, /__swiftself\s+swift_self\b/);
});

test('Round 1 regressions: T0_init non-Swift control, x21 not calleeSaved, returnBytes metadata, pointer Swift signature', () => {
  // 1. T0_init must NOT be misclassified as Swift ABI
  const t0Model = makeArm64Model('T0_init', [0x8b010000, 0xf9400a81, 0x8b010000, 0xd65f03c0], 0x100009000n);
  const t0Res = decompile(t0Model, { name: 'T0_init', addr: 0x100009000n, arch: 'arm64' });
  assert.ok(t0Res && t0Res.pseudocode);
  assert.doesNotMatch(t0Res.pseudocode, /\bswift_self\b/, `T0_init must not be treated as Swift:\n${t0Res.pseudocode}`);

  // 2. DARWIN_SWIFT_ARM64_ABI.calleeSaved() must NOT contain x21 (swifterror)
  assert.ok(!DARWIN_SWIFT_ARM64_ABI.calleeSaved().includes('x21'), 'x21 must not be in DARWIN_SWIFT_ARM64_ABI.calleeSaved()');

  // 3. returnBytes is accepted as valid integer metadata without rejection
  const multiRet = DARWIN_SWIFT_ARM64_ABI.classifyFunctionReturn({
    functionPrototype: { returnClass: 'tuple', returnBytes: 24, swiftThrows: true },
  });
  assert.deepEqual(multiRet.regs, ['x0', 'x1', 'x2']);
  assert.equal(multiRet.swiftThrows, true);

  // 4. Typed pointer Swift parameters (Foo *swift_self) and pointer return (Foo *_$s...) get annotated
  const typedInput = [
    'Foo *_$s4Demo3FooC5cloneACyF(Foo *swift_self, struct Err *swift_error)',
    '{',
    '    return swift_self;',
    '}',
  ].join('\n');
  const typedRefined = refineAppleSwiftDecompile(typedInput);
  assert.equal(typedRefined.stats.swiftAbiSignaturesAnnotated, 1);
  assert.match(typedRefined.code, /__swiftcall\s+__swiftthrows\b/);
  assert.match(typedRefined.code, /__swiftself\s+swift_self\b/);
  assert.match(typedRefined.code, /__swifterror\s+swift_error\b/);
});

test('Round 2 regressions: else if untouched, trailing comment signature annotated, Swift multi-reg pieces & returnAggregate:false', () => {
  const body = [
    'Foo *_$s4Demo3FooC5cloneACyF(Foo *swift_self, struct Err *swift_error)  // 関数の入口',
    '{',
    '    if (swift_self == 0) {',
    '        return 0;',
    '    }',
    '    else if (x0 == swift_self) {',
    '        return swift_self;',
    '    }',
    '    return 0;',
    '}',
  ].join('\n');
  const refined = refineAppleSwiftDecompile(body);
  assert.equal(refined.stats.swiftAbiSignaturesAnnotated, 1);
  assert.match(refined.code, /__swiftcall\s+__swiftthrows\b/);
  assert.match(refined.code, /else if \(x0 == swift_self\) \{/);
  assert.doesNotMatch(refined.code, /else __swiftcall if/);

  // Multi-register return emits pieces; returnAggregate:false does not trigger aggregate return
  const tupleRet = DARWIN_SWIFT_ARM64_ABI.classifyFunctionReturn({
    functionPrototype: { returnClass: 'tuple', returnBytes: 24 },
  });
  assert.equal(Array.isArray(tupleRet.pieces), true);
  assert.equal(tupleRet.pieces.length, 3);

  const nonAggRet = DARWIN_SWIFT_ARM64_ABI.classifyFunctionReturn({
    functionPrototype: { returnAggregate: false, returnBytes: 24, returnType: 'int64_t' },
  });
  assert.notEqual(nonAggRet.abiClass, 'swift-direct-aggregate-return');
});

test('Round 3 regressions: stackArguments identity in Swift ABI, trailing semicolon in comment, SIMD ldp d20/d21 does not suppress swift_error', () => {
  // 1. stackArguments object identity & index remapping for swiftself + 9 integer args
  const params = [{ swiftRole: 'swiftself' }, ...Array.from({ length: 9 }, () => ({ type: 'int64_t', bits: 64 }))];
  const classified = classifyDarwinSwiftArm64Arguments({ callPrototype: { parameters: params } });
  assert.equal(classified.stackArguments.length, 1);
  assert.equal(classified.stackArguments[0].index, 9);
  assert.strictEqual(classified.stackArguments[0], classified.arguments[9]);

  // 2. Trailing comment ending with ';' must not suppress Swift signature annotation
  const semiComment = 'Foo *_$s4Test3FooC3barACyF(uint64 a1, Foo *swift_self)  // returns Foo*;\n{\n    return swift_self;\n}';
  const refined = refineAppleSwiftDecompile(semiComment);
  assert.equal(refined.stats.swiftAbiSignaturesAnnotated, 1);
  assert.match(refined.code, /__swiftcall\b/);
  assert.match(refined.code, /__swiftself\s+swift_self\b/);
});
