import test from 'node:test';
import assert from 'node:assert/strict';

import { adaptManagedImage } from '../js/managed/adapter.js';

// R2-T7-1: populateCilImage must resolve method metadata by bodyIndex / token
// rather than raw array index, so abstract / interface / P/Invoke methods
// (bodyIndex: null) never shift subsequent function and symbol names.
test('R2-T7-1: adaptManagedImage(cil) maps methodBodies via bodyIndex and token across bodyless methods', () => {
  const cilImage = {
    corFlags: 0x00000001,
    methods: [
      { name: 'AbstractInterfaceMethod', token: 0x06000001, rid: 1, rva: 0, bodyIndex: null },
      { name: 'ConcreteMain', token: 0x06000002, rid: 2, rva: 0x2050, bodyIndex: 0 },
      { name: 'PInvokeNative', token: 0x06000003, rid: 3, rva: 0, bodyIndex: null },
      { name: 'ConcreteHelper', token: 0x06000004, rid: 4, rva: 0x2080, bodyIndex: 1 },
    ],
    methodBodies: [
      { codeOffset: 0x250, bytecode: new Uint8Array([0x2a]), token: 0x06000002, rid: 2 },
      { codeOffset: 0x280, bytecode: new Uint8Array([0x16, 0x2a]), token: 0x06000004, rid: 4 },
    ],
  };

  const adapted = adaptManagedImage(cilImage, {
    frontendId: 'cil',
    bytes: new Uint8Array([0x4d, 0x5a]),
  });

  assert.equal(adapted.functions.length, 2);
  assert.deepEqual(
    adapted.functions.map((fn) => fn.name),
    ['ConcreteMain', 'ConcreteHelper'],
  );
  assert.deepEqual(
    adapted.symbols.map((sym) => sym.name),
    ['ConcreteMain', 'ConcreteHelper'],
  );
  assert.equal(adapted.functions[0].address, 0x250n);
  assert.equal(adapted.functions[1].address, 0x280n);
});

test('R2-T7-1: adaptManagedImage(cil) resolves by token when bodyIndex is omitted and falls back when unmapped', () => {
  const tokenMapped = adaptManagedImage({
    methods: [
      { name: 'AbstractOnly', token: 0x06000001, bodyIndex: null },
      { name: 'TokenMatched', token: 0x06000002 },
    ],
    methodBodies: [
      { codeOffset: 0x100, bytecode: new Uint8Array([0x2a]), token: 0x06000002 },
    ],
  }, { frontendId: 'cil', bytes: new Uint8Array([0x4d, 0x5a]) });

  assert.equal(tokenMapped.functions.length, 1);
  assert.equal(tokenMapped.functions[0].name, 'TokenMatched');
  assert.equal(tokenMapped.symbols[0].name, 'TokenMatched');

  // If methods[0] explicitly has bodyIndex: null and no token match exists,
  // do not misattribute the abstract method name to the body.
  const unmapped = adaptManagedImage({
    methods: [
      { name: 'AbstractOnly', token: 0x06000001, bodyIndex: null },
    ],
    methodBodies: [
      { codeOffset: 0x120, bytecode: new Uint8Array([0x2a]) },
    ],
  }, { frontendId: 'cil', bytes: new Uint8Array([0x4d, 0x5a]) });

  assert.equal(unmapped.functions.length, 1);
  assert.equal(unmapped.functions[0].name, 'cil_method_0');
});

// R2-T7-2: populateJvmImage must read parseJvm()'s canonical `thisClassName`
// property (while keeping fallback to `className` for synthetic fixtures).
test('R2-T7-2: adaptManagedImage(jvm) prefixes functions, symbols, and exports with thisClassName', () => {
  const jvmImage = {
    thisClassName: 'com/example/Calculator',
    methods: [
      {
        name: 'add',
        accessFlags: 0x0001, // ACC_PUBLIC
        code: { offset: 0x80, bytecode: new Uint8Array([0x1a, 0x1b, 0x60, 0xac]) },
      },
      {
        name: 'helper',
        accessFlags: 0x0002, // ACC_PRIVATE
        code: { offset: 0x90, bytecode: new Uint8Array([0xb1]) },
      },
      {
        name: 'abstractOp',
        accessFlags: 0x0401, // ACC_PUBLIC | ACC_ABSTRACT (no code)
        code: null,
      },
    ],
  };

  const adapted = adaptManagedImage(jvmImage, {
    frontendId: 'jvm',
    bytes: new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
  });

  assert.equal(adapted.functions.length, 2);
  assert.deepEqual(
    adapted.functions.map((fn) => fn.name),
    ['com/example/Calculator.add', 'com/example/Calculator.helper'],
  );
  assert.deepEqual(
    adapted.symbols.map((sym) => sym.name),
    ['com/example/Calculator.add', 'com/example/Calculator.helper'],
  );
  assert.equal(adapted.exports.length, 1);
  assert.equal(adapted.exports[0].name, 'com/example/Calculator.add');

  // Fallback to legacy synthetic `className` remains intact when `thisClassName` is absent.
  const synthetic = adaptManagedImage({
    className: 'LegacyFixture',
    methods: [
      { name: 'run', accessFlags: 0x0001, code: { offset: 0x40, bytecode: new Uint8Array([0xb1]) } },
    ],
  }, { frontendId: 'jvm', bytes: new Uint8Array([0xca, 0xfe, 0xba, 0xbe]) });

  assert.equal(synthetic.functions[0].name, 'LegacyFixture.run');
  assert.equal(synthetic.exports[0].name, 'LegacyFixture.run');
});

test('#9993 [349]: managed metadata reports the width of declared and imported memory', () => {
  const memory = addressType => ({ addressType });
  const importMemory = addressType => ({ desc: { kind: 2, limits: { addressType } } });
  for (const [metadata, width] of [
    [{}, 32],
    [{ memories: [memory('i32')], imports: [importMemory('i32')] }, 32],
    [{ memories: [memory('i32'), memory('i64')] }, 64],
    [{ imports: [importMemory('i64')] }, 64],
    [{ imports: [{ desc: { kind: 2, addressType: 'i64' } }] }, 64],
    [{ imports: [{ desc: { kind: 1, limits: { addressType: 'i64' } } }] }, 32],
  ]) {
    const image = adaptManagedImage(metadata, { frontendId: 'wasm', fileSize: 0 });
    assert.deepEqual([image.arch, image.bits, image.platform], ['wasm' + width, width, 'wasm']);
  }
});

test('#9993 [349]: missing or non-record managed metadata is rejected', () => {
  for (const input of [null, undefined, [], 42]) {
    // The historical and current implementations give this TypeError
    // different diagnostic text; the adapter API promises rejection.
    assert.throws(() => adaptManagedImage(input, { frontendId: 'wasm', fileSize: 0 }), TypeError);
  }
});
