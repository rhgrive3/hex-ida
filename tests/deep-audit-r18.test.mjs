import test from 'node:test';
import assert from 'node:assert/strict';
import {
  knownCallPrototype,
  knownCallSignature,
} from '../js/decompiler/call-prototypes.js';

const COMPLEX_1ARG_FUNCS = [
  'cabs', 'cabsf', 'cabsl',
  'carg', 'cargf', 'cargl',
  'creal', 'crealf', 'creall',
  'cimag', 'cimagf', 'cimagl',
];

test('R18-T10-1: <complex.h> HFA functions do not emit scalar double/float paramTypes in knownCallSignature', () => {
  for (const name of COMPLEX_1ARG_FUNCS) {
    for (const decorated of [name, `_${name}`, `${name}@plt`, `imp__${name}`]) {
      const proto = knownCallPrototype(decorated);
      assert.equal(proto?.name, name);
      assert.equal(proto?.arity, 1);

      const sig = knownCallSignature(decorated);
      assert.equal(sig?.name, name);
      assert.equal(sig?.arity, 1);
      assert.equal(
        sig?.retType,
        null,
        `expected knownCallSignature(${decorated}).retType === null (do not misdeclare scalar double/float signature for _Complex HFA)`,
      );
      assert.equal(
        sig?.paramTypes,
        null,
        `expected knownCallSignature(${decorated}).paramTypes === null`,
      );
    }
  }
});

test('R18-T10-1: scalar <math.h> prototypes and signatures remain intact', () => {
  assert.deepEqual(knownCallPrototype('fabs'), {
    name: 'fabs',
    arity: 1,
    variadic: false,
    confidence: 1,
  });
  assert.deepEqual(knownCallSignature('fabs'), {
    name: 'fabs',
    arity: 1,
    variadic: false,
    confidence: 1,
    retType: 'double',
    paramTypes: ['double'],
  });
  assert.deepEqual(knownCallSignature('_fabsf@plt'), {
    name: 'fabsf',
    arity: 1,
    variadic: false,
    confidence: 1,
    retType: 'float',
    paramTypes: ['float'],
  });
  assert.deepEqual(knownCallSignature('sqrt'), {
    name: 'sqrt',
    arity: 1,
    variadic: false,
    confidence: 1,
    retType: 'double',
    paramTypes: ['double'],
  });
  assert.deepEqual(knownCallSignature('pow'), {
    name: 'pow',
    arity: 2,
    variadic: false,
    confidence: 1,
    retType: 'double',
    paramTypes: ['double', 'double'],
  });
  assert.deepEqual(knownCallSignature('fma'), {
    name: 'fma',
    arity: 3,
    variadic: false,
    confidence: 1,
    retType: 'double',
    paramTypes: ['double', 'double', 'double'],
  });
});
