/**
 * A typed request is matched, ranked and checked by the engine alone.
 *
 * REG-QUERY-DICTIONARY: one-column dictionaries (kinds 17 to 21).
 * REG-QUERY-RANK: options, late observations and the semantic order.
 * The explicit JavaScript mode is the oracle. It stays a separate engine and is
 * never consulted by an automatic result.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCxxRttiGoalSeeds } from '../js/analysis/cxx/rtti-goal-seeder.js';
import { compileGoal } from '../js/goalc.js';
import {
  GOALS, autoQueryGoal, matchField, matchName, matchText, numericSymbolRole,
} from '../js/goals.js';
import { createContextOnlyOwnerCheck, createPeripheralOwnerCheck } from '../js/purpose-scope.js';
import { rankCandidates, rankQueryDictionary, rankRequestSteps } from '../js/rank.js';
import { probabilityClassLabels } from '../js/analysis/auto-query.js';
import { automaticLookups } from '../js/analysis/auto-rank-lookup.js';
import { scanLexicon } from '../js/analysis/auto-rank-text.js';
import { conditionedStateChecks, increaseLeads, virtualUpdates } from '../js/analysis/auto-operation-wasm.js';
import { findConditionedStateChecks } from '../js/analysis/conditioned-state-check.js';
import { boundedVirtualUpdate } from '../js/analysis/bounded-virtual-update.js';
import { collectIncreaseCandidates } from '../js/shape-increase-candidates.js';
import { runSteps } from '../js/core/steps.js';

const NAMES = ['maxHp', '_hp', 'm_iCoinCount', 'coins', 'goldCoins', 'healthCheck', 'HealthCheck health', 'スコア',
  '現在のスコア', 'コインが足りません', 'ScoreManager', 'Score_Manager', 'Coin Bag', 'coinBag', 'coin-bag', 'CoinBags',
  'xCoin Bag', 'coin  bag', '_genericParams', '_auctionResponseGenericParam', 'downloadTaskSession', 'sessionTasks',
  'taskSessions', 'xPosition', 'positionX', 'a_b_test', 'b test', 'entries', 'entryList', 'boxes', 'class', '_time',
  'Ti,N,V_waitTime', 'restorePlayerPosition', 'loadPlayerPosition', 'savePlayerPosition', 'BillingPluginRestoreDelegate',
  'cafe\u0301Coin', 'Café', 'Straße', 'İstanbul coin', '金', '敵の数', '鍵', 'battle money', 'premium battle money',
  'afford', 'cashBack', 'noAds', 'NoAdsManager', 'removeads', '-[Player addCoin:]', '_ZN6Player7addCoinEi',
  '__ZNK6Player7getCoinEv', 'Coin::lambda::x', 'coin::update request', 'isGold', 'gold_max', 'baseGold', 'HP2ABCCount',
  'level%d', 'Lv.99', 'a', 'aAbBcCdDeFgG coin', '$coin12345678$', '<b>coin</b>', 'coin.png', 'error: coin invalid',
  'Player::add::x() : coin is invalid!', 'ammunition', '弾薬数', 'PurchaseDialog', 'ads inventory', 'CoinRepository'];
const REQUESTS = ['コインを増やす場所', 'coinCount', '_healthBar', 'max hp', '"Coin Bag"', '"ScoreManager"', '「スコア」',
  '戦闘中のお金', 'restore the saved player position', 'セーブデータから所持金を復元', 'timer', '広告を消す', 'generic params',
  'session tasks', 'x position', '弾薬', 'purchase dialog', 'coin request callback', 'entries', 'enemy spawn count', '鍵'];
const goals = [...REQUESTS.map(text => compileGoal(text).goal), ...GOALS.map(g => compileGoal('', { presetId:g.id }).goal)];
const rounded = hit => hit && { ...hit, score:Number(hit.score.toFixed(9)) };

test('REG-QUERY-DICTIONARY: every request matches texts, names, members and roles as the manual rules do', () => {
  for (const goal of goals) {
    const dictionary = rankQueryDictionary(goal);
    const lookup = automaticLookups(dictionary, [goal.id]).forGoal(autoQueryGoal(goal));
    const texts = new Map(scanLexicon(dictionary, NAMES, 2).map(hit => [hit.index, { score:hit.score, term:hit.term }]));
    const peripheral = createPeripheralOwnerCheck(goal), context = createContextOnlyOwnerCheck(goal);
    for (const [i, name] of NAMES.entries()) {
      const at = `${goal.id} "${goal.text}" / ${name}`;
      assert.deepEqual(rounded(texts.get(i) ?? null), rounded(matchText(goal, name)), 'text ' + at);
      assert.deepEqual(rounded(lookup.name(name)), rounded(matchName(goal, name)), 'name ' + at);
      assert.deepEqual(rounded(lookup.field(name)), rounded(matchField(goal, name)), 'member ' + at);
      assert.equal(lookup.symbol(name), numericSymbolRole(goal, name), 'role ' + at);
      assert.deepEqual([!!(lookup.scope(name) & 32), !!(lookup.scope(name) & 64)],
        [!!peripheral(name), !!context(name)], 'scope ' + at);
    }
  }
});

const at = 0x1000n;
function program(functions) {
  const start = va => functions.findLast(f => f.addr <= va)?.addr ?? null;
  return { callsCapped:false, regions:[{ vmAddr:at, size:0x1000n }],
    functionsReferencing:addr => functions.filter(f => f.reads === addr)
      .map(f => ({ addr:f.addr, site:f.addr + 4n, kind:'adrp' })),
    functionStartOf:start,
    functionRange:va => ({ start:start(va), end:start(va) + 0x40n }),
    calleesOf:() => [], callersOf:() => [], callCountOf:() => 0,
    statsOf:va => functions.find(f => f.addr === va)?.stats ?? { total:4, covered:true } };
}
const summary = rows => rows.map(c => [c.addr, c.name, Number(c.score.toFixed(9)), c.stars, !!c.structuralOnly,
  c.reasons.map(r => [r.code, r.points, r.detail])]);

test('REG-QUERY-RANK: a request without any preset word is ranked in the engine, fallbacks forbidden', () => {
  const functions = [
    { addr:at, name:'Hero::regenerate', reads:0x9000n, stats:{ total:9, covered:true, store:1, numeric:1, cmp:1 } },
    { addr:at + 0x40n, name:'Hud::drawManaBar', stats:{ total:9, covered:true, store:1 } },
    { addr:at + 0x80n, name:'sub_1080' },
  ];
  const { goal } = compileGoal('マナを増やす処理');
  const input = { goal, program:program(functions), strings:[{ addr:0x9000n, text:'mana_points' }],
    symbols:{ symbolCount:3, functionCount:3, addrs:functions.map(f => f.addr), names:functions.map(f => f.name),
      nameAt:va => functions.find(f => f.addr === va)?.name ?? null, isFunctionStart:() => true },
    shapes:new Map([['a', { key:'a', size:4, increases:2, identityKnown:true, offset:8, sites:[],
      increaseSites:[{ addr:at + 0x84n }] }]]),
    valueForms:[{ addr:at + 0x80n, site:at + 0x84n, points:20, detail:{ form:'clamped' } }],
    countdowns:{ rows:[{ addr:at, site:at, shared:true }] } };
  const { goal:bound, ranked } = runSteps(rankRequestSteps(input)), manual = rankCandidates(input);
  assert.deepEqual(summary(ranked.candidates), summary(manual.candidates));
  assert.deepEqual(summary(ranked.semanticCandidates), summary(manual.semanticCandidates));
  // #10241 / #10244: a 20-point value form already identifies this match.
  // The same site's weak shape must neither score twice nor hide the match.
  const matched = ranked.semanticCandidates.find(c => c.addr === at + 0x80n);
  assert.equal(matched?.score, 20);
  assert.equal(!!matched.structuralOnly, false);
  assert.equal(matched.reasons.some(r => r.code === 'increase-shape'), false);
  assert.equal(ranked.candidates[0].addr, at);
  assert.equal(matchText(goal, 'mana_points').score, matchText(bound, 'mana_points').score);
  // The timers do not belong to this request, and nobody may add them.
  assert.ok(!ranked.candidates.some(c => c.reasons.some(r => r.code === 'countdown')));
});

test('REG-QUERY-HOMONYM: names and fields distinguish hit points, impacts and persistent data', () => {
  for (const [text, presetId, yes, no] of [
    ['HP', 'hp', ['MissionHitPoint2', 'updateHitPoints', 'hit_point', 'ヒットポイント', '生命体力'],
      ['attachLifeEffect', 'renderHitPointBar', 'hitPointer', 'panel\\hp\\bar\\レイヤー', 'BatteryHealth']],
    ['ダメージ', 'damage', ['applyDamageToHitPoints', 'criticalHit', 'base_damage'],
      ['MissionHitPoint2', 'hit_points', 'cacheHit', '_hitAreaBelowScrubber', 'hitTestView', 'hitRegion']],
    ['セーブデータ', 'save', ['saveGameProgress', 'storeData', 'DataStore', 'SessionStore', 'SceneStore::saveData'],
      ['StoreScene::open', 'SceneStore', 'KeyChainStore', '+[UICKeyChainStore dataForKey:]', 'storeEnumTagSinglePayload', 'showProgressBar']],
  ]) {
    for (const { goal } of [compileGoal(text), compileGoal('', { presetId })]) {
      const lookup = automaticLookups(rankQueryDictionary(goal), [goal.id]).forGoal(autoQueryGoal(goal));
      for (const label of [...yes, ...no]) {
        const where = text + ' / ' + label;
        assert.equal(!!lookup.name(label), yes.includes(label), where);
        assert.deepEqual(rounded(lookup.name(label)), rounded(matchName(goal, label)), where);
        assert.deepEqual(rounded(lookup.field(label)), rounded(matchField(goal, label)), where);
        if (no.includes(label)) assert.equal(lookup.field(label), null, where);
        if (['storeData', 'SessionStore', 'DataStore'].includes(label)) assert.ok(lookup.field(label), where);
      }
    }
  }
});

test('REG-QUERY-HOMONYM: specific labels outrank display and preference helpers in both modes', () => {
  for (const [text, ...names] of [
    ['HP', 'bombDamage', 'updateHitPoints'],
    ['ダメージ', 'DamageEffect::calculateDamage', 'Combat::calculateDamage'],
    ['セーブデータ', 'SDKUserDefaults', 'SaveEventInfo', 'Profile::saveGameProgress'],
    ['save data', 'SDKUserDefaults', 'GameState::Save'],
    ['セーブデータ', 'SDKUserDefaults', 'PlayerProfile::Save'],
  ]) {
    const functions = names.map((name, i) => ({ addr:at + BigInt(i * 64), name }));
    const input = { goal:compileGoal(text).goal, program:program(functions), strings:[],
      symbols:{ symbolCount:names.length, functionCount:names.length, addrs:functions.map(f => f.addr), names,
        nameAt:va => functions.find(f => f.addr === va)?.name ?? null, isFunctionStart:() => true } };
    const { ranked } = runSteps(rankRequestSteps(input));
    assert.deepEqual(summary(ranked.candidates), summary(rankCandidates(input).candidates));
    assert.equal(ranked.candidates[0]?.name, names.at(-1), text);
    assert.ok(ranked.candidates[0].score > ranked.candidates[1].score, text);
  }
  assert.equal(createPeripheralOwnerCheck(compileGoal('damage effects').goal)('DamageEffect'), false);
});

test('REG-QUERY-HOMONYM: keep transport records and numbered effect assets as weaker clues', () => {
  const owners = ['DamageLabel', 'DamageRequest', 'DamageCalculator'];
  const classOwners = new Map(owners.map((name, i) => [at + BigInt(i * 64), name]));
  const strings = ['hit_eff%d', 'event/damage/icon.png', 'base_damage', 'damage %d']
    .map((text, i) => ({ addr:0x9000n + BigInt(i * 64), text }));
  const input = { goal:compileGoal('ダメージ').goal, classOwners, strings };
  for (const result of [rankCandidates(input), runSteps(rankRequestSteps(input)).ranked]) {
    assert.equal(result.candidates[0].classOwner, 'DamageCalculator');
    assert.ok(result.candidates[0].score > result.candidates[1].score);
    assert.equal(result.candidates.length, owners.length);
    const scores = new Map(result.matchedStrings.map(s => [s.text, s.effectiveScore]));
    assert.ok(scores.get('damage %d') > scores.get('base_damage'));
    assert.ok(scores.get('base_damage') > scores.get('hit_eff%d'));
    assert.ok(scores.get('base_damage') > scores.get('event/damage/icon.png'));
  }
  assert.equal(createPeripheralOwnerCheck(compileGoal('damage request').goal)('DamageRequest'), false);
});

test('REG-QUERY-NOISE: diagnostics and malformed short labels are not health or damage', () => {
  for (const [text, noise, wanted] of [
    ['レベル', ['exp master', 'e exp master', 'BN_mod_exp_mont_consttime', 'crypto_exp', 'crypto::exp',
      'TLS encryption level', 'RSA_LEVEL'], ['exp','playerLevel','experience','level up', 'crypto_exp player level']],
    ['HP', ['Hp!v', 'GPR:HP`', 'ykʬHp', '$WHpPr[ZP#VHLE 1m =$'], ['HP', 'HP: %d', '残りHP', 'MaxHP', 'HP|MP', 'HP|%d', 'HP~100', 'HP^2', '$ HP + 3 $']],
    ['ダメージ', ['damaged LZ stream', 'sslv3 rollback attack', 'hitOrMissLogged',
      'LayerAttackMenu', 'hitType_HIT', 'Number of redirects hit maximum amount'], ['criticalHit', 'EnemyDamaged', 'hitEnemy', 'base_damage']],
  ]) {
    const { goal } = compileGoal(text);
    const lookup = automaticLookups(rankQueryDictionary(goal), [goal.id]).forGoal(autoQueryGoal(goal));
    for (const label of [...noise, ...wanted]) {
      assert.equal(!!lookup.text(label), wanted.includes(label), label);
      assert.equal(!!matchText(goal, label), wanted.includes(label), label);
    }
  }
});

test('REG-SAVE-DATA: saving an image or downloading a script is not game progress', () => {
  for (const text of ['セーブデータ', 'セーブ', 'save data']) {
    const { goal } = compileGoal(text);
    const lookup = automaticLookups(rankQueryDictionary(goal), [goal.id]).forGoal(autoQueryGoal(goal));
    for (const label of ['save location for downloading the JS file', 'forcing save of an unhandled chunk',
      'saveOperationIntoBuffer', 'saveRecentParametersWithNotificationRequest', 'saveNoticeInfos', 'ImageCache::saveData',
      '^control_progress_move', 'progress_%02d_%02d', 'bad write retry', 'write to log', 'write_to_console', 'GameStateXSave', 'overwriteData', 'OverwriteFile', 'overwritePreferences']) {
      assert.equal(matchText(goal, label), null, text + ' / ' + label);
      assert.equal(lookup.text(label), null, text + ' / ' + label);
    }
    for (const label of ['saveGame', 'save_data', 'saveProgress', 'writePreferences', 'writeToDisk', 'write to disk',
      'write_to_disk', 'write-to-disk', 'GameState.Save', 'GameState:Save', 'PlayerProfile/Save', 'Player::saveData', 'セーブデータ']) {
      assert.ok(lookup.text(label), label);
      assert.ok(matchText(goal, label), label);
    }
  }
});

test('REG-DROP-CLASS-LABELS: optional suggestions do not require WebAssembly for a manual result', async () => {
  const saved = globalThis.WebAssembly;
  try {
    globalThis.WebAssembly = undefined;
    assert.deepEqual(await probabilityClassLabels([{ className:'CoinProbInfo' }], () => false), []);
  } finally {
    globalThis.WebAssembly = saved;
  }
});

test('REG-QUERY-COMPOUND: drop probability requires both concepts across scripts and identifier boundaries', () => {
  const yes = ['item drop rates', 'ItemDropRates', 'LootChances', 'itemDropRate', 'loot_chance', 'dropItemChance', 'lootOdds', 'item_drop_probability',
    'ドロップの確率', 'ドロップ抽選率', 'アイテムドロップ率', 'packetDropRate and itemDropRate', 'フレームドロップ率・アイテムドロップ率'];
  const no = ['itemDropCount', 'packetDropRates', 'sampleRates', 'droppedFrames', 'drop', 'sampleRate', 'probability', 'backdropRate', 'packetDropRate',
    'Network::packetDropItemProbability', 'Packet::DropRate', 'Frame::DropRate', 'Network::Metrics::DropRate', 'Video::DropRate',
    'パケットドロップ率', 'フレームドロップ率', 'frameDropRate', '抽選確率', 'ドロップフレーム率'];
  const labels = [...no, ...yes];
  const strings = labels.map((text, i) => ({ addr:0x9000n + BigInt(i * 64), text }));
  for (const text of ['ドロップ率', 'ドロップの確率を調べる', 'ﾄﾞﾛｯﾌﾟ　率', 'ドロップ率'.normalize('NFD'),
    'アイテムのドロップ率', 'drop rate', 'loot_chance', 'item drop rate', 'loot-drop rate', 'ＤＲＯＰ ＲＡＴＥ',
    'drop rate?', 'what is the drop rate?', 'what are the drop rates?', 'find the drop rate', 'item drop rates', 'ドロップ率を教えて', 'レアアイテムのドロップ率']) {
    const query = compileGoal(text);
    assert.equal(query.text, text);
    assert.equal(query.goal.dropProbability, true, text);
    assert.ok(query.entity.terms.includes('dropRate'));
    assert.ok(query.entity.terms.every(term => !no.includes(term)));
    const input = { goal:query.goal, strings, program:program([]) };
    const { ranked, goal } = runSteps(rankRequestSteps(input));
    const hits = result => result.matchedStrings.map(row => row.text).sort();
    assert.deepEqual(hits(ranked), [...yes].sort(), text);
    assert.deepEqual(hits(rankCandidates(input)), hits(ranked), text);
    const lookup = automaticLookups(rankQueryDictionary(query.goal), [goal.id]).forGoal(autoQueryGoal(query.goal));
    for (const label of no) {
      assert.equal(matchField(query.goal, label), null, text + ' / ' + label);
      assert.equal(lookup.field(label), null, text + ' / ' + label);
    }
    for (const label of ['ItemDropRates', 'LootChances', 'dropRate']) {
      assert.ok(matchField(query.goal, label), label);
      assert.deepEqual(rounded(lookup.field(label)), rounded(matchField(query.goal, label)));
    }
  }
  for (const text of ['dropRate', 'lootChance', 'itemDropRate', 'drop_item_chance']) {
    const { goal } = compileGoal(text);
    const lookup = automaticLookups(rankQueryDictionary(goal), [goal.id]).forGoal(autoQueryGoal(goal));
    const exact = matchField(goal, '_' + text);
    assert.equal(exact?.exactTier, 'spelling', text);
    assert.equal(exact.score, 1); // both matchers cap field scores at one
    assert.equal(exact.literal, true);
    assert.deepEqual(lookup.field('_' + text), exact);
    assert.equal(lookup.field('itemDropCount'), null);
    assert.equal(lookup.field('dropItemCount'), null);
  }
  for (const text of ['packet drop rate', 'フレームドロップ率']) assert.ok(!compileGoal(text).goal.dropProbability);
  const { goal } = compileGoal('「ドロップ率」');
  assert.ok(!goal.dropProbability);
  assert.equal(matchText(goal, 'lootChance'), null);
  assert.ok(matchText(goal, 'ドロップ率'));
});

test('REG-QUERY-COMPOUND: RTTI token scoring cannot reintroduce partial or excluded drop labels', () => {
  const goal = compileGoal('drop rate').goal;
  const classes = ['SampleRate', 'PacketDropRate', 'ItemDropRate', 'LootChance'].map((className, i) =>
    ({ className, methods:[{ addr:at + BigInt(i * 64) }] }));
  const opts = { cxxRtti:{ classes }, matchText };
  const bound = runSteps(rankRequestSteps({ goal, strings:[], program:program([]) })).goal;
  for (const autoWasm of [false, true]) {
    const seeds = collectCxxRttiGoalSeeds(autoWasm ? bound : goal, { ...opts, autoWasm });
    assert.deepEqual(seeds.map(seed => seed.className).sort(), ['ItemDropRate', 'LootChance']);
  }
});

test('REG-QUERY-LABEL-LIFE: the matched label is the label, in names with other letters too', () => {
  const names = ['Player::現在のスコア', 'Café::ScoreManager::load', 'Äpfel::ScoreManager', 'ScoreManager::load'];
  for (const [text, label] of [['「スコア」', 'スコア'], ['"ScoreManager"', 'ScoreManager']]) {
    const dictionary = rankQueryDictionary(compileGoal(text).goal);
    for (const mode of [1, 3, 4, 10, 15]) {
      const hits = [...scanLexicon(dictionary, names, mode)].filter(hit => hit.term);
      for (const { term } of hits) assert.equal(term.toLowerCase().replace(/[^\p{L}]/gu, ''), label.toLowerCase(), `${text} in mode ${mode}`);
    }
  }
});

test('REG-QUERY-TERMS-LIMIT: a long description is answered with its strongest words, and says so', () => {
  const words = Array.from({ length:260 }, (_, i) => 'q' + String.fromCharCode(97 + i % 26, 97 + (i / 26 | 0), 122) + 'word');
  const { goal } = compileGoal(words.join(' '));
  assert.ok(goal.extraTerms.length > 192, String(goal.extraTerms.length));
  const kept = goal.extraTerms.reduce((a, b) => (b.weight || 1) > (a.weight || 1) ? b : a).word;
  const { ranked } = runSteps(rankRequestSteps({ goal, strings:[], program:program([{ addr:at, name:kept }]),
    symbols:{ symbolCount:1, functionCount:1, addrs:[at], names:[kept], nameAt:va => va === at ? kept : null, isFunctionStart:() => true } }));
  assert.equal(ranked.candidates[0]?.addr, at);
  assert.ok(ranked.notes.includes('query-terms-capped'));
});

test('REG-QUERY-RANK: many growing fields stay one optional supplement', () => {
  const shapes = new Map(Array.from({ length:60000 }, (_, i) => [i, { key:i, size:4, increases:1, identityKnown:true, offset:i * 4,
    increaseSites:[{ addr:at + BigInt(i % 0x100 * 4) }] }]));
  assert.ok(increaseLeads(shapes, program([{ addr:at, name:null }])).limited);
});

test('REG-VALUE-FORM-SEEDS: 60 value forms without a text leave the callers of a matching text their evidence', () => {
  const count = 63, functions = Array.from({ length:count }, (_, i) => ({ addr:at + BigInt(i * 0x40), name:null }));
  const [caller, texted, bare] = functions.map(f => f.addr);
  functions[1].reads = 0x9000n;
  const input = { goal:compileGoal('スコア').goal, strings:[{ addr:0x9000n, text:'score' }],
    program:{ ...program(functions), callersOf:a => a === texted || a === bare ? [{ addr:caller, site:caller + 4n }] : [] },
    symbols:{ symbolCount:0, functionCount:count, addrs:[], names:[], nameAt:() => null, isFunctionStart:() => true },
    valueForms:functions.slice(3).map(f => ({ addr:f.addr, site:f.addr + 4n, points:47, detail:{ form:'clamped' } })) };
  const manual = rankCandidates({ ...input, limit:count }), { ranked } = runSteps(rankRequestSteps({ ...input, limit:count }));
  const called = list => list.candidates.find(c => c.addr === caller)?.reasons.map(r => r.code);
  assert.ok(called(manual)?.includes('calls-match'));
  assert.deepEqual(called(ranked), called(manual));
  assert.deepEqual(summary(ranked.candidates), summary(manual.candidates));
});

test('REG-QUERY-RANK: without the engine a request fails with a reason instead of being ranked in JavaScript', () => {
  const before = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  try {
    assert.throws(() => runSteps(rankRequestSteps({ goal:compileGoal('coin').goal, strings:[{ addr:1n, text:'coin' }], symbols:null })),
      { code:'AUTO_WASM_REQUIRED' });
  } finally { if (before === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = before; }
});

// Deterministic single-word changes: registers, immediates and opcodes.
function* mutations(words, rounds) {
  yield words;
  let seed = 0x2545f491;
  const next = () => (seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) ^ seed << 7) >>> 0;
  for (let i = 0; i < rounds; ++i) {
    const out = words.slice();
    out[next() % out.length] = i % 3 ? out[next() % out.length] : (out[next() % out.length] ^ 1 << next() % 32) >>> 0;
    if (i % 2) out[next() % out.length] ^= 1 << next() % 32;
    yield out;
  }
}
const wordsOf = hex => { const b = Buffer.from(hex, 'hex'); return Uint32Array.from({ length:b.length / 4 }, (_, i) => b.readUInt32LE(i * 4)); };
const bytesOf = words => new Uint8Array(words.buffer, words.byteOffset, words.byteLength);

test('REG-QUERY-RANK: a virtual getter, an addition and a setter are recognised as in the manual mode', () => {
  const source = wordsOf('098f44f82a3540f9e00318aa40013fd60b0340f96c4140f90100194be00318aa80013fd60d0340f9ae3540f9e00318aac0013fd6c0035fd6');
  const variants = [...mutations(source, 4000)], window = { start:0x100n, end:0x100n + BigInt(source.byteLength) };
  const manual = variants.map(words => boundedVirtualUpdate({ bytes:bytesOf(words), textVa:0x100n, start:0x100n, windowEnd:window.end }));
  const all = new Uint32Array(source.length * variants.length);
  variants.forEach((words, i) => all.set(words, i * source.length));
  const windows = variants.map((_, i) => ({ start:BigInt(i * source.byteLength), end:BigInt((i + 1) * source.byteLength) }));
  assert.deepEqual(virtualUpdates({ bytes:bytesOf(all), textVa:0n }, windows), manual);
  assert.equal(manual[0], true);
  assert.ok(manual.some(hit => !hit));
  assert.deepEqual(virtualUpdates({ bytes:bytesOf(source), textVa:0x100n }, [{ start:0x100n, end:0x110n }]), [false]);
});

test('REG-QUERY-RANK: a check of the state a labelled setter writes is found as in the manual mode', () => {
  const source = wordsOf('fd7bbfa9f70300aa9900009039330291e10319aa1c000094021c0011fb820b91e0031baa12000094fd7bc1a8c0035fd6fd7bbca9f80302aa09800b91e91300f9f61340f9e00316aae10318aa0b000094a0000034f91340f9e00319aae10318aa03000094fd7bc4a8c0035fd6084c218b020d00f9c0035fd6094c218b200d40f9c0035fd6400180d2c0035fd6');
  const textVa = 0x200000n, check = textVa + 0x30n, writer = textVa + 0x6cn;
  const starts = [textVa, check, writer, textVa + 0x78n, textVa + 0x84n, textVa + 0x8cn];
  const end = a => starts[starts.indexOf(a) + 1];
  const candidates = [{ addr:textVa, reasons:[{ code:'string-ref', points:9,
    detail:{ site:textVa + 0xcn, addr:0x21008cn, text:'actor_cooldown' } }] }];
  const calls = { callersOf:a => a === writer ? [{ addr:check, kind:'direct', site:check + 0x30n }] : [],
    functionRange:addr => ({ start:addr, end:end(addr) ?? null }) };
  let found = 0;
  for (const words of mutations(source, 6000)) {
    const bytes = bytesOf(words);
    const manual = findConditionedStateChecks({ bytes, textVa, windowFor:end, program:calls, candidates });
    const engine = conditionedStateChecks({ code:{ bytes, textVa }, program:calls, candidates,
      windows:rows => rows.map(({ addr }) => end(addr) ?? null) });
    assert.deepEqual(engine, manual, Buffer.from(bytes).toString('hex'));
    found += manual.length;
  }
  assert.ok(found > 500 && found < 6000, `${found} of 6,001 variants keep the check`);
});

test('REG-QUERY-RANK: increasing shapes are sampled in the order of the manual mode', () => {
  const shapes = new Map(Array.from({ length:30 }, (_, i) => {
    const key = 's' + String(i).padStart(2, '0');
    return [key, { key, size:[1, 2, 4, 8, 16][i % 5], increases:i % 4, offset:i, identityKnown:i % 3 === 0,
      increaseSites:Array.from({ length:i % 7 }, (_, j) => ({ addr:at + BigInt(0x40 * i + 4 * (j % 3)) })), increaseSitesCapped:i === 21 }];
  }));
  const functions = Array.from({ length:30 }, (_, i) => ({ addr:at + BigInt(0x40 * i) }));
  const manual = collectIncreaseCandidates(shapes, program(functions));
  const { candidates, limited } = increaseLeads(shapes, program(functions));
  assert.deepEqual(candidates, manual.candidates);
  assert.equal(limited, manual.limited);
  assert.ok(candidates.length > 4);
});
