import test from 'node:test';
import assert from 'node:assert/strict';
import {
  knownCallPrototype,
  knownCallSignature,
  callArgumentIndices,
} from '../js/decompiler/call-prototypes.js';

const COMPLEX_1ARG_FUNCS = [
  'cabs', 'cabsf', 'cabsl',
  'carg', 'cargf', 'cargl',
  'creal', 'crealf', 'creall',
  'cimag', 'cimagf', 'cimagl',
];

test('R18-T10-1: <complex.h> HFA functions are not misregistered as 1-arg scalar FP', () => {
  for (const name of COMPLEX_1ARG_FUNCS) {
    for (const decorated of [name, `_${name}`, `${name}@plt`, `imp__${name}`]) {
      assert.equal(
        knownCallPrototype(decorated),
        null,
        `expected knownCallPrototype(${decorated}) === null (2-register AAPCS64 HFA must not be truncated to 1 scalar arg)`,
      );
      assert.equal(
        knownCallSignature(decorated),
        null,
        `expected knownCallSignature(${decorated}) === null`,
      );
      assert.equal(
        callArgumentIndices({ name: decorated }),
        null,
        `expected callArgumentIndices(${decorated}) === null`,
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
  assert.deepEqual(callArgumentIndices({ name: 'fabs' }), [0]);
});
