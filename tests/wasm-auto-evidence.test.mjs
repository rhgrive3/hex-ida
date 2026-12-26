import assert from 'node:assert/strict';
import test from 'node:test';
import { getWasmCallCount } from '../js/core/hex-engine-bridge.js';
import { GOALS, goalFromPreset, matchText } from '../js/goals.js';
import { presetGoalBit, presetTextGoalMasks } from '../js/rank.js';
import { collectCxxRttiGoalSeeds, prepareRttiGoals } from '../js/analysis/cxx/rtti-goal-seeder.js';
import { OBJC_RUNTIME_HELPERS } from '../js/analysis/objc-runtime-helpers.js';
import { buildHelperTable, resolveWasmHelperId } from '../js/pinpoint/verify-adapter.js';

test('RTTI batch agrees with individual goals, including duplicates, templates, lambdas and renames', () => {
  const goals = GOALS.map(g => goalFromPreset(g.id));
  const names = ['Model::PlayerScore', 'Log::ScoreScoreFlag', 'Player::Score', 'Widget<Score>',
    'Stage::Score::lambda', 'App::Coin', 'Score::Coin', 'User::Exp', 'BuyMedal',
    'UI::HealthCheck', 'Obj<HitPoints>', 'Player::スコア', 'User::BattleMoney', '$_1::Power'];
  const classes = Array.from({ length:2050 }, (_, i) => ({
    className:names[i % names.length], methods:[{ fnVa:BigInt(100 + i * 16) }],
  }));
  const cxxRtti = { classes };
  const before = getWasmCallCount('auto_rtti_scores');
  const rttiGoals = prepareRttiGoals(cxxRtti, goals, presetTextGoalMasks, presetGoalBit, matchText);
  assert.ok(rttiGoals);
  assert.ok(getWasmCallCount('auto_rtti_scores') >= before + 2);
  const check = goal => assert.deepEqual(collectCxxRttiGoalSeeds(goal, { cxxRtti, matchText, rttiGoals }),
    collectCxxRttiGoalSeeds(goal, { cxxRtti, matchText }));
  for (const goal of goals) check(goal);
  classes[0].className = 'Other::Coin';
  classes.reverse();
  for (const goal of goals) check(goal);
  goals[0].extraTerms.push('Other');
  check(goals[0]);
});

test('REG-HELPER-DECORATION: bulk lookup preserves exact helper IDs and mutable symbol addresses', () => {
  const names = [];
  for (const name of Object.keys(OBJC_RUNTIME_HELPERS)) {
    for (const prefix of ['', '_', '__', 'j__', 'imp.__imp__', 'stub.', 'imp___auth_stubs___',
      'imp___la_symbol_ptr__', 'other_', 'Ā']) {
      for (const suffix of ['', '$stub', '@plt', '$stub$stub', '_wrap']) names.push(' ' + prefix + name + suffix + ' ');
    }
  }
  while (names.length < 4100) names.push('other');
  names[4096] = '_objc_release';
  names.push(null, 9, 'a'.repeat(500), 'Ŀbjc_release');
  const addrs = BigUint64Array.from(names, (_, i) => BigInt(i));
  const symbols = {names, addrs};
  const before = getWasmCallCount('auto_helper_ids');
  function check() {
    const expected = new Map();
    names.forEach((name, i) => {
      const id = resolveWasmHelperId(name);
      if (id) expected.set(addrs[i], id);
    });
    assert.deepEqual(buildHelperTable(symbols), expected);
  }
  check();
  assert.equal(getWasmCallCount('auto_helper_ids'), before + 2);
  addrs[4096] = 0x1234n;
  check();
  names[4096] = '__objc_retain';
  check();
  assert.equal(getWasmCallCount('auto_helper_ids'), before + 4);
});

import { fingerprintFunction, fingerprintFunctions } from '../js/fingerprint/index.js';

test('REG-RECOGNITION-BATCH: exact UTF-8 component and composite hashes across chunks', () => {
  const rows = Array.from({length:2052}, (_, i) => ({
    address:BigInt(4096 + i), name:'parse' + i, size:i,
    swift:i % 3 ? {typeDescriptor:'🐝' + i} : undefined,
    objc:i % 2 ? {class:'型' + i, ivars:['foo','bar']} : undefined,
    strings:i % 11 ? [] : ['apple', 'pear'],
    normalizedBytesHash:i % 13 ? null : '0000',
  }));
  rows[0] = {address:0n};
  rows[1] = fingerprintFunction(rows[1]);
  const before = getWasmCallCount('auto_fingerprints');
  const batch = fingerprintFunctions(rows);
  assert.ok(getWasmCallCount('auto_fingerprints') >= before + 4);
  assert.equal(batch[1], rows[1]);
  for (let i = 0; i < rows.length; ++i) {
    assert.ok(Object.isFrozen(batch[i]));
    assert.deepEqual(batch[i], fingerprintFunction(rows[i]));
  }
});

test('REG-HELPER-SPARSE only native matches read addresses, including duplicates across pages', async () => {
  const {getHexEngineExports}=await import('../js/core/hex-engine-wasm.js');
  const names=Array(4098).fill('not-a-helper');
  names[0]='_objc_release';
  names[4096]='imp._objc_storeStrong$stub';
  const reads=[];
  let last=4n;
  const addrs={length:names.length,get 0(){reads.push(0);return 4n;},
    get 1(){assert.fail('read address of a non-helper');},
    get 4096(){reads.push(4096);return last;}};
  const run=()=>[...buildHelperTable({names,addrs},null,true)];
  const calls=getWasmCallCount('auto_helper_ids');
  assert.deepEqual(run(),[[4n,4]]);
  assert.equal(getWasmCallCount('auto_helper_ids'),calls+2);
  last=8n;
  assert.deepEqual(run(),[[4n,9],[8n,4]]);
  assert.equal(getWasmCallCount('auto_helper_ids'),calls+2);
  names[0]='other';
  assert.deepEqual(run(),[[8n,4]]);
  assert.deepEqual(reads,[0,4096,0,4096,4096]);
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(36);
  try {
    const packet=new Uint32Array(ex.memory.buffer,ptr,9);
    // Dictionary entry 'x' => 3, two identical matching names.
    packet.set([1,3,120,1,0,120,1,0,120]);
    assert.notEqual(ex.hex_auto_helper_ids(ptr,32,1,0x80000002),0);
    packet.set([1,3,120,1,0,120,1,0,120]);
    assert.equal(ex.hex_auto_helper_ids(ptr,36,1,0x80000002),0);
    assert.deepEqual([...packet.subarray(0,5)],[2,0,3,1,3]);
    assert.notEqual(ex.hex_auto_helper_ids(ptr,36,1,0x80002001),0);
    assert.notEqual(ex.hex_auto_helper_ids(ptr,36,1,0x80000000),0);
  } finally { ex.hex_engine_scratch_reset(); }
});
