// Issue #8910 regression: a throwing or malformed callerSaved() provider
// hook must never be laundered into a complete empty-clobber result.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ABIPlugin, registerABIPlugin, abiPlugin } from '../js/targets/abi/registry.js';
import { AAPCS64_ABI } from '../js/targets/abi/aapcs64-core.js';
import { semanticAbiAdapter } from '../js/analysis/semantic-function-base.js';

function brokenPlugin(id, callerSaved, classifyCallReturn = AAPCS64_ABI.classifyCallReturn) {
  return registerABIPlugin(new ABIPlugin({
    id,
    semanticVersion: '1',
    semanticIdentity: `${id}@1`,
    architectureId: 'arm64',
    platformPredicate: () => true,
    callingConventions: () => [id],
    classifyArguments: AAPCS64_ABI.classifyArguments,
    classifyCallReturn,
    classifyFunctionReturn: AAPCS64_ABI.classifyFunctionReturn,
    classifyEntryRegister: AAPCS64_ABI.classifyEntryRegister,
    callerSaved,
    calleeSaved: AAPCS64_ABI.calleeSaved,
    stackRules: AAPCS64_ABI.stackRules,
    unwindRules: AAPCS64_ABI.unwindRules,
    defaultUnknownCallEffects: () => Object.freeze({
      registerEffects: 'unknown', memoryEffects: 'unknown', mayThrow: true,
    }),
  }));
}

function classify(adapter) {
  return adapter.classifyCall({
    call: {
      target: '0x1000',
      callPrototype: { returnType: 'void', returnsValue: false, parameters: [] },
    },
  });
}

test('#8910 throwing callerSaved fails closed instead of complete', () => {
  const adapter = semanticAbiAdapter(
    brokenPlugin('audit-8910-throw', () => { throw new Error('provider failure'); }),
    { architecture: 'arm64', platform: 'linux' },
  );
  const result = classify(adapter);
  assert.equal(result.completeness, 'partial');
  assert.equal(result.partial, true);
  assert.deepEqual(result.clobbers, []);
  assert.equal(result.clobberEvidence, 'unavailable');
  assert.throws(() => adapter.callerSaved(), /abi-callerSaved-unavailable/);
});

test('#8910 malformed non-array callerSaved fails closed', () => {
  const adapter = semanticAbiAdapter(
    brokenPlugin('audit-8910-malformed', () => ({ x0: true })),
    { architecture: 'arm64', platform: 'linux' },
  );
  const result = classify(adapter);
  assert.equal(result.completeness, 'partial');
  assert.equal(result.partial, true);
  assert.deepEqual(result.clobbers, []);
});

test('#8910 malformed member callerSaved fails closed', () => {
  const adapter = semanticAbiAdapter(
    brokenPlugin('audit-8910-member', () => ['x0', 42]),
    { architecture: 'arm64', platform: 'linux' },
  );
  const result = classify(adapter);
  assert.equal(result.completeness, 'partial');
  assert.equal(result.partial, true);
});

test('#8910 canonical callerSaved still publishes proven clobbers', () => {
  const adapter = semanticAbiAdapter(AAPCS64_ABI, { architecture: 'arm64', platform: 'linux' });
  assert.ok(adapter.callerSaved().includes('x0'));
  const result = classify(adapter);
  assert.ok(result.clobbers.length > 0);
  assert.equal(result.clobberEvidence, 'abi-aapcs64');
});

test('#10091 a failed or missing return classification cannot certify a value-returning call', () => {
  const call = { target: '0x1000', callPrototype: { returnType: 'int', returnsValue: true, parameters: [] } };
  for (const [id, hook] of [
    ['missing', () => null],
    ['exception', () => { throw new Error('unavailable'); }],
  ]) {
    const plugin = brokenPlugin('audit-10091-' + id, AAPCS64_ABI.callerSaved, hook);
    const adapter = semanticAbiAdapter(plugin, { architecture: 'arm64', platform: 'linux' });
    const result = adapter.classifyCall({ call });
    assert.equal(result.partial, true, id);
    assert.equal(result.completeness, 'partial');
    assert.equal(result.returnReg, null);
    assert.deepEqual(result.returnLocations, []);
    assert.equal(result.stackArgsUnknown, true);
    if (id === 'missing') assert.equal(classify(adapter).partial, false, 'void requires no return location');
  }
  const exact = semanticAbiAdapter(abiPlugin('aapcs64'), { architecture: 'arm64', platform: 'linux' });
  assert.equal(exact.classifyCall({ call }).partial, false);
});

test('#10091 an extracted argumentRegisters method retains the adapter locations', () => {
  const adapter = semanticAbiAdapter(abiPlugin('aapcs64'), { architecture: 'arm64', platform: 'linux' });
  const { argumentRegisters } = adapter;
  const options = { functionPrototype: { parameters: [{ type: 'int', bits: 32 }] } };
  assert.deepEqual(argumentRegisters(options), ['x0']);
  assert.deepEqual(argumentRegisters(options), adapter.argumentLocations(options).map(location => location.reg));
});

test('#10091 explicit void options preserve proven SysV argument locations', () => {
  const call = { callPrototype: { parameters: [] } };
  for (const options of [{ returnsValue: false }, { returnType: 'void' }, { returnClass: 'void' }]) {
    const adapter = semanticAbiAdapter(abiPlugin('sysv-amd64'), { architecture: 'x86_64', platform: 'linux', ...options });
    const result = adapter.classifyCall({ call });
    assert.equal(result.partial, false, JSON.stringify(options));
    assert.equal(result.stackArgsUnknown, false);
    assert.deepEqual(result.stackArguments, []);
    assert.deepEqual(result.returnLocations, []);
  }
  const missing = brokenPlugin('audit-10091-override', AAPCS64_ABI.callerSaved, () => null);
  const adapter = semanticAbiAdapter(missing, { architecture: 'arm64', platform: 'linux', returnType: 'int' });
  const overridden = adapter.classifyCall({ call: { callPrototype: { parameters: [], returnType: 'void' } } });
  assert.equal(overridden.partial, true, 'an explicit value type overrides the prototype default');
});
