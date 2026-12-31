// REG-CXX-TEMPLATE-RETURN: truth is `llvm-cxxfilt` on the same symbols, with the
// return type left out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cxxAbiFunctionIdentity, demangleCxx, readableName, shortName } from '../js/rtti.js';

test('a template function does not show its return type as a parameter', () => {
  assert.equal(demangleCxx('_ZNK1A3fooIiEEvi'), 'A::foo<int>(int) const');
  assert.equal(readableName('_Z3addIiEiii'), 'add<int>(int, int)');
  assert.equal(readableName('_Z3addIiET_S0_S0_'), 'add<int>(int, int)');
  assert.equal(cxxAbiFunctionIdentity('_ZN1A3fooIiEEvi').method, 'foo<int>');
});

test('members of a class template and template constructors keep every parameter', () => {
  assert.equal(demangleCxx('_ZN1VIiE4pushEi'), 'V<int>::push(int)');
  assert.equal(demangleCxx('_ZN1VIiEC1Ei'), 'V<int>::V(int)');
  assert.equal(demangleCxx('_ZN1AC1IiEEi'), 'A::A<int>(int)');
  assert.equal(demangleCxx('_ZN1A1fEP1BIiEi'), 'A::f(B<int> *, int)');
});

test('names the bounded reader cannot decode come from the engine', () => {
  const name = '_ZNSt3_V28__rotateIPPN4llvm8ConstantEEET_S5_S5_S5_St26random_access_iterator_tag';
  assert.equal(demangleCxx(name), null);
  assert.match(readableName(name), /^std::_V2::__rotate</);
  assert.equal(shortName(name), 'std::_V2::__rotate');
  assert.equal(readableName('_Zgarbage'), '_Zgarbage');
});
