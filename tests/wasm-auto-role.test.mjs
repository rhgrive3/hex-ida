import test from 'node:test';
import assert from 'node:assert/strict';
import { inferRole } from '../js/role.js';
import { inferRoleWasm } from '../js/analysis/auto-role-wasm.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

function check(input) {
  const result = inferRoleWasm(input);
  assert.deepEqual(result, inferRole(input));
  return result;
}

function change(kind, name, steps = [], className = 'Hero') {
  return {
    kind,
    field: { name, plain: name, className, certain: true, type: { kind: 'int', bytes: 4 } },
    location: { base: 0, size: 4, disp: 16n, stack: false },
    store: { row: 4, address: 0x100000010n }, steps,
  };
}

test('REG-AUTO-ACCESSOR: late exact accessor wins over a same-name foreign field and metadata', () => {
  for (const [sel, kind, action] of [['setScore:', 'write', 'set'], ['score', 'read', 'get']]) {
    const owner = { sel, className: 'Hero', accessorField: { name: '_score', size: 4, offset: 16 } };
    const exact = change(kind, '_Score');
    const updates = [change(kind, '_score', [], 'Different'), change(kind, '_count'),
      change(kind, '_side'), change(kind, '_bonus'), exact, exact];
    const result = check({ name: 'score', owner, updates, verified: true });
    assert.equal(result.action, action);
    assert.equal(result.update, exact);
    const meta = check({ owner, updates: [change(kind === 'read' ? 'write' : 'read', '_score')], verified: true });
    assert.equal(meta.action, action);
    assert.equal(meta.update.__metadataAccessor, true);
    assert.equal(meta.update.field.plain, 'score');
  }
  check({ owner: { sel: 'foo:' }, updates: [change('read', 'foo')] });
  check({ owner: { sel: 'set_Énergie:' }, updates: [change('write', '_énergie')], verified: true });
});

test('REG-AUTO-STORAGE: API selection, read-only prologues, case-sensitive hints and call shapes', () => {
  const prefs = { id: 'prefs', cat: 'storage' };
  const storage = { apis: [prefs], stores: 2, verified: true };
  for (const hint of ['storeFront', 'storeValue', 'stored', 'getValue', 'load', 'SetUp', 'CFPreferencesCopyAppValue']) {
    check({ ...storage, selectors: [hint] });
  }
  assert.equal(check(storage).action, 'load');
  assert.equal(check({ ...storage, stores: 3 }).action, 'save');
  assert.equal(check({ ...storage, stores: 7, name: 'getValue' }).action, 'load');
  assert.equal(check({ ...storage, name: 'getValue', callees: ['save'] }).action, 'save');
  for (const api of [{ id: 'objc_alloc' }, { cat: 'ui' }, { cat: 'crypto' }, { cat: 'network' }]) {
    check({ apis: [api, prefs], selectors: ['save'] });
  }
  check({ comparisons: 1, conditionals: 1 });
  check({ calls: 3 });
  check({});
});

test('REG-AUTO-CLAIM: compare by action and subject, separately settle competing topics', () => {
  const fields = ['_damage', '_score', '_playerLevel', '_cost', '_healthCheck', 'lifeCycleHealth'];
  for (const field of fields) {
    const updates = [change('read-modify-write', field, [{ op: 'add', imm: 1n }])];
    const input = {
      name: 'updateDamageAndAttack', owner: { sel: 'applyDamage:', className: 'Hero' },
      selectors: ['applyDamage:', 'saveScore:'], strings: ['damage', { text: '攻撃力' }, 'メダル', 'coin'],
      callees: [{ name: 'getAttackPower' }], callers: ['saveScore', 'HealthMonitor'], updates, verified: true,
    };
    check(input);
    updates[0].field.type = { kind: 'int', bool: true, bytes: 1 };
    check({ ...input, verified: false });
    check({ ...input, updates: [{ ...updates[0], field: null }] });
  }
  const names = Array(40).fill('sub_af00');
  check({ name: 'sub_FFAA', callers: [...names, 'score'], callees: names, selectors: names, strings: names });
});

test('primary operation, clamp masks, reversed inputs, checked shift factors and computed chains', () => {
  const build = steps => ({ name: 'addCoin', updates: [change('read-modify-write', 'coins', steps)], verified: true });
  for (const op of ['add', 'sub', 'mul', 'msub', 'fmul', 'fsub', 'sdiv', 'and', 'movk', 'csel']) {
    check(build([{ op, imm: 0n }, { op: 'bic', signMaskClampPart: true }, { op: 'asr', signMaskClamp: true }]));
    check(build([{ op, imm: 3n, sourceOnLeft: false }]));
  }
  for (const imm of [0, 1n, 53n, 54, -1, 2.5, '2', null]) {
    check(build([{ op: 'lsl', imm }]));
  }
  assert.equal(check(build([{ op: 'lsl', imm: 53n }])).amount, 1n << 53n);
  assert.equal(check(build([{ op: 'lsl', imm: 54n }])).amount, null);
  const steps = ['A', 'B', 'C'].map((text, i) => ({ label: { text }, address: BigInt(i * 4), row: i }));
  const comprehension = { steps, accumulator: { reg: 'w4' } };
  check({ name: 'computeScore', comprehension, verified: true });
  check({ name: 'computeScore', verified: true, comprehension: { ...comprehension,
    formula: { distinct: 3, strength: 0.8, claimed: 4, matched: 3, texts: ['score'], hits: [{ address: 8n }] },
  } });
});

test('malformed role tables and missing engine do not silently select manual inference', () => {
  const ex = getHexEngineExports();
  assert.equal(ex.hex_auto_role(-8, 128, 1, 0, 0, 0), -1);
  const addr = ex.hex_engine_scratch_alloc(128);
  try {
    assert.equal(ex.hex_auto_role(addr, 128, 1, 0xffffffff, 1, 0), -1);
    assert.equal(ex.hex_auto_role(addr, 128, 2, 0, 20, 0), -1);
    assert.equal(ex.hex_auto_role(addr, 128, 3, 25, 0, 0), -1);
  } finally {
    ex.hex_engine_scratch_reset();
  }
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => inferRoleWasm({ name: 'increaseScore' }), { code: 'AUTO_WASM_REQUIRED' });
    assert.ok(inferRole({ name: 'increaseScore' }));
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});
