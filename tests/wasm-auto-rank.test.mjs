import test from 'node:test';
import assert from 'node:assert/strict';
import { GOALS, goalFromPreset, matchText, normalizeIdentifierBoundaries } from '../js/goals.js';
import { presetGoalBit, presetTextGoalMasks, prepareRankContext, rankCandidates } from '../js/rank.js';
import { compilePresetRules, rankNameBatch, rankCandidateBatch } from '../js/analysis/rank-wasm.js';
import { getHexEngineExports, resetHexEngineForTest } from '../js/core/hex-engine-wasm.js';
import { getFallbackCount, getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';

function mode(engine, fn) {
  const before = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = engine;
    return fn();
  } finally {
    if (before === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = before;
  }
}

// One witness for every preset, plus the nonliteral and boundary rules.
// Expected masks come directly from the original RegExps, independently
// of the restricted WASM compiler.
const words = [
  'HP', 'HealthCheck', 'Attack', 'Defence', 'Defense', 'Armor', 'Armour', 'Damage', 'Coin',
  'Gem', 'Gems', 'Reward', 'Gacha', 'InApp', 'In-App', 'In__App', 'In\tApp', 'Subscribe',
  'SignIn', 'Sign_In', 'UserId', 'Remove__Ads', 'no\t -ad', 'Ad-Free', 'Banner_Ad', 'SaveData',
  'Save_Data', 'http://', 'https://', '/api/', '/v9/', 'Score', 'Medal', 'Medals', 'Medal_Balance',
  'Exp', 'LevelUp', 'Level_up', 'Stamina', 'Item_Id', 'Integrity', 'RootCheck', 'friday', 'frida',
  'MoveSpeed', 'Velocity', 'CoolDown', 'CD', 'License', 'Licence', 'Key', 'Serial', 'Record',
  'X1', 'subtotal', 'hidden', 'ordinary', 'Map', 'HTTPResponse', 'word\0Score',
];

test('REG-RANK-MASK: all preset masks agree with raw and normalized JS, including boundary-only filtering', () => {
  const texts = words.flatMap(w => [w, w.toUpperCase(), 'get' + w, '_' + w + '_', 'x' + w + '2', 'x ' + w + ' y']);
  const norms = texts.map(normalizeIdentifierBoundaries);
  const calls = getWasmCallCount('auto_match_goals');
  for (const boundaryOnly of [false, true]) {
    const masks = mode('auto', () => presetTextGoalMasks(texts, boundaryOnly));
    assert.equal(masks.length, texts.length);
    for (const [i, g] of GOALS.entries()) {
      const goal = goalFromPreset(g.id);
      const bit = presetGoalBit(goal);
      assert.equal(bit, 1 << i);
      const rules = g.strong.concat(g.weak);
      let hits = 0;
      for (let j = 0; j < texts.length; j++) {
        const expected = rules.some(re => re.test(texts[j]) ||
          ((!boundaryOnly || /\\[bB]|[\^$]|\[\^/.test(re.source)) && re.test(norms[j])));
        assert.equal(!!(masks[j] & bit), expected, g.id + ' / ' + texts[j]);
        if (!boundaryOnly && matchText(goal, texts[j])) assert.ok(masks[j] & bit);
        if (expected) hits++;
      }
      assert.ok(hits > 0, g.id);
      assert.equal(presetGoalBit({ ...goal, extraTerms:[{ word:'custom' }] }), 0);
      assert.equal(presetGoalBit({ ...goal, strong:[/custom/i] }), 0);
    }
  }
  assert.equal(getWasmCallCount('auto_match_goals'), calls + 2);
  assert.equal(compilePresetRules([{ source:'^abc.{2}$', mask:1 }]), null);
});

function rankAll(input) {
  const sharedContext = prepareRankContext(input);
  return GOALS.map(g => rankCandidates({ ...input, sharedContext, goal:goalFromPreset(g.id), limit:100 }));
}

test('REG-RANK-MASK: batch selection preserves names, evidence, aliases, Unicode, vendor weights and full-width addresses', () => {
  const names = [
    '__ZN6Player7addCoinEi', '__ZNK6Player7getCoinEv', '-[ScoreController setScore:]',
    'addGem', 'increaseScore', 'setScore', '__exp', 'Score_画面', 'setItemId', 'setCount',
    'Score', 'addCoin', 'setRank', 'getRank', 'addRank', 'updateHP', 'playSound',
    'Score_🐝', 'Score_\uE001x', 'readMedalCount', 'notifyPowerState', 'addXP',
    'readPlayerLevel', 'HPView', '__ZN3std5ScoreEv', 'getEXP', 'load_Inventory',
    'aA'.repeat(2000) + 'Score', 'x'.repeat(4097) + 'Coin',
  ];
  const base = 0xfedcba9876540000n;
  const addrs = names.map((_, i) => base + BigInt(i));
  const symbols = {
    addrs, names, symbolCount:names.length, functionCount:names.length,
    functionStartAt:a => a === base + 1n ? base : a,
    nameAt:a => names[Number(a - base)], renames:new Map([[base + 31n, 'setScore']]),
  };
  const strings = words.concat(['得点', 'スコア', '体力', 'HealthCheck', 'EXP', 'Score', 'Scores', 'score.png'])
    .map((text, i) => ({ text, addr:base + 50n + BigInt(i) }));
  const classOwners = new Map([
    [base, { primaryOwner:'PlayerWallet' }],
    [base + 6n, { primaryOwner:'App::Scores', sharedOwners:['PlayerInventory'] }],
    [base + 16n, { primaryOwner:'GameMedal' }],
  ]);
  const program = {
    functionsReferencing:a => [{ addr:addrs[Number(a % 12n)], site:a }],
    functionRange:addr => ({ start:addr, end:addr + 4n }),
    calleesOf:() => [], callersOf:() => [], callCountOf:() => 5,
    statsOf:() => ({ total:6, numeric:1, store:1, cmp:1, covered:true }),
  };
  const input = { strings, symbols, classOwners, program };
  const domains = ['auto_rank_names', 'auto_rank_candidates', 'auto_match_goals'];
  const calls = domains.map(getWasmCallCount);
  const reference = mode('js', () => rankAll(input));
  assert.deepEqual(domains.map(getWasmCallCount), calls);
  const actual = mode('auto', () => rankAll(input));
  assert.deepEqual(actual, reference);
  assert.ok(actual.some(r => r.candidates.some(c => c.addr === base)));
  domains.forEach((d, i) => assert.ok(getWasmCallCount(d) > calls[i], d));
});

test('large batches, unknown text, unsupported addresses and malformed spans never truncate valid rank rows', () => {
  const texts = new Array(8193).fill('unrelated');
  texts[0] = 'addCoin';
  texts[1] = 'a'.repeat(4096);
  texts[2] = 'a'.repeat(4097);
  texts[3] = '経験値';
  texts[4] = null;
  texts[8192] = 'readPlayerScore';
  const before = getWasmCallCount('auto_match_goals');
  const masks = mode('wasm', () => presetTextGoalMasks(texts));
  assert.equal(getWasmCallCount('auto_match_goals'), before + 2);
  assert.ok(masks[0] & presetGoalBit(goalFromPreset('money')));
  assert.equal(masks[1], 0);
  assert.deepEqual([...masks.slice(2, 5)], [0xffffffff, 0xffffffff, 0xffffffff]);
  assert.ok(masks[8192] & presetGoalBit(goalFromPreset('score')));
  assert.equal(mode('js', () => presetTextGoalMasks(texts)), null);
  assert.equal(rankCandidateBatch([{addr:1n << 64n, score:1}, {addr:1n, score:2}]), null);
  assert.equal(rankNameBatch([{a:-1n, name:'setScore'}], true), null);
  const ex = mode('wasm', () => getHexEngineExports());
  const ptr = ex.hex_engine_scratch_alloc(128);
  try {
    assert.ok(ptr);
    assert.notEqual(ex.hex_auto_match_goals(ptr, 48, 513, 1, 0), 0);
    assert.notEqual(ex.hex_auto_match_goals(ptr, 47, 1, 1, 0), 0);
    assert.notEqual(ex.hex_auto_rank_names(ptr, 80, 4, 1), 0);
    assert.notEqual(ex.hex_auto_rank_candidates(ptr, 32, 2, 0), 0);
    assert.notEqual(ex.hex_auto_rank_candidates(ptr + 1, 24, 1, 0), 0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('unavailable engine records fallback, preserving the JS ranking', () => {
  const prior = globalThis.__HEX_ENGINE_WASM_MODULE__;
  const input = { strings:[{ addr:1n, text:'Score' }, { addr:2n, text:'HP' }] };
  const expected = mode('js', () => rankAll(input));
  const before = getFallbackCount('auto_match_goals:unavailable');
  try {
    resetHexEngineForTest();
    globalThis.__HEX_ENGINE_WASM_MODULE__ = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
    assert.deepEqual(mode('auto', () => rankAll(input)), expected);
    assert.ok(getFallbackCount('auto_match_goals:unavailable') > before);
  } finally {
    if (prior === undefined) delete globalThis.__HEX_ENGINE_WASM_MODULE__;
    else globalThis.__HEX_ENGINE_WASM_MODULE__ = prior;
    resetHexEngineForTest();
  }
});

test('REG-RANK-MUTABLE: original query references cannot hide changed terms behind a stale mask', () => {
  const goal = goalFromPreset('score');
  const strings = [{ text:'newRankingLabelTermXYZ', addr:2n }, { text:'appMetricMarkerXYZ', addr:1n }];
  const sharedContext = prepareRankContext({strings});
  const prior = goal.strong[0], length = goal.strong.length;
  const bit = presetGoalBit(goal);
  assert.ok(bit);
  try {
    goal.strong[0] = /appMetricMarkerXYZ/i;
    assert.equal(presetGoalBit(goal), 0);
    const changed = rankCandidates({ goal, strings, sharedContext });
    assert.ok(changed.matchedStrings.some(row => row.addr === 1n));
    goal.strong.push(/newRankingLabelTermXYZ/i);
    const actual = rankCandidates({ goal, strings, sharedContext });
    assert.deepEqual(actual, rankCandidates({ goal, strings }));
    assert.equal(actual.matchedStrings.length, 2);
  } finally {
    goal.strong[0] = prior;
    goal.strong.length = length;
  }
  assert.equal(presetGoalBit(goal), bit);
});

test('REG-RANK-ADDRESS: coincident scores retain exact integer ordering and stable string ties', () => {
  const rows = [
    { addr:0xffffffffffffffffn, score:1 },
    { addr:0xfffffffffffffffen, score:1 },
    { addr:0xffffffffffffffffn, score:1 },
    { addr:0n, score:-1 },
  ];
  const ordered = mode('wasm', () => rankCandidateBatch(rows));
  for (const [i, index] of [1, 0, 2, 3].entries()) assert.equal(ordered[i], rows[index]);
  assert.equal(rankCandidateBatch([{ ...rows[0], score:'1' }, rows[1]]), null);
  assert.equal(rankCandidateBatch([{ ...rows[0], addr:0.5 }, rows[1]]), null);
  assert.equal(rankCandidateBatch([{ ...rows[0], addr:1n << 64n }, rows[1]]), null);
  assert.equal(rankCandidateBatch([{ ...rows[0], score:NaN }, rows[1]]), null);
});

test('a rejected scratch request never runs user code, a trapped batch retires the engine', () => mode('wasm', () => {
  const name = 'hex_auto_match_goals';
  const ex = getHexEngineExports();
  assert.ok(ex?.hex_auto_match_goals);
  let count = 0;
  assert.equal(runAutoBatch('auto_rank_test', name, 1.2, () => ++count), null);
  assert.equal(runAutoBatch('auto_rank_test', name, 2 ** 32 + 1, () => ++count), null);
  assert.equal(count, 0);
  const before = getFallbackCount('auto_rank_test:exception');
  assert.equal(runAutoBatch('auto_rank_test', name, 128, () => { throw new WebAssembly.RuntimeError('test trap'); }), null);
  assert.equal(getFallbackCount('auto_rank_test:exception'), before + 1);
  const replacement = getHexEngineExports();
  assert.ok(replacement && replacement !== ex);
  assert.ok(presetTextGoalMasks(['Score'])[0]);
}));
