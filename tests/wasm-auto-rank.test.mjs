import test from 'node:test';
import assert from 'node:assert/strict';
import { GOALS, goalFromPreset, parseGoal, matchText, matchField, normalizeIdentifierBoundaries } from '../js/goals.js';
import { autoVendorBatch, vendorsOf, vendorOf, vendorConflicts } from '../js/vendors.js';
import { prepareRttiGoals, collectCxxRttiGoalSeeds } from '../js/analysis/cxx/rtti-goal-seeder.js';
import { autoPresetTextMatches, autoPresetFieldMatches, presetGoalBit, presetTextGoalMasks, prepareRankContext, rankCandidates } from '../js/rank.js';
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
  'GameState.Save', 'GameState:Save', 'PlayerProfile/Save', 'GameStateXSave', 'write to disk', 'write_to_disk', 'write-to-disk',
  'PlayerProfile::Save', 'GameState::Save', 'writeToDisk', 'writePreferences', 'overwriteData',
  'Save_Data', 'http://', 'https://', '/api/', '/v9/', 'Score', 'Medal', 'Medals', 'Medal_Balance',
  'Exp', 'LevelUp', 'Level_up', 'Stamina', 'Item_Id', 'Integrity', 'RootCheck', 'friday', 'frida',
  'MoveSpeed', 'Velocity', 'CoolDown', 'CD', 'License', 'Licence', 'Key', 'Serial', 'Record',
  'MP', 'Mana', 'Magic_Points', 'Ammo', 'Ammunition', 'Bullets', 'Extra_Life', 'Lives', 'Fuel', 'Food', 'Rations',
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
  assert.equal(compilePresetRules([{ source:'game.save', mask:1 }]), null);
  assert.equal(compilePresetRules([{ source:/\./.source, mask:1 }]), null);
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
  assert.deepEqual(mode('auto', () => rankAll({...input, autoWasm:true})), reference);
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

test('automatic vocabulary uses ordered, unblocked UTF-16 matches across all presets', () => mode('auto', () => {
  const texts = words.concat([
    'healthCheck health', 'HP_bar_HP', 'lifeCycleHolder', 'marketing ad draw', '画面・メダル',
    'ダメージ', '広告を非表示', 'ログイン認証', 'Item_Count', 'CD_AUDIO', 'Coins_増加',
    'XP_Exp', 'PlayerHPCount', 'record.png', 'checkPoint', 'drawRect', 'lowEnergy', 'レベル',
    'aAbBcCdDeFgGhp', 'HP{~$&}', '\ud800\ud900HP', 'HP_×÷', 'ÉCoin', 'ΔCoin', 'ログ_HP_アイテム',
    'Score > 30', 'healthcheck and health', 'error HP', 'Player::setHP', 'currency_locale',
    'HealthCheck'.repeat(8) + ' health', 'lastTokenResponse', 'JSONToken', 'level\nAPI',
    'a'.repeat(5000) + ' Coin', 'speed up', 'defence', 'move_speed', 'isGacha',
  ]);
  const before = getWasmCallCount('auto_rank_text');
  const labels = autoPresetTextMatches(texts), fields = autoPresetFieldMatches(texts);
  for (const {id} of GOALS) {
    const goal = goalFromPreset(id);
    for (const [i,text] of texts.entries()) {
      const wanted = matchText(goal, text);
      const actual = labels.get(id).get(i);
      assert.deepEqual(actual && { score:actual.score, term:actual.term }, wanted || undefined, id + ' text ' + i);
      const m = matchField(goal, text);
      assert.deepEqual(fields.get(id).get(i), m ? {score:m.score, term:m.term, exact:m.exact, role:m.role} : undefined, id + ' field ' + i);
    }
  }
  assert.ok(getWasmCallCount('auto_rank_text') >= before + 2);
}));

test('automatic ranking preserves duplicate string decay, graph propagation, vendor selection and full-width ties', () => {
  const base = 0xfedcba9876540000n;
  const names = ['getCoin', 'addCoins', 'CoinView', 'HealthCheck', 'setHP', 'updateHP', 'GADBannerAd',
    '__ZN6Player7addCoinEi', '-[Player setScore:]', 'drawRect', 'Score'];
  const addrs = names.map((_,i) => base + BigInt(48 * i));
  const strings = ['Coin', 'Coin', 'Coin', 'Coin balance', 'Money', 'Gold', 'HP', '体力', 'Coin.png',
    'healthCheck health', 'score', 'score'].map((text,i) => ({text,addr:base + BigInt(i+512)}));
  const symbols = {addrs, names, symbolCount:names.length, nameAt:a => names[addrs.indexOf(a)]};
  const classOwners = new Map([
    [base,{sharedOwners:['PlayerWallet','EnemyCoin']}],
    [addrs[2],{primaryOwner:'CoinView',sharedOwners:['CoinKeeper']}],
    [addrs[3],{primaryOwner:'GADBannerAd',sharedOwners:['CoinKeeper']}],
  ]);
  const program = {
    functionsReferencing(a) {return [{addr:base,site:a,sites:[a],count:1}, {addr:addrs[1],site:a}];},
    functionRange:a => ({start:a,end:a+32n}),
    calleesOf:a => [{addr:addrs[5],site:a+4n},{addr:addrs[6],site:a+8n}],
    callersOf:a => [{addr:addrs[7],site:a+12n},{addr:addrs[8],site:a+16n}],
    callCountOf:() => 4, statsOf:() => ({total:33,numeric:3,cmp:2,store:1,covered:true}),
  };
  const opts = {strings,symbols,program,classOwners};
  const domains = ['auto_rank_text','auto_rank_pick','auto_rank_score','auto_rank_reasons'];
  const before = domains.map(getWasmCallCount);
  const result = mode('auto', () => rankAll({...opts,autoWasm:true}));
  assert.deepEqual(result, mode('js', () => rankAll(opts)));
  domains.forEach((d,i) => assert.ok(getWasmCallCount(d)>before[i], d));
});

// REG-SCRAMBLED-LABEL: the first text is stored at 0x101eef600 of a real game
// and was reported as a text about stamina because it holds "Ap".
test('scrambled printable data is not a label, a type, address or format still is', () => mode('auto', () => {
  const scrambled = ['<k?CC:;;C:ooo@A<<=pl>;=pAlkACm;l>kBm>lCkkoCommB@pAAB:<<k@Ap:n<o', ':;<=>?@Stamina'];
  const kept = ['Stamina:Max', 'std::vector<Stamina>', 'Stamina>=Max?', 'https://a.example/?stamina=1&b=<c>;d@e:f',
    'stamina: <b>%d</b>; max=%d?', '<Stamina>=?; @max', 'Stamina=a;b:c<d>'];
  const texts = [...scrambled, ...kept], hits = autoPresetTextMatches(texts).get('stamina');
  const goal = goalFromPreset('stamina');
  for (const [i, text] of texts.entries()) {
    assert.equal(!!hits.get(i), i >= scrambled.length, text);
    assert.equal(!!matchText(goal, text), i >= scrambled.length, text + ' (manual)');
  }
}));

test('automatic vendor prefixes and RTTI method scores use native decisions', () => mode('auto', () => {
  const names = ['MABanner','MARewarded','MAThird','_TtC12VungleAdsSDK14FirstPartyData','Coin','ns::Medal',
    'std::__shared_ptr_emplace<Coin>', 'GADBannerAd','Coin::lambda','Damage','Box<Score>','Attack',
    ...Array.from({length:10},(_,i) => 'YZComponent' + i)];
  const fields = {classes:new Map(names.map(n => [n,{}]))};
  const learned = vendorsOf(fields, {autoWasm:true});
  assert.deepEqual(learned, vendorsOf(fields));
  assert.deepEqual(autoVendorBatch(names, learned), names.map(n => vendorOf(n, learned)));
  const cxxRtti = {classes:names.map((className,i) => ({className,methods:
    Array.from({length:5},(_,k) => ({fnVa:BigInt(1000*i+100*k+1000)}))})),
    byFunction:new Map([[5000n,{primaryOwner:'Other'}],[5100n,{primaryOwner:'Coin'}]])};
  const program = {functionRange:a => ({start:a,end:a+(a%1000n===200n?4n:256n)}),calleesOf:() => [1,2,3]};
  const batch = prepareRttiGoals(cxxRtti, GOALS, null, null, null, {autoWasm:true});
  for (const goal of GOALS) {
    const opts = {program,cxxRtti,matchText,vendorOf,vendorConflicts,stringsByFunc:new Map([[5100n,['icon.png']]])};
    assert.deepEqual(collectCxxRttiGoalSeeds(goal,{...opts,rttiGoals:batch}), collectCxxRttiGoalSeeds(goal,opts));
  }
}));

test('automatic rank rejects unavailable engines and invalid ABI blocks explicitly', () => {
  mode('js', () => assert.throws(() => rankAll({strings:[{addr:32n,text:'coin'}],autoWasm:true}), {code:'AUTO_WASM_REQUIRED'}));
  const ex = getHexEngineExports();
  for (const name of ['hex_auto_rank_text','hex_auto_rank_score','hex_auto_rank_pick','hex_auto_rank_vendors',
    'hex_auto_rank_reasons','hex_auto_rank_classes','hex_auto_rank_methods']) {
    assert.equal(ex[name](0, 0, 0, 0, 0, 0, 0), -1, name);
  }
});

test('automatic field rows preserve type conflicts, class context, setter metadata and normalized names', async () => {
  const {collectFieldCandidates} = await import('../js/pinpoint/candidates.js');
  const names = ['PlayerCoin','ScoreStore','HPView','GADBannerAd','Inventory','CurrencyLedger','SaveData'];
  const keys = ['_hp','m_Gold','_armour','_level','saveData','_balance','setScore','coinCount','itemId','maximumHP'];
  const classes = new Map(names.map((name,index) => [name,{
    name, ivars:keys.map((field,i) => ({
      name:field, type:{kind:['int','float','object','bool'][i%4],bytes:4}, offset:4*i,
      property:i%3 ? null : { name:i%2?'currentHP':'coin',getter:'value',setter:'setCoin:' },
    })),
    methods:['setCoin:','value','isHP','setHP:','getScore','inventory'].map((sel,i) => ({sel,addr:BigInt(512*index+8*i)})),
  }]));
  const fields = {classes,classCount:classes.size};
  const opts = {fields,map:{classes:[{name:'CurrencyLedger',category:'battle'}]}};
  const sharedContext = prepareRankContext({autoWasm:true});
  const before = getWasmCallCount('auto_rank_fields');
  for (const {id} of GOALS) {
    const goal = goalFromPreset(id, {autoWasm:true});
    rankCandidates({goal,sharedContext});
    assert.deepEqual(collectFieldCandidates(goal,opts), collectFieldCandidates(goalFromPreset(id),opts),id);
  }
  assert.equal(getWasmCallCount('auto_rank_fields'), before+GOALS.length);
});

test('automatic owner ties reorder the display only inside an executable non-overlapping window', () => mode('auto', () => {
  const start = 0x120000000n, second = start+32n, last = second+32n;
  const region = {vmAddr:start,size:128n,exec:true};
  const funcs = BigUint64Array.of(start,second,last);
  const symbols = {funcs,functionCount:3,funcEnds:new BigUint64Array(3),
    functionRegions:[{start,end:start+128n}],
    nextFunctionStart:a => funcs[funcs.indexOf(a)+1], isFunctionStart:a => funcs.includes(a)};
  const program = {symbols,regions:[region],functionRange:a => ({start:a,end:null}),
    callersOf:() => [],callCountOf:() => 0,
    statsOf:a => ({covered:true,ret:1,numeric:a===second?1:0,load:1,store:1})};
  const opts = {symbols,program,region,classOwners:new Map([[start,'InventoryLedger'],[second,'InventoryLedger']]),
    strings:[],goal:goalFromPreset('item'),limit:1};
  for (const overlap of [false,true]) {
    symbols.funcEnds[0] = overlap ? last : 0n;
    const result = rankCandidates({...opts,autoWasm:true});
    assert.deepEqual(result, mode('js', () => rankCandidates(opts)));
    assert.equal(result.candidates[0].addr,overlap?start:second);
    assert.equal(result.semanticCandidates[0].addr,start);
  }
}));

test('large automatic labels retain exact native ordering and sample the same 1200 references', () => {
  const strings = Array.from({length:1401},(_,i) => ({text:'coin '+i,addr:BigInt(i)}));
  const run = autoWasm => {
    const refs = [];
    const program = {functionsReferencing:(addr,span) => { refs.push([addr,span]); return []; }};
    const result = rankCandidates({strings,program,goal:goalFromPreset('money'),autoWasm});
    return {result,refs};
  };
  const actual = mode('auto', () => run(true));
  assert.deepEqual(actual,mode('js', () => run(false)));
  assert.equal(actual.refs.length,1200);
  assert.equal(actual.result.matchedStringsComplete,false);
});

test('automatic function evidence rejects diagnostic and resource names in native code and keeps the most exclusive labels', async () => {
  const {autoFunctions,autoLocationSeeds} = await import('../js/analysis/auto-function-wasm.js');
  const {exclusiveLR} = await import('../js/evidence.js');
  const texts = ['<TAG> ERROR score', 'score.png', 'bad.cpp:48', 'score[index]', '使いますか？',
    'https://a/b', 'Warning: %d', 'void updateScore(int)', 'SIGNAL(score(int))', '1counter()',
    '-[Player score]', '/score[i]/g', 'score = %d', '%%d', 'Score: %d', 'ポイント × %1$#x',
    '得点を計算', '得点を表示します', 'assertion failed', 'score / 10', 'Coin count', '[tag] Score %d'];
  const calls = getWasmCallCount('auto_function_labels');
  const api = autoFunctions({functionCount:1000}, goalFromPreset('score'), []);
  for (const text of texts) {
    const c = api.build({addr:1n,strings:[{text,users:1,score:1}]});
    assert.equal(c.evidence[0]?.lr || 0,exclusiveLR(1000,1,1,text),text);
  }
  const strings = ['Score 1','Score 2','Score 1','Score 3','Score 4','Score 5']
    .map((text,i) => ({text,users:i===0?2:1,score:1}));
  const hit = api.build({addr:1n,strings,name:'addScore',reasons:[
    {code:'numeric',points:13},{code:'numeric',points:15},{code:'ignored',points:50},
  ]});
  assert.deepEqual(hit.evidence.map(e => e.detail?.text || e.code),
    ['fn-numeric','Score 2','Score 3','Score 4','Score 5','fn-name-exact']);
  assert.equal(getWasmCallCount('auto_function_labels'),calls+texts.length+1);
  const ranked = ['system','ads','crypto','purchase','analytics','ui','test',null,null,null,null,null,null,null,null,null]
    .map((kind,i) => ({addr:BigInt(i),vendor:kind?{kind}:null}));
  for (const {id} of GOALS) {
    assert.deepEqual(autoLocationSeeds(goalFromPreset(id),ranked),
      ranked.filter(c => !vendorConflicts(id,c.vendor)).slice(0,8),id);
  }
  assert.throws(() => mode('js', () => api.build({addr:1n,strings})),{code:'AUTO_WASM_REQUIRED'});
});

test('automatic caller expansion preserves proven edges, write priority, hop attenuation, duplicate suppression and partial reasons', async () => {
  const {pinpointFunction} = await import('../js/pinpoint/location-function.js');
  const {autoEvidence} = await import('../js/analysis/auto-fusion-wasm.js');
  const base = 0xf000000000000000n;
  const ranked = [{addr:base,name:'addScore',strings:[{text:'Score: %d',users:1,score:1}],
    reasons:[{code:'string-ref',points:24,detail:{text:'Score: %d'}}]}];
  const program = {
    callersOf:addr => [addr,addr+1n,{addr:addr+2n,kind:'tail',site:addr+7n}],
    indirectCallersOf:addr => [{addr:addr+3n,kind:'address-taken'},{addr:addr+2n,kind:'candidate'}],
    functionRange:start => ({start,end:start+4n}),
    statsOf:start => ({total:4,store:0,atomic:Number(start%3n===0n)}),
  };
  const before = getWasmCallCount('auto_function');
  const view = r => [r.verdict,r.completeness,r.candidates.map(c => [c.addr,c.hop,c.edgeKind,c.hasWriteStats,
    c.isStringRelay,c.hasExpandedCallers,c.evidence.map(e => [e.code,e.strength,e.lr,e.detail])])];
  for (const {id} of GOALS) {
    const opts = {ranked,program,callerNodeBudget:5,goal:goalFromPreset(id),limit:20,
      shapeIndex:{byGoal:()=>[]},autoEvidence};
    const actual = await pinpointFunction({...opts,autoWasm:true});
    assert.deepEqual(view(actual),view(await pinpointFunction(opts)),id);
    assert.equal(actual.candidates.length,6);
    assert.equal(actual.partialReason,'caller-node-budget');
    assert.equal(actual.candidates.find(c => c.addr===base+2n).edgeKind,'tail');
  }
  assert.ok(getWasmCallCount('auto_function')>before);
});

test('automatic VA-locality expansion sorts full-width addresses and stops after two unrelated named symbols', async () => {
  const {pinpointFunction} = await import('../js/pinpoint/location-function.js');
  const {autoEvidence} = await import('../js/analysis/auto-fusion-wasm.js');
  const base = 0xdeadbeeffffff800n;
  const offsets = [2048n,-2048n,1024n,0n,3072n,4096n,5120n];
  const opts = {goal:goalFromPreset('score'),autoEvidence,shapeIndex:{byGoal:()=>[]},
    ranked:[{addr:base,name:'Score',reasons:[{code:'name-match',points:18}]}],
    symbols:{functionStarts:offsets.map(d => base+d),nameAt:a => [2048n,4096n].includes(a-base)?'Other':null},
    program:{functionRange:start => ({start,end:start+(start===base?16n:1024n)}),calleesOf:()=>[base]}};
  const before = getWasmCallCount('auto_function_local');
  const actual = await pinpointFunction({...opts,autoWasm:true});
  const manual = await pinpointFunction(opts);
  const view = r => r.candidates.map(c => [c.addr,c.evidence.map(e => [e.code,e.strength,e.detail])]);
  assert.deepEqual(view(actual),view(manual));
  assert.equal(actual.candidates.length,4);
  assert.ok(!actual.candidates.some(c => c.addr===base+5120n));
  assert.equal(getWasmCallCount('auto_function_local'),before+1);
});

test('automatic ranking samples globally across transfer boundaries and resolves distant symbol aliases before capping', async () => {
  const {pick,makePick} = await import('../js/analysis/auto-rank-score.js');
  const before = getWasmCallCount('auto_rank_sample');
  const n = 110001;
  const match = {effectiveScore:1,score:1,diagFactor:1,flags:5};
  const rows = Array.from({length:n},(_,i) => {
    const a = BigInt((i*371)%n);
    return makePick(a,a,'coin',match,i);
  });
  rows.push({...rows[3]});
  const labels = pick(rows,0,128);
  assert.equal(labels.all.length,n);
  assert.equal(labels.selected.length,1200);
  assert.equal(labels.capped,true);
  for (let i=0;i<n;++i) assert.equal(labels.all[i].addr,BigInt(i));
  for (let i=0;i<1200;++i) {
    const expected=i<600?i:600+Math.floor(((i-600)*2+1)*(n-600)/1200);
    assert.equal(labels.selected[i].addr,BigInt(expected));
  }
  const symbols = Array.from({length:600},(_,i) => {
    const a=BigInt(i);
    return makePick(a,a,'x'.repeat(8000)+String(i).padStart(3,'0'),match,i,i===599?1:0);
  });
  symbols.push(makePick(9999n,500n,'Coin',{...match,score:2},500));
  const ranked = pick(symbols,1,0);
  assert.equal(ranked.selected.length,401);
  assert.equal(ranked.selected[0].addr,9999n);
  assert.equal(ranked.selected[0].weight,50);
  assert.equal(ranked.selected.at(-1).addr,599n);
  assert.equal(getWasmCallCount('auto_rank_sample'),before+2);
});

test('automatic RTTI keeps inherited slots, pure virtual holes and shared owners in the native index', async () => {
  const {resolveStrippedCxxRtti} = await import('../js/analysis/cxx/stripped-rtti-resolver.js');
  const imageBase = 0x100000000n, dataVa = imageBase+0x20000n;
  const dataBytes = new Uint8Array(2048), dv = new DataView(dataBytes.buffer);
  const bind = 1n<<63n;
  const vtables = ['4Base','7Derived','5Other'].map((name,i) => {
    const offset = 32*i;
    dataBytes.set(new TextEncoder().encode(name),offset);
    dv.setBigUint64(256+offset,bind|1n,true);
    dv.setBigUint64(264+offset,0x20000n+BigInt(offset),true);
    if (i===1) dv.setBigUint64(272+offset,0x20100n,true);
    dv.setBigUint64(512+offset,i===2?0x2020n:0x2010n,true);
    dv.setBigUint64(520+offset,bind|64n,true);
    dv.setBigUint64(528+offset,i===0?0x2040n:0x2020n,true);
    return {va:dataVa+BigInt(512+offset),entryCount:3,hasRtti:true,rttiVa:dataVa+BigInt(256+offset),encoding:'chained_offset'};
  });
  const opts = {imageBase,dataVa,dataBytes,vtables,textLo:imageBase+0x1000n,textHi:imageBase+0x4000n,pointerFormat:6};
  const domains = ['auto_rtti_type','auto_rtti_name','auto_rtti_bases','auto_rtti_slots','auto_rtti_index','auto_rtti_owners'];
  const counts = domains.map(getWasmCallCount);
  const manual = resolveStrippedCxxRtti(opts);
  const actual = resolveStrippedCxxRtti({...opts,autoWasm:true});
  assert.deepEqual(actual.classes.map(c => [c.className,c.baseClassNames,c.methods]),
    manual.classes.map(c => [c.className,c.baseClassNames,c.methods]));
  assert.equal(actual.byFunction.get(imageBase+0x2010n).primaryOwner,'Base');
  assert.equal(actual.byFunction.get(imageBase+0x2040n).slotIndex,2);
  assert.deepEqual(actual.byFunction.get(imageBase+0x2020n).sharedOwners,['Derived','Other']);
  for (const [i,d] of domains.entries()) assert.ok(getWasmCallCount(d)>counts[i],d);
  assert.throws(() => mode('js', () => resolveStrippedCxxRtti({...opts,autoWasm:true})),{code:'AUTO_WASM_REQUIRED'});
});

test('automatic vtable scanner carries ADRP over a chunk boundary, then clears it for the next function', async () => {
  const {resolveVtableRefOwners} = await import('../js/analysis/cxx/vtable-ref-resolver.js');
  const boundary = 256*1024;
  const textVa = 0x100000000n, second = textVa+BigInt(boundary+4);
  const codeBytes = new Uint8Array(boundary+8), dv = new DataView(codeBytes.buffer);
  const va = textVa+BigInt(boundary-4096+256);
  dv.setUint32(boundary-4,0x90000008,true); // ADRP x8, current page
  dv.setUint32(boundary,0x91040109,true); // ADD x9, x8, #256
  dv.setUint32(boundary+4,0x91040109,true);
  const opts = {autoWasm:true,codeBytes,textVa,functions:[second,textVa,second],
    cxxRtti:{classes:[{className:'Wallet',vtableVas:[{va}]}],byFunction:new Map()}};
  const before = getWasmCallCount('auto_vtable_refs');
  const result = resolveVtableRefOwners(opts);
  assert.deepEqual([...result.addedByFunction.keys()],[textVa]);
  assert.equal(result.addedByFunction.get(textVa).primaryOwner,'Wallet');
  assert.ok(getWasmCallCount('auto_vtable_refs')>=before+3);
  assert.throws(() => mode('js', () => resolveVtableRefOwners(opts)),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-RANK-FIRST: indexed hits preserve rule priority, exclusion spans, boundaries and spelling', () => {
  const texts = ['wallet coin', 'loot amount GOLD balance', 'life health', 'defence armor armour',
    'armor armour', 'HealthCheck health', 'healthCheck '.repeat(7)+'health',
    'healthCheck '.repeat(8)+'health', 'playerHP', 'hP_', 'メダル', 'cool_down',
    'tokenizer token', 'rootAccess', 'root guard', 'friday frida', 'coin\0wallet'];
  const matches = autoPresetTextMatches(texts);
  assert.equal(matches.get('money').get(0).term, 'coin');
  for (const {id} of GOALS) {
    const goal = goalFromPreset(id);
    for (const [i,text] of texts.entries()) {
      const r = matches.get(id).get(i);
      assert.deepEqual(r && {score:r.score,term:r.term},matchText(goal,text) || undefined,id+' '+text);
    }
  }
});

test('REG-RAW-PREFIX: raw matches and masks preserve repeated units, alternatives and the search limit', async () => {
  const {encodeLexicon,scanLexicon,selectorMaskBatch}=await import('../js/analysis/auto-rank-text.js');
  const rules=[/absent|apple|axle|amber|arch|also|area|acid|alto|atom|away|axis|army|aqua|auto|aunt/,/abc|abcd|abd|xyz/i,/ab+c|abc?|abĀ|abŃ/,/abc/i,/ab+c/,/abc?/,/^(?:abc|abd|xyz)/,/a(?:bc|bd)/,/\bxy\b/,/[xy]z/,
    /abĀ/,/abŃ/,/abc|abcd/,new RegExp('\0abc'),/ab(?:c|d)+/,/(?:able|bake|cafe|door|else|feet|goal|hill|idle|join|kiss|lost|main|next|open|play|quit|rule)/];
  const dict=encodeLexicon(rules.map((re,i)=>[7,i,re]));
  const texts=['','able','rule','ab','abc','abcd','xABC','abbc','abd','xyz',' xy ','abĀ','abŃ','\0abc','abdc'];
  const expected=[], masks=new Uint32Array(texts.length);
  for (const [index,text] of texts.entries()) {
    for (const [id,re] of rules.entries()) {
      const match=re.exec(text);
      if (!match) continue;
      expected.push([index,id,match.index,match[0]]);
      masks[index]|=1<<id;
    }
  }
  assert.deepEqual(scanLexicon(dict,texts,18).map(r=>[r.index,r.id,r.length,r.term]),expected);
  assert.deepEqual(selectorMaskBatch(dict,texts,true),masks);
  const expensive=encodeLexicon([[7,0,Array(24).fill('ab').join('|')],[7,1,/xy/],[7,2,/yz/],[7,3,/zz/]]);
  assert.deepEqual(scanLexicon(expensive,['a'.repeat(100)],18),[]);
  assert.throws(()=>selectorMaskBatch(expensive,['a'.repeat(65535)],true),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-RAW-PREFIX: dense buckets preserve every rule and late hits after filtering stops', async () => {
  const {encodeLexicon,scanLexicon,selectorMaskBatch}=await import('../js/analysis/auto-rank-text.js');
  const repeated=Array.from({length:128},(_,i)=>[7,i,/ab/]);
  const texts=['ab','ab'.repeat(128),...Array(16).fill('ab'.repeat(3900))];
  const hits=scanLexicon(encodeLexicon(repeated),texts,18);
  assert.equal(hits.length,texts.length*128);
  for (const [i,hit] of hits.entries()) {
    assert.equal(hit.index,Math.floor(i/128));
    assert.equal(hit.id,i%128);
    assert.equal(hit.term,'ab');
  }
  const short=encodeLexicon(repeated.slice(0,4));
  assert.deepEqual(selectorMaskBatch(short,Array(1024).fill('ab'.repeat(64)),true),new Uint32Array(1024).fill(15));
  const mixed=encodeLexicon([...repeated.slice(0,3),[7,3,'z'.repeat(60)]]);
  assert.deepEqual(selectorMaskBatch(mixed,Array(1024).fill('ab'.repeat(64)),true),new Uint32Array(1024).fill(7));
  const anchored=encodeLexicon(Array.from({length:4},(_,i)=>[7,i,'^ab'+'a'.repeat(20)]));
  assert.deepEqual(selectorMaskBatch(anchored,Array(1024).fill('ab'.repeat(64)),true),new Uint32Array(1024));
  const early=encodeLexicon([/abc|bake|door|feet/,/abc|hill|join|link/,/abc|mint|nest|oval/,/abc|play|quit|rule/].map((re,i)=>[7,i,re]));
  const dense=Array(960).fill('abc'+'x'.repeat(253));
  assert.deepEqual(selectorMaskBatch(early,dense,true),new Uint32Array(960).fill(15));
  assert.equal(scanLexicon(early,dense,18).length,3840);
  const secondMiss=encodeLexicon([/abc|bake|door|feet/,/violet|kiwi|mint|sage/,/abc|mint|nest|oval/,/abc|play|quit|rule/].map((re,i)=>[7,i,re]));
  assert.deepEqual(selectorMaskBatch(secondMiss,dense,true),new Uint32Array(960).fill(13));
  assert.equal(scanLexicon(secondMiss,dense,18).length,2880);
  const alternating=dense.map((text,i)=>i%2 ? text : '');
  assert.deepEqual(selectorMaskBatch(early,alternating,true),Uint32Array.from(alternating,t=>t ? 15 : 0));
  assert.equal(scanLexicon(early,alternating,18).length,1920);
  const raw=encodeLexicon(repeated.slice(0,32));
  assert.deepEqual(selectorMaskBatch(raw,texts,true),new Uint32Array(texts.length).fill(0xffffffff));
  // A third-unit mismatch still spends a link. The final match must not
  // disappear when an incomplete mask is discarded partway through a row.
  const collisions=encodeLexicon([[7,2,/absent|apple|axle|amber|arch|also|area|acid|alto|atom|away|axis|army|aqua|auto|aunt/],...Array(33).fill([7,1,/abc|another_literal/]),[7,31,/xyz|later_literal/]]);
  // The first rule misses on each row. Both subsequent xyz hits need
  // the overflow path, since xyz is indexed and follows 33 ab links.
  assert.deepEqual([...selectorMaskBatch(collisions,['miss','abxyz','miss','abcxyz'],true)],[0,0x80000000,0,0x80000002]);
});

test('REG-LEXICON-COLUMNS: compact selectors and cumulative class masks preserve all goal matches', async () => {
  const {rankDictionary} = await import('../js/rank.js');
  const {matchName} = await import('../js/goals.js');
  const {scanLexicon, selectorMaskBatch} = await import('../js/analysis/auto-rank-text.js');
  const dictionary = rankDictionary();
  const samples = ['coin', 'max HP', 'Score_HP_coin', 'DamageAttack', 'HealthCheck', 'HealthCheck health',
    'healthCheck '.repeat(8)+'health', '-[CoinStore setHP:]', '__ZN6Player7addCoinEi', 'メダル',
    'x\0Score', 'aAbBcCdDeFgGhp', 'getGems:', 'friday', 'ordinary', ''];
  const goals = GOALS.map(g => goalFromPreset(g.id));
  const mask = (text, match) => goals.reduce((bits, goal, i) => bits | (match(goal,text) ? 1 << i : 0),0);
  const classes = new Uint32Array(samples.length);
  for (const hit of scanLexicon(dictionary, samples, 2)) {
    classes[hit.index] |= 1 << hit.id;
    assert.equal(hit.flags, classes[hit.index]);
  }
  assert.deepEqual(classes, Uint32Array.from(samples, s => mask(s,matchText)));
  const texts = Array.from({length:8193}, (_,i) => samples[i % samples.length]);
  const expected = samples.map(s => mask(s,matchName));
  assert.equal(autoPresetTextMatches(['coin']).get('money').get(0).flags,0);
  const before = getWasmCallCount('auto_rank_text');
  const masks = selectorMaskBatch(dictionary, texts);
  assert.equal(getWasmCallCount('auto_rank_text'),before+2);
  assert.deepEqual(masks, Uint32Array.from(texts, (_,i) => expected[i % samples.length]));
  // Presence-only method selection must not trigger a second dictionary
  // upload for each preloaded selector, even across different goals.
  const {automaticLookups} = await import('../js/analysis/auto-rank-lookup.js');
  const lookup = automaticLookups(dictionary);
  const columns = goals.map(g => lookup.forGoal(g));
  columns[0].preload([], samples, []);
  const warmed = getWasmCallCount('auto_rank_text');
  for (const [i, column] of columns.entries()) {
    for (const [j, text] of samples.entries()) {
      const hit = !!(expected[j] & (1 << i));
      assert.equal(column.hasName(text), hit);
      if (!hit) assert.equal(column.name(text), null);
    }
  }
  assert.equal(getWasmCallCount('auto_rank_text'),warmed);
  assert.ok(lookup.forGoal(goalFromPreset('money')).name('coin').score > 0);
  const indexed = ['coin'];
  indexed[Symbol.iterator] = function* () {};
  assert.equal(selectorMaskBatch(dictionary,indexed)[0],expected[0]);
  assert.throws(() => mode('js', () => selectorMaskBatch(dictionary, samples)), {code:'AUTO_WASM_REQUIRED'});
  assert.throws(() => selectorMaskBatch(dictionary, ['x'.repeat(65536)]), {code:'AUTO_WASM_REQUIRED'});
  assert.throws(() => selectorMaskBatch(dictionary.subarray(0,3), samples), {code:'AUTO_WASM_REQUIRED'});
});

test('REG-LEXICON-COLUMNS: namespaces, repeated tokens, roles and vendor alternatives retain precedence', async () => {
  const {extractGoalTerms,scoreQualifiedClassSpecificity} = await import('../js/analysis/cxx/rtti-goal-seeder.js');
  const names = ['Money::MoneyMoney<T>', 'ScoreScore', 'Player::HP', 'Box<Score>', 'Score::lambda',
    'Attack::Damage', 'PlayerCT', 'HP::HPPlayer', 'Score::UserScore'];
  const classes = names.map(className => ({className,methods:[{fnVa:4n}]}));
  const {columns} = prepareRttiGoals({classes}, GOALS, null, null, null, {autoWasm:true});
  for (const {id} of GOALS) {
    const terms = extractGoalTerms(goalFromPreset(id));
    for (const [i,name] of names.entries()) {
      const score = scoreQualifiedClassSpecificity(terms,name);
      if (score) assert.equal(columns.get(id).matches.get(i),score,id+' '+name);
    }
  }
  const fields = autoPresetFieldMatches(['max HP','user default HP','scoreCount']);
  assert.equal(fields.get('hp').get(0).role,'max');
  assert.equal(fields.get('hp').get(1).role,'plain');
  assert.equal(fields.get('score').get(2).role,'count');
  const vendors = ['_sqlite3_open', 'sqlite3_open', 'xsqlite3_open', 'FBInterstitialAd',
    '_ADJActivityHandler', 'ADJMatrix', 'google::protobuf::Message', 'GADBannerAd', 'MARewarded'];
  assert.deepEqual(autoVendorBatch(vendors, null), vendors.map(name => vendorOf(name, null)));
});

test('REG-AUTO-FIELD-COLUMNS: selector masks stay goal-local and edits invalidate packed metadata', async () => {
  const { collectFieldCandidates } = await import('../js/pinpoint/candidates.js');
  const { lookupForAutoGoal } = await import('../js/goals.js');
  const iv = {name:'_coin', type:{kind:'int',bytes:4}, offset:8, property:{name:'coin', getter:'value'}};
  const methods = [{sel:'value',addr:1n}, {sel:'getScore',addr:2n}, {sel:'addCoins',addr:3n}];
  const cls = {name:'Player', ivars:[iv], methods};
  const fields = {classes:new Map([[cls.name,cls]]), classCount:1};
  const sharedContext = prepareRankContext({autoWasm:true});
  function collect(id) {
    const goal=goalFromPreset(id,{autoWasm:true});
    rankCandidates({goal,sharedContext});
    assert.deepEqual(collectFieldCandidates(goal,{fields}),collectFieldCandidates(goalFromPreset(id),{fields}),id);
    return lookupForAutoGoal(goal);
  }
  const first=collect('money');
  const score=collect('score');
  assert.equal(score.investigation,first.investigation);
  assert.ok(score.selectorMask('getScore') & presetGoalBit(goalFromPreset('score')));
  assert.equal(first.selectorMask('getScore') & presetGoalBit(goalFromPreset('money')),0);
  methods[0].addr=null;
  collect('money');
  methods[2].sel='setScore:';
  iv.name='_score';
  iv.property.name='score';
  iv.property.setter='setScore:';
  const renamed=collect('score');
  assert.ok(renamed.selectorMask('setScore:') & presetGoalBit(goalFromPreset('score')));
  iv.type.kind='object';
  collect('score');
  assert.throws(() => mode('js',()=>collect('score')), {code:'AUTO_WASM_REQUIRED'});
});

test('REG-AUTO-FIELD-MASKS projects sparse hits and property priorities across goals', async () => {
  const {collectFieldCandidates}=await import('../js/pinpoint/candidates.js');
  const {lookupForAutoGoal}=await import('../js/goals.js');
  const ivars=Array.from({length:96},(_,i)=>({name:'opaque_'+i,offset:i*4,type:{kind:'int'}}));
  ivars[32].name='_coin';
  ivars[71].property={name:'score',getter:'total',setter:'saveTotal:'};
  const cls={name:'Box',ivars,methods:[{sel:'total',addr:8n},{sel:'saveTotal:',addr:16n}]};
  const fields={classes:new Map([[cls.name,cls]]),classCount:1};
  const sharedContext=prepareRankContext({autoWasm:true});
  for (const id of ['money','score','money']) {
    const goal=goalFromPreset(id,{autoWasm:true});
    rankCandidates({goal,sharedContext});
    const lookup=lookupForAutoGoal(goal);
    const original=lookup.field;
    const requested=[];
    lookup.field=text=>{requested.push(text);return original(text);};
    const result=collectFieldCandidates(goal,{fields});
    assert.deepEqual(result,collectFieldCandidates(goalFromPreset(id),{fields}));
    assert.equal(result.universe,ivars.length);
    assert.equal(result.raw.length,1);
    assert.deepEqual(requested,[id==='score'?'score':'_coin']);
  }
});

test('REG-AUTO-RANK-PROJECTION native event selection retains rounded zero and display denominator', async () => {
  const {scoreMachine,stage}=await import('../js/analysis/auto-rank-score.js');
  const machine=scoreMachine(128,1);
  const a=machine.candidate(4n,4n), b=machine.candidate(8n,8n);
  const events=[
    {input:[a.id,1,1,0.001,0.001]},
    {input:[a.id,1,1,0.001,0.001]},
    {input:[b.id,1,2,1,1]},
  ];
  const {emitted}=machine.execute(stage.evidence,events);
  assert.deepEqual(emitted,[events[0],events[2]]);
  assert.equal(emitted[0].out[0],0);
  assert.equal(emitted[0].out[2],1);
  assert.equal(events[1].out,undefined);
  const {ids,total}=machine.execute(stage.final);
  assert.equal(total,2);
  assert.deepEqual([...ids],[b.id]);
  assert.throws(()=>mode('js',()=>machine.execute(stage.evidence,events)),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-AUTO-CLASS-REFERENCES native histogram preserves ambiguous owners and per-label counts', async () => {
  const {classesReferencingGoalStrings}=await import('../js/pinpoint/candidates.js');
  const {FieldIndex}=await import('../js/fields.js');
  const fields=new FieldIndex(null);
  fields.methodOwner.set('4',[{className:'Box'},{className:'Other'}]);
  fields.methodOwner.set('8',[{className:'Bag'}]);
  fields.methodOwner.set('12',[{className:'Box'}]);
  const matchedStrings=[{addr:3n,text:'a',score:0.4},{addr:1n,text:'体力',score:0.5},
    {addr:2n,text:'coins',score:0.8,byteLength:30}];
  const program={functionsReferencing(addr,span,limit){
    assert.equal(limit,20);
    assert.equal(span,addr===1n ? 6n : 30n);
    return addr===2n ? [{addr:4n,count:6},{addr:null},{addr:8n},{addr:100n}]
      : [{addr:12n},{addr:8n,count:7},{addr:4n}];
  }};
  const goal=goalFromPreset('money',{autoWasm:true});
  rankCandidates({goal,sharedContext:prepareRankContext({autoWasm:true})});
  for (const owners of [fields,{ownerOf:addr=>fields.ownerOf(addr)}]) {
    const opts={fields:owners,program,matchedStrings};
    const before=getWasmCallCount('auto_rank_class_refs');
    const out=classesReferencingGoalStrings(goal,opts);
    assert.equal(getWasmCallCount('auto_rank_class_refs'),before+2);
    assert.deepEqual([...out],[[null,2],['Bag',2],['Box',1]]);
    assert.deepEqual([...out],[...classesReferencingGoalStrings(goalFromPreset('money'),opts)]);
    assert.throws(()=>mode('js',()=>classesReferencingGoalStrings(goal,opts)),{code:'AUTO_WASM_REQUIRED'});
  }
  const ex=getHexEngineExports(),ptr=ex.hex_engine_scratch_alloc(16);
  try {
    new Uint32Array(ex.memory.buffer,ptr,4).set([1,1,1,0]);
    assert.equal(ex.hex_auto_rank_class_refs(ptr,16,0x80000001),-1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-AUTO-OWNER-ROWS normalizes mutable primary and shared owners before ranking', () => {
  const raw={primaryOwner:'\ufeff Wallet ',sharedOwners:['Wallet',' Coin ','Coin',null,'\u3000','Score'],slotIndex:0};
  const classOwners=Object.freeze({'0xfffffffffffffff1':raw,other:{fnVa:4,sharedOwners:[' Wallet ']},7:'  '});
  const read=()=>prepareRankContext({classOwners,autoWasm:true}).normalizedClassOwners;
  const before=getWasmCallCount('auto_rank_owners');
  assert.deepEqual(read(),prepareRankContext({classOwners}).normalizedClassOwners);
  assert.equal(getWasmCallCount('auto_rank_owners'),before+1);
  raw.primaryOwner=' ';
  raw.sharedOwners.splice(0,3,'\u3000Gold\t');
  assert.deepEqual(read().get(0xfffffffffffffff1n),
    {addr:0xfffffffffffffff1n,primaryOwner:null,sharedOwners:['Gold','Score'],slotIndex:0,isShared:true});
  assert.throws(()=>mode('js',read),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-AUTO-CLASS-JOIN joins the last category and rebinds same-sized metadata',async()=>{
  const {collectFieldCandidates}=await import('../js/pinpoint/candidates.js');
  const cls={name:'Box',methods:[{sel:'coin',addr:4n},{sel:'score',addr:8n}],
    ivars:[{name:'_coin',offset:8},{name:'_score',offset:12}]};
  const map={classes:[{name:'Box',category:'battle'},{name:'Box',category:'item'}]};
  const fields={classCount:1,classes:new Map([['Box',cls]])};
  const sharedContext=prepareRankContext({autoWasm:true});
  const goal=goalFromPreset('money',{autoWasm:true});
  rankCandidates({goal,sharedContext});
  const before=getWasmCallCount('auto_rank_categories');
  for(let i=0;i<2;++i) {
    const result=collectFieldCandidates(goal,{map,fields});
    assert.equal(result.raw[0].ctx.info,map.classes[1]);
    assert.deepEqual(result,collectFieldCandidates(goalFromPreset('money'),{map,fields}));
    map.classes.reverse();
    cls.methods.reverse();
    cls.ivars.reverse();
  }
  assert.equal(getWasmCallCount('auto_rank_categories'),before+2);
});

test('REG-AUTO-ALIAS-SLOTS derives native identities from the complete VA and exact spelling',()=>{
  const ex=getHexEngineExports(), n=4, bytes=16+n*76;
  const p=ex.hex_engine_scratch_alloc(bytes);
  try {
    const d=new DataView(ex.memory.buffer,p,bytes);
    new Uint8Array(ex.memory.buffer,p,bytes).fill(0);
    for(let i=0;i<n;++i) {
      const at=16+i*64, addr=i===2 ? 0xffffffffffffffffn : 0xffffffffn;
      d.setBigUint64(at,addr,true);
      d.setBigUint64(at+8,addr,true);
      d.setUint32(at+48,i===3?1:0,true);
      d.setUint32(at+56,0xffffffff,true);
    }
    assert.equal(ex.hex_auto_rank_pick(p,bytes,n,0,0x80000000),0);
    assert.equal(d.getUint32(0,true),3);
    assert.equal(d.getUint32(12,true),0x414c4953);
    assert.equal(ex.hex_auto_rank_class_refs(p,bytes,0x40000001),-1);
    assert.equal(ex.hex_auto_rank_class_refs(p,bytes,0x20000001),-1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-AUTO-RANK-LINKS native grouping preserves repeated owners and labels across packets',async()=>{
  const {rankLinks,makePick,pick}=await import('../js/analysis/auto-rank-score.js');
  const before=getWasmCallCount('auto_rank_links');
  const classOwners=new Map([[4n,'Wallet'],[8n,{primaryOwner:'Coin',sharedOwners:['Wallet']}],[16n,'Wallet']]);
  const input={classOwners,autoWasm:true};
  assert.deepEqual(prepareRankContext(input).normalizedClassOwners,prepareRankContext({classOwners}).normalizedClassOwners);
  assert.equal(getWasmCallCount('auto_rank_links'),before+1);
  const tokens=new Uint32Array(262149);
  tokens[0]=tokens[3]=tokens[5]=tokens[tokens.length-1]=1;
  const {heads,next}=rankLinks(tokens,3);
  assert.deepEqual([...heads],[2,1,0]);
  assert.deepEqual([next[0],next[3],next[5],next.at(-1)],[4,6,tokens.length,0]);
  assert.equal(getWasmCallCount('auto_rank_links'),before+3);
  assert.throws(()=>mode('js',()=>rankLinks(tokens,3)),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>rankLinks([2],2),{code:'AUTO_WASM_REQUIRED'});
  const ex=getHexEngineExports(), p=ex.hex_engine_scratch_alloc(20);
  try {
    const d=new Uint32Array(ex.memory.buffer,p,5);
    d.set([0,2,1,0,1]);
    assert.equal(ex.hex_auto_rank_class_refs(p,20,0x08000001),-1,'self-link');
    d[4]=3;
    assert.equal(ex.hex_auto_rank_class_refs(p,20,0x08000001),-1,'past last row');
  } finally {ex.hex_engine_scratch_reset();}
  const addr=0xfffffffffffffff0n;
  const match={effectiveScore:1,diagFactor:1};
  const rows=Array.from({length:51000},(_,i)=>makePick(addr,addr,String(i%26000).padStart(5,'0'),match,i));
  const out=pick(rows,0,128);
  assert.equal(out.all.length,26000);
  assert.equal(out.selected.length,1200);
  assert.ok(out.all.every((row,i)=>row===rows[i]));
  assert.ok(getWasmCallCount('auto_rank_links')>=before+5);
});

test('REG-AUTO-MEMBER-POOL a single spelling supplies both ivar and property masks without stale links',()=>{
  const ex=getHexEngineExports(), bytes=4*(10+7*2+3+3+3)+8;
  const p=ex.hex_engine_scratch_alloc(bytes);
  try {
    const data=new Uint32Array(ex.memory.buffer,p,bytes/4);
    const run=()=>ex.hex_auto_rank_fields(p,bytes,1,2,1,2,0x01c00000,1,0);
    function pack() {
      data.fill(0);
      data.set([2,1]);
      data.set([0,1,1,0,0,0],10);
      data.set([0,1,0,1,1,0],17);
      data.set([1,1,1],24);
      data.set([1,0,4,1,0,1],27);
      new Uint16Array(ex.memory.buffer,p+bytes-8,4).set([99,111,105,110]);
    }
    pack();
    assert.equal(run(),(2<<8)|193);
    assert.deepEqual([...data.slice(10,17)],[0,0,17,1,3,1,0]);
    assert.deepEqual([...data.slice(17,24)],[0,1,33,1,3,1,0]);
    assert.equal(data[6],2);
    pack(); data[19]=2;
    assert.equal(run(),-1,'unmapped member');
    pack(); data[27]=2;
    assert.equal(run(),-1,'mask count includes the empty spelling');
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-AUTO-RANK-REGION unsorted symbols and owners use the same half-open 64-bit region',()=>{
  const top=1n<<64n, lo=top-16n;
  const addrs=[top-1n,lo-1n,lo,top,lo,8n];
  const symbols={symbolCount:addrs.length,addrs,names:addrs.map((_,i)=>'Coin'+i)};
  const classOwners=new Map(addrs.map((a,i)=>[a,'Wallet'+i]));
  const read=(vmAddr,size)=>prepareRankContext({autoWasm:true,symbols,classOwners,region:{vmAddr,size}});
  const before=getWasmCallCount('auto_rank_region');
  const ctx=read(lo,16n);
  assert.deepEqual(ctx.names.map(r=>r.name),['Coin0','Coin2','Coin4']);
  assert.deepEqual(ctx.ownerNames,['Wallet0','Wallet4']);
  assert.equal(getWasmCallCount('auto_rank_region'),before+2);
  assert.deepEqual(read(lo,0n).names,[]);
  assert.deepEqual(read(0n,9n).names.map(r=>r.name),['Coin5']);
  assert.deepEqual(read(lo,15n).ownerNames,['Wallet4']);
  assert.throws(()=>mode('js',()=>read(lo,16n)),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-REGION-WIDE: a custom region wider than one u64 window admits all of its addresses',()=>{
  const top=1n<<64n;
  const addrs=[2n*top+4n,1n,top,2n*top+3n,2n,top,top-1n];
  const symbols={symbolCount:addrs.length,addrs,names:addrs.map((_,i)=>'Field'+i)};
  const ctx=prepareRankContext({symbols,autoWasm:true,region:{vmAddr:2n,size:2n*top+2n}});
  assert.deepEqual(ctx.names.map(n=>n.name),['Field2','Field3','Field4','Field5','Field6']);
});

test('REG-AUTO-SPARSE-METHODS only transfers methods of surviving owners and rebinds changed selectors',async()=>{
  const {collectFieldCandidates}=await import('../js/pinpoint/candidates.js');
  let reads=0;
  const rejected={name:'Opaque',ivars:[{name:'_opaque',offset:4}],
    methods:[{get sel(){ ++reads; return 'score'; },addr:1n}]};
  const kept={name:'Box',ivars:[{name:'_coin',offset:8,property:{name:'coin',getter:'total'}},
    {name:'_coins',offset:12}],methods:Array.from({length:122},(_,i)=>({sel:'coin',addr:BigInt(i)}))};
  kept.methods[120].sel='total';
  kept.methods[121].sel='setCoins:';
  const fields={classes:new Map([['Opaque',rejected],['Box',kept]]),classCount:2};
  const goal=goalFromPreset('money',{autoWasm:true});
  rankCandidates({goal,sharedContext:prepareRankContext({autoWasm:true})});
  const before=getWasmCallCount('auto_rank_accessors');
  for(const getter of [120,119]) {
    const result=collectFieldCandidates(goal,{fields});
    assert.equal(reads,0);
    assert.equal(result.raw.length,2);
    assert.equal(result.raw[0].accessors.getter,kept.methods[getter]);
    assert.equal(result.raw[1].accessors.setter,kept.methods[121]);
    assert.deepEqual(result,collectFieldCandidates(goalFromPreset('money'),{fields}));
    reads=0;
    kept.methods[120].addr=null;
    kept.methods[119].sel='total';
  }
  assert.equal(getWasmCallCount('auto_rank_accessors'),before+2);
  rejected.ivars[0].name='_coin';
  assert.equal(collectFieldCandidates(goal,{fields}).raw.length,3);
  assert.ok(reads>0);
});

test('REG-AUTO-SPARSE-METHODS rejects malformed counts and selector dictionary IDs',()=>{
  const ex=getHexEngineExports(), bytes=4*(2+4+3+2);
  const p=ex.hex_engine_scratch_alloc(bytes);
  try {
    const data=new Uint32Array(ex.memory.buffer,p,bytes/4);
    const run=()=>ex.hex_auto_rank_fields(p,bytes,1,1,1,1,0x81000000,0,0);
    data.set([1,1,0,0,0,0,0,0,0,0,0]);
    assert.equal(run(),1);
    data.fill(0);
    data.set([1,1,0,0,0,0,1,1,0,0,0]);
    assert.equal(run(),-1);
    data[6]=0;
    data[0]=2;
    assert.equal(run(),-1);
    assert.equal(ex.hex_auto_rank_fields(p,bytes,1,1,0,0,0x81000000,0,0),-1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-AUTO-VENDOR-EDIT: retrain and rescore unchanged owners across the ten-class prefix threshold',async()=>{
  const {collectFieldCandidates}=await import('../js/pinpoint/candidates.js');
  const classes=Array.from({length:10},(_,i)=>({
    name:i===9 ? 'Other' : 'YZComponent'+i, methods:[],
    ivars:i ? [] : [{name:'coin',offset:4,type:{kind:'int'}}],
  }));
  const fields={classes:new Map(classes.map((cls,i)=>[i,cls])),classCount:10};
  const sharedContext=prepareRankContext({autoWasm:true});
  const goal=goalFromPreset('money',{autoWasm:true});
  rankCandidates({goal,sharedContext});
  const collect=()=>collectFieldCandidates(goal,{fields}).raw[0].ctx.vendor;
  const original=collect();
  const prior=vendorsOf(fields,{autoWasm:true});
  assert.equal(vendorsOf(fields,{autoWasm:true}),prior);
  classes[9].name='YZComponent9';
  const expected=vendorOf(classes[0].name,vendorsOf({classes:fields.classes}));
  assert.ok(expected && !original);
  assert.deepEqual(collect(),expected);
  classes[9].name='Other';
  assert.deepEqual(collect(),original);
});

test('REG-AUTO-OWNER-MASKS and REG-AUTO-ACCESSOR-COLUMNS reuse only unchanged field projections',async()=>{
  const {collectFieldCandidates}=await import('../js/pinpoint/candidates.js');
  const iv={name:'_opaque',offset:4,type:{kind:'int'},property:{name:'value',getter:'read'}};
  const cls={name:'Box',ivars:[iv],methods:[{sel:'read',addr:4n},{sel:'addCoins',addr:8n}]};
  const other={name:'Bag',ivars:[{name:'_opaque',offset:8}],methods:[]};
  const fields={classes:new Map([['Box',cls],['Bag',other]]),classCount:2};
  const map={classes:[{name:'Box',category:'item'}]};
  const sharedContext=prepareRankContext({autoWasm:true});
  const collect=id=>{
    const goal=goalFromPreset(id,{autoWasm:true});
    rankCandidates({goal,sharedContext});
    const result=collectFieldCandidates(goal,{fields,map});
    assert.deepEqual(result,collectFieldCandidates(goalFromPreset(id),{fields,map}));
    return result.raw;
  };
  const indexes=getWasmCallCount('auto_rank_field_index'), accessors=getWasmCallCount('auto_rank_accessors');
  assert.equal(collect('money')[0].ctx.selectors,1);
  map.classes[0].category='ranking';
  cls.methods[0]={sel:'read',addr:12n};
  const [row]=collect('score');
  assert.equal(row.accessors.getter,cls.methods[0]);
  assert.equal(row.ctx.selectors,0);
  assert.equal(getWasmCallCount('auto_rank_field_index'),indexes+1);
  assert.equal(getWasmCallCount('auto_rank_accessors'),accessors+1);
  iv.property.getter='addCoins';
  assert.equal(collect('score')[0].accessors.getter,cls.methods[1]);
  assert.equal(getWasmCallCount('auto_rank_accessors'),accessors+2);
  other.ivars[0].name='_score';
  assert.equal(collect('score').length,2);
  assert.equal(getWasmCallCount('auto_rank_field_index'),indexes+2);
});

test('REG-AUTO-OWNER-MASKS rejects inconsistent counts and columns and preserves canonical fields',()=>{
  const ex=getHexEngineExports(), p=ex.hex_engine_scratch_alloc(20);
  try {
    const words=new Uint32Array(ex.memory.buffer,p,5);
    words.set([2,0,1,0,0]);
    const index=()=>ex.hex_auto_rank_fields(p,20,1,1,0,0,0xa0000001,0,0);
    assert.equal(index(),-1);
    words[0]=1;
    assert.equal(index(),1);
    const project=column=>ex.hex_auto_rank_fields(p,8,1,0,0,0,0xa0000002,column,0);
    assert.equal(project(32),-1);
    assert.equal(project(31),1);
    assert.equal(words[0],0);
    assert.equal(ex.hex_auto_rank_fields(p,20,1,1,0,1,0xa0000003,0,0),-1);
  } finally {ex.hex_engine_scratch_reset();}
});

test('REG-AUTO-LAZY-RTTI avoids materializing unmatched vtables and excludes empty matches',()=>{
  let reads=0;
  const classes=[{className:'OpaqueBox',get methods(){++reads;return [{fnVa:4n}];}},
    {className:'Coin',methods:[]},{className:'CoinStore',methods:[{fnVa:16n}]},
    {className:'x'.repeat(65536),methods:[]}];
  const cxxRtti={classes};
  const rttiGoals=prepareRttiGoals(cxxRtti,GOALS,null,null,null,{autoWasm:true});
  const seeds=collectCxxRttiGoalSeeds(goalFromPreset('money'),{cxxRtti,rttiGoals});
  assert.equal(reads,0);
  assert.deepEqual(seeds.map(seed=>seed.addr),[16n]);
});

test('REG-RTTI-RANK-SLOTS projects only selected methods and honors public edits',async()=>{
  const {resolveStrippedCxxRtti}=await import('../js/analysis/cxx/stripped-rtti-resolver.js');
  const imageBase=0x100000000n,dataVa=imageBase+0x20000n;
  const dataBytes=new Uint8Array(2048),dv=new DataView(dataBytes.buffer),bind=1n<<63n;
  dataBytes.set(new TextEncoder().encode('4Coin'));
  dv.setBigUint64(256,bind|1n,true);
  dv.setBigUint64(264,0x20000n,true);
  const vtables=[[0x2010n,bind|64n,0x2020n],[0x2030n,0x2010n]].map((slots,i)=>{
    const at=512+i*64;
    slots.forEach((value,j)=>dv.setBigUint64(at+8*j,value,true));
    return {va:dataVa+BigInt(at),entryCount:slots.length,hasRtti:true,rttiVa:dataVa+256n,encoding:'chained_offset'};
  });
  const opts={imageBase,dataVa,dataBytes,vtables,textLo:imageBase+0x1000n,textHi:imageBase+0x4000n,pointerFormat:6};
  const cxxRtti=resolveStrippedCxxRtti({...opts,autoWasm:true});
  const cls=cxxRtti.classes[0],goal=goalFromPreset('money');
  const prepare=()=>prepareRttiGoals(cxxRtti,GOALS,null,null,null,{autoWasm:true});
  const rttiGoals=prepare();
  assert.equal(cls._methodsCache,null,'a name hit needs only a nonempty check');
  const collect=()=>collectCxxRttiGoalSeeds(goal,{cxxRtti,rttiGoals});
  const before=getWasmCallCount('auto_rtti_rank_slots');
  const expected=collectCxxRttiGoalSeeds(goal,{cxxRtti:resolveStrippedCxxRtti(opts),matchText,vendorOf,vendorConflicts});
  assert.deepEqual(collect(),expected);
  assert.deepEqual(expected.map(m=>m.slotIndex),[0,2,0]);
  assert.equal(getWasmCallCount('auto_rtti_rank_slots'),before+1);
  assert.equal(cls._methodsCache,null,'slot projection must leave public vtables lazy');
  // REG-RTTI-DISJOINT. wasm-suite merges constructor references into
  // the public map. Such a link has no entry among the selected slots.
  const unrelated=imageBase+0x3500n;
  cxxRtti.byFunction.set(unrelated,{isVtableRef:true,get primaryOwner(){assert.fail('unrelated owner read');}});
  const projected=getWasmCallCount('auto_rtti_rank_slots');
  assert.deepEqual(collect(),expected);
  assert.equal(getWasmCallCount('auto_rtti_rank_slots'),projected+1);
  assert.equal(cls._methodsCache,null,'disjoint constructor links must leave methods lazy');
  const a=imageBase+0x2010n;
  // REG-RTTI-DISJOINT: the public lazy iterator reads each range
  // once. A second read could switch slot zero to the last slot.
  const live=resolveStrippedCxxRtti({...opts,autoWasm:true});
  const goals=prepareRttiGoals(live,GOALS,null,null,null,{autoWasm:true});
  live.byFunction.set(unrelated,{isVtableRef:true});
  const ranges=live.classes[0]._slotRanges, start=ranges[0];
  let rangeReads=0;
  Object.defineProperty(ranges,0,{get(){return rangeReads++ ? start+2 : start;}});
  assert.deepEqual(collectCxxRttiGoalSeeds(goal,{cxxRtti:live,rttiGoals:goals}),expected);
  assert.equal(rangeReads,1);
  const wrapped=resolveStrippedCxxRtti({...opts,autoWasm:true});
  const wrappedGoals=prepareRttiGoals(wrapped,GOALS,null,null,null,{autoWasm:true});
  wrapped.byFunction.set(unrelated,{isVtableRef:true});
  const record=wrapped.classes[0];
  record._slotRanges=new Proxy(record._slotRanges,{
    getOwnPropertyDescriptor(){assert.fail('the public iterator never probes a replacement array');}
  });
  assert.deepEqual(collectCxxRttiGoalSeeds(goal,{cxxRtti:wrapped,rttiGoals:wrappedGoals}),expected);
  // Even the standard lazy getter delegates to super.get first.
  const override=resolveStrippedCxxRtti({...opts,autoWasm:true});
  const overrideGoals=prepareRttiGoals(override,GOALS,null,null,null,{autoWasm:true});
  override.byFunction.set(unrelated,{isVtableRef:true});
  const get=Map.prototype.get;
  let overridden;
  try {
    Map.prototype.get=function(key) {
      if(this===override.byFunction && key===a) return {primaryOwner:'OpaqueBox'};
      return get.call(this,key);
    };
    overridden=collectCxxRttiGoalSeeds(goal,{cxxRtti:override,rttiGoals:overrideGoals});
  } finally { Map.prototype.get=get; }
  assert.deepEqual(overridden,expected.slice(1));
  // .entries() retains the current row even if a provider removes it,
  // and observes edits to later rows in the same public array.
  for (const hook of ['get','has','primaryOwner']) {
    const fresh=resolveStrippedCxxRtti({...opts,autoWasm:true});
    const goals=prepareRttiGoals(fresh,GOALS,null,null,null,{autoWasm:true});
    const byAddress=new Map();
    const edit=addr=>{
      if (addr!==a) return;
      const live=fresh.classes[0].methods;
      live.shift();
      live[1].fnVa=123n;
    };
    if (hook==='get') fresh.byFunction.get=edit;
    if (hook==='has') byAddress.has=edit;
    if (hook==='primaryOwner') fresh.byFunction.set(a,{get primaryOwner(){edit(a);return null;}});
    const rows=collectCxxRttiGoalSeeds(goal,{cxxRtti:fresh,rttiGoals:goals,tinyFunctions:{byAddress}});
    assert.deepEqual(rows.map(m=>[m.addr,m.slotIndex]),[[a,0],[123n,2],[imageBase+0x2030n,0]],hook);
  }
  cxxRtti.byFunction.set(a,{primaryOwner:'OpaqueBox'});
  assert.deepEqual(collect(),expected.slice(1));
  cxxRtti.byFunction.delete(a);
  assert.deepEqual(collect(),expected);
  cxxRtti.byFunction.get=()=>({primaryOwner:'OpaqueBox'});
  assert.deepEqual(collect(),[]);
  delete cxxRtti.byFunction.get;
  const prototype=Object.getPrototypeOf(cls);
  const descriptor=Object.getOwnPropertyDescriptor(prototype,'methods');
  try {
    Object.defineProperty(prototype,'methods',{get(){return [{fnVa:47n}];}});
    assert.deepEqual(collect().map(m=>m.addr),[47n]);
  } finally { Object.defineProperty(prototype,'methods',descriptor); }
  cls.methods.splice(0,cls.methods.length,{fnVa:99n,slotIndex:65537});
  assert.deepEqual(collect().map(m=>[m.addr,m.slotIndex]),[[99n,65537]]);
  cls.methods.length=0;
  assert.equal(prepare().columns.get('money').matches.size,0);
  let reads=0;
  Object.defineProperty(cls,'methods',{get(){++reads;return [{addr:123n}];}});
  assert.deepEqual(collect().map(m=>m.addr),[123n]);
  assert.equal(reads,1);
  assert.throws(()=>mode('js',collect),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-RTTI-RANK-SLOTS drops a full page of binds without narrowing the next slot',async()=>{
  const {resolveStrippedCxxRtti}=await import('../js/analysis/cxx/stripped-rtti-resolver.js');
  const imageBase=0x100000000n,dataVa=imageBase+0x20000n,n=65537;
  const dataBytes=new Uint8Array(128+n*8);
  dataBytes.set(new TextEncoder().encode('4Coin'));
  new DataView(dataBytes.buffer).setBigUint64(24,0x20000n,true);
  const slots=new BigUint64Array(dataBytes.buffer,128,n);
  slots.fill(1n<<63n);
  slots[n-1]=0x1020n;
  const cxxRtti=resolveStrippedCxxRtti({autoWasm:true,imageBase,dataVa,dataBytes,
    textLo:imageBase+0x1000n,textHi:imageBase+0x2000n,maxSlotsPerVtable:n,
    vtables:[{va:dataVa+128n,entryCount:n,hasRtti:true,rttiVa:dataVa+16n,encoding:'chained_offset'}]});
  const rttiGoals=prepareRttiGoals(cxxRtti,GOALS,null,null,null,{autoWasm:true});
  const before=getWasmCallCount('auto_rtti_rank_slots');
  const seeds=collectCxxRttiGoalSeeds(goalFromPreset('money'),{cxxRtti,rttiGoals});
  assert.deepEqual(seeds.map(m=>[m.addr,m.slotIndex]),[[imageBase+0x1020n,65536]]);
  assert.equal(getWasmCallCount('auto_rtti_rank_slots'),before+2);
  assert.equal(cxxRtti.classes[0]._methodsCache,null);

  // A backing entry on the second page may read live state. Each
  // address must still be presented to the program only once.
  slots[0]=0x1010n;
  const fresh=resolveStrippedCxxRtti({autoWasm:true,imageBase,dataVa,dataBytes,
    textLo:imageBase+0x1000n,textHi:imageBase+0x2000n,maxSlotsPerVtable:n,
    vtables:[{va:dataVa+128n,entryCount:n,hasRtti:true,rttiVa:dataVa+16n,encoding:'chained_offset'}]});
  const goals=prepareRttiGoals(fresh,GOALS,null,null,null,{autoWasm:true});
  const reads=[];
  fresh.byFunction.set(imageBase+0x1020n,{get primaryOwner(){reads.push('owner');return null;}});
  const result=collectCxxRttiGoalSeeds(goalFromPreset('money'),{cxxRtti:fresh,rttiGoals:goals,
    program:{functionRange(addr){reads.push(addr);}}});
  assert.deepEqual(reads,['owner',imageBase+0x1010n,imageBase+0x1020n]);
  assert.deepEqual(result.map(m=>m.slotIndex),[0,65536]);
});

test('REG-RTTI-RANK-SLOTS honors a later class edited by the first owner lookup',async()=>{
  const {resolveStrippedCxxRtti}=await import('../js/analysis/cxx/stripped-rtti-resolver.js');
  const imageBase=0x100000000n,dataVa=imageBase+0x20000n;
  const dataBytes=new Uint8Array(2048),dv=new DataView(dataBytes.buffer);
  const vtables=[0,64].map((offset,i)=>{
    dataBytes.set(new TextEncoder().encode('4Coin'),offset);
    dv.setBigUint64(264+offset,0x20000n+BigInt(offset),true);
    dv.setBigUint64(512+offset,0x1000n+BigInt(offset),true);
    return {va:dataVa+BigInt(512+offset),entryCount:1,hasRtti:true,
      rttiVa:dataVa+BigInt(256+offset),encoding:'chained_offset'};
  });
  const cxxRtti=resolveStrippedCxxRtti({autoWasm:true,imageBase,dataVa,dataBytes,vtables,
    textLo:imageBase+0x1000n,textHi:imageBase+0x2000n});
  const rttiGoals=prepareRttiGoals(cxxRtti,GOALS,null,null,null,{autoWasm:true});
  cxxRtti.byFunction.get=addr=>{
    if(addr===imageBase+0x1000n) cxxRtti.classes[1].methods[0].fnVa=123n;
  };
  const seeds=collectCxxRttiGoalSeeds(goalFromPreset('money'),{cxxRtti,rttiGoals});
  assert.deepEqual(seeds.map(m=>m.addr),[imageBase+0x1000n,123n]);

  // A backing entry can shadow a still-indexed address. The owner's
  // getter replaces the next selected class before its methods are read.
  const fresh=resolveStrippedCxxRtti({autoWasm:true,imageBase,dataVa,dataBytes,vtables,
    textLo:imageBase+0x1000n,textHi:imageBase+0x2000n});
  const goals=prepareRttiGoals(fresh,GOALS,null,null,null,{autoWasm:true});
  let reads=0;
  Map.prototype.set.call(fresh.byFunction,imageBase+0x1000n,{get primaryOwner(){
    ++reads;
    fresh.classes[1]={className:'Coin',methods:[{fnVa:321n}]};
    return null;
  }});
  const changed=collectCxxRttiGoalSeeds(goalFromPreset('money'),{cxxRtti:fresh,rttiGoals:goals});
  assert.equal(reads,1);
  assert.deepEqual(changed.map(m=>m.addr),[imageBase+0x1000n,321n]);
});

test('REG-FN-MERGE native rank, shape and RTTI merge preserves first evidence and live string aliases', async () => {
  const {pinpointFunction} = await import('../js/pinpoint/location-function.js');
  const {autoEvidence} = await import('../js/analysis/auto-fusion-wasm.js');
  const goal=goalFromPreset('score'), base=0xfedcba9876543200n;
  const shape=[{score:0.74,offset:32,sites:[base,base+3n,base,base+4n]}];
  const cxxRtti={classes:[{className:'Score',methods:[base,base+3n,base+5n]}]};
  const opts={goal,autoEvidence,fields:{ownerOf:()=>({className:'Score',sel:'score'})},cxxRtti,
    shapesByGoal:shape,shapeIndex:{byGoal:()=>shape},limit:60};
  const run=async autoWasm=>{
    const label=text=>({text,users:1,score:1});
    const shared=[label('Score A'),label('Score A')], added=label('Score B');
    const reasons=[{code:'numeric',points:17},{code:'numeric',points:12}];
    const ranked=[{addr:base,strings:shared,reasons},
      {addr:base+1n,strings:[label('Score A')],reasons},
      {addr:base,strings:[label('Score A'),added,label('Score B')]},
      {addr:base+2n,strings:shared},{addr:base+1n,strings:shared}];
    ranked[59]={addr:base+6n,strings:[]};
    ranked[60]={addr:base+7n,strings:[label('ignored')]};
    const result=await pinpointFunction({...opts,ranked,autoWasm});
    const at=delta=>result.candidates.find(c=>c.addr===base+delta);
    assert.equal(at(7n),undefined);
    assert.ok(at(6n));
    assert.equal(at(0n).strings,shared);
    assert.equal(at(2n).strings,shared);
    assert.equal(at(1n).strings[1],added);
    assert.deepEqual(shared.map(x=>x.text),['Score A','Score A','Score B']);
    assert.equal(at(0n).evidence.filter(e=>e.code==='fn-shape-site').length,1);
    assert.equal(at(0n).evidence.filter(e=>e.code==='fn-owner-class').length,1);
    assert.equal(at(0n).evidence.filter(e=>e.code==='fn-string-exclusive').length,1);
    assert.equal(at(2n).evidence.filter(e=>e.code==='fn-string-exclusive').length,2);
    assert.equal(at(1n).evidence.filter(e=>e.code==='fn-numeric').length,1);
    return result.candidates.map(c=>[c.addr,c.strings,c.evidence.map(e=>[e.code,e.strength,e.detail])]);
  };
  const before=getWasmCallCount('auto_function_merge');
  const actual=await run(true);
  assert.equal(getWasmCallCount('auto_function_merge'),before+2);
  assert.deepEqual(actual,await run(false));
});

test('REG-FN-MERGE native labels use one packet and owner replacements retain their position', async () => {
  const {autoFunctions}=await import('../js/analysis/auto-function-wasm.js');
  const goal=goalFromPreset('score');
  const label=text=>({text,users:1,score:1});
  const api=autoFunctions({},goal,[{addr:1n,strings:[label('Score 1')]},
    {addr:2n,strings:[label('Score 1')]},null,{addr:null}]);
  const count=getWasmCallCount('auto_function_labels');
  const owners=['Score','Score2','Score3'].map((className,i)=>({
    addr:1n,className,rankScore:1,via:'cxx-rtti',slotIndex:i,
  }));
  const candidates=[];
  api.mergeFunctions(api,{},goal,new Map(),owners,null,candidates,new Map());
  assert.equal(getWasmCallCount('auto_function_labels'),count+1);
  assert.equal(candidates.length,2);
  assert.deepEqual(candidates.map(c=>c.evidence[0].detail.text),['Score 1','Score 1']);
  assert.deepEqual(candidates[0].evidence.map(e=>e.code),['fn-string-exclusive','fn-owner-class']);
  assert.equal(candidates[0].evidence[1].detail.className,'Score3');
  assert.throws(()=>mode('js',()=>api.mergeFunctions(api,{},goal,new Map(),owners,null,[],new Map())),
    {code:'AUTO_WASM_REQUIRED'});
});

test('REG-FN-READ-ORDER freezes selected evidence before a getter edits live inputs',async()=>{
  const {pinpointFunction}=await import('../js/pinpoint/location-function.js');
  const {autoEvidence}=await import('../js/analysis/auto-fusion-wasm.js');
  const goal=goalFromPreset('score');
  for (const hook of ['strings','reason','label','sameRow','addr','inherited']) {
    const label=text=>({text,users:1,score:1});
    const shared=[label('Score 1')], added=label('Score 3');
    const original={text:'Score 1'}, numeric={value:5};
    const reasons=[{code:'string-ref',points:16,detail:original},{code:'numeric',points:17,detail:numeric}];
    function edit() {
      original.text='stale';
      if (hook==='sameRow') return;
      reasons.length=0;
      if (hook==='reason') shared.length=0;
      else Object.assign(shared[0],{text:'changed',users:2,score:0});
    }
    const first={addr:1n,reasons,strings:shared}, second={addr:2n,strings:[label('Score 2')]};
    if (hook==='strings') Object.defineProperty(second,'strings',{get(){edit();return [label('Score 2')];}});
    if (hook==='reason') second.reasons=[{get code(){edit();return 'numeric';},points:10}];
    if (hook==='addr') {
      let reads=0;
      Object.defineProperty(second,'addr',{get(){if (++reads===2) edit();return 2n;}});
    }
    if (hook==='inherited') Object.setPrototypeOf(second,{get vendor(){edit();return null;}});
    if (hook==='label') Object.defineProperty(second.strings[0],'score',{get(){edit();return 1;}});
    if (hook==='sameRow') Object.defineProperty(first,'strings',{get(){edit();return shared;}});
    const ranked=[first,second,{addr:1n,strings:[added]},{addr:3n,strings:shared}];
    const {candidates}=await pinpointFunction({goal,ranked,autoEvidence,autoWasm:true,shapeIndex:{byGoal:()=>[]}});
    const at=addr=>candidates.find(c=>c.addr===addr);
    assert.equal(at(1n).strings,shared);
    assert.equal(at(3n).strings,shared);
    assert.equal(shared.at(-1),added);
    const [ref,num,hit]=at(1n).evidence;
    assert.equal(ref.detail.text,'Score 1',hook);
    assert.equal(ref.detail.sourceKey,'string:Score 1');
    assert.equal(num.detail,numeric);
    assert.deepEqual([hit.detail.text,hit.detail.users,hit.lr],['Score 1',1,500]);
    assert.deepEqual(at(3n).evidence.filter(e=>e.code==='fn-string-exclusive').map(e=>e.detail.text),
      hook==='sameRow'?['Score 1','Score 3']:['Score 3']);
  }
});

test('REG-FN-READ-ORDER a strings getter can change the next label and merge key',async()=>{
  const {autoFunctions}=await import('../js/analysis/auto-function-wasm.js');
  const goal=goalFromPreset('score');
  const label=text=>({text,users:1,score:1});
  for (const [initial,next] of [[2n,2n],[2n,1n],[1n,2n],[2n,null]]) {
    const second={addr:initial,strings:[label('stale')]};
    const first={addr:1n,get strings(){
      second.addr=next;
      second.strings[0]=label(next===1n?'Score 2':'Score 1');
      return [label('Score 1')];
    }};
    const api=autoFunctions({},goal,[first,second,null,{addr:null}]);
    const count=getWasmCallCount('auto_function_labels');
    const candidates=[],byKey=new Map();
    api.mergeFunctions(api,{},goal,new Map(),[],null,candidates,byKey);
    assert.equal(getWasmCallCount('auto_function_labels'),count+(next==null?1:2));
    assert.deepEqual(candidates.map(c=>c.addr),next===2n?[1n,2n]:[1n]);
    assert.deepEqual(candidates.map(c=>c.evidence[0].detail.text),next===2n?['Score 1','Score 1']:['Score 1']);
    assert.deepEqual(byKey.get('1').strings.map(s=>s.text),next===1n?['Score 1','Score 2']:['Score 1']);
    assert.deepEqual([...byKey.keys()],next===2n?['1','2']:['1']);
  }
});

for (const hook of ['sel','className','metadata','vendor','confidence']) {
  test('PR #10193 reads candidate inputs in order for '+hook,async()=>{
    const {pinpointFunction}=await import('../js/pinpoint/location-function.js');
    const {autoEvidence}=await import('../js/analysis/auto-fusion-wasm.js');
    const label=text=>({text,users:1,score:1});
    const reason={code:'numeric',points:17}, detail={text:'Score 1'};
    const first={addr:1n,strings:[label('Score 1')],reasons:[reason,{code:'string-ref',points:14,detail}]};
    const second={addr:2n,strings:[label('Score 2')]};
    const owner={sel:'',className:'Box'};
    const merge=()=>{ second.addr=1n;return ''; };
    if (hook==='sel'||hook==='className') Object.defineProperty(owner,hook,{get:merge});
    if (hook==='metadata') Object.defineProperty(detail,hook,{enumerable:true,get:merge});
    if (hook==='vendor') Object.defineProperty(first,hook,{get(){reason.points=0;return null;}});
    if (hook==='confidence') first.vendor={get confidence(){reason.points=0;return 'high';}};
    const fields={ownerOf:addr=>addr===1n?owner:null};
    const {candidates}=await pinpointFunction({goal:goalFromPreset('score'),ranked:[first,second],
      fields,autoEvidence,autoWasm:true,shapeIndex:{byGoal:()=>[]}});
    const top=candidates.find(c=>c.addr===1n);
    assert.equal(top.evidence.find(e=>e.code==='fn-numeric').strength,0.68);
    if (hook==='vendor'||hook==='confidence') assert.equal(reason.points,0);
    else {
      assert.equal(candidates.length,1);
      assert.deepEqual(top.strings.map(s=>s.text),['Score 1','Score 2']);
    }
  });
}

test('REG-CALLER-VISITS native admission preserves the order of new duplicates and exact destination IDs', () => {
  function run(stage, ids, key, bytes=ids.length*4) {
    return runAutoBatch('auto_function_callers','hex_auto_function',bytes,(invoke,buffer,ptr)=>{
      const view=new Uint32Array(buffer,ptr,ids.length);
      view.set(ids);
      const used=invoke(ptr,bytes,stage,ids.length,key);
      return used<0 ? null : [used,...view.slice(0,used)];
    });
  }
  // IDs 0..5 were seeds. Both edges to 6 must reach stats before priority sorting.
  assert.deepEqual(run(18,[5,6,7,6,0],6),[3,1,2,3]);
  assert.deepEqual(run(18,[6,7,0],8),[0]);
  assert.equal(run(18,[7],6),null);
  assert.equal(run(18,[6],6,8),null);
  assert.deepEqual(run(19,[4,1,3],1),[0]);
  assert.equal(run(19,[4,1,3],2)[0],1);
});

test('REG-CALLER-VISITS native traversal waits for stats and site callbacks, then stops before reading later destinations',async()=>{
  const {autoFunctions}=await import('../js/analysis/auto-function-wasm.js');
  const {autoEvidence}=await import('../js/analysis/auto-fusion-wasm.js');
  const {WorkBudget}=await import('../js/platform/work-budget.js');
  const base=0xfedcba9876543200n, caller=base+6n, next=base+7n;
  const api=autoFunctions({},goalFromPreset('score'),[]);
  const candidates=Array.from({length:7},(_,i)=>api.build({addr:base+BigInt(i)}));
  const byKey=new Map(candidates.map(c=>[c.key,c]));
  const trace=[], reasons=[], budget=new WorkBudget({units:10});
  const {evidence}=await import('../js/evidence.js');
  const prior={to:0n}, target=candidates[6];
  target.evidence.push(evidence('fn-callee-match',1,prior),
    evidence('fn-callee-match',1,{get to(){throw new Error('past duplicate');}}));
  target.evidence[1]=new Proxy(target.evidence[1],{
    getOwnPropertyDescriptor(){assert.fail('probed the item after the duplicate');},
    get(){assert.fail('read the item after the duplicate');}
  });
  const program={
    callersOf(addr) {
      trace.push(addr);
      if (addr!==base) return [caller,next,base];
      return [base,base+1n,caller,{addr:caller,kind:'tail',get site(){
        trace.push('site');
        prior.to=base;
        return 99n;
      }}];
    },
    indirectCallersOf:addr=>addr===base ? [next] : [],
    functionRange:start=>({start,end:start+4n}),
    statsOf(start) { trace.push('stats:'+start);return {store:Number(trace.length===3)}; },
  };
  const opts={program,autoEvidence,callerWorkBudget:budget};
  const calls=getWasmCallCount('auto_function_callers');
  const result=api.callers(opts,api,candidates,byKey,reasons,()=>budget.used===2);
  assert.deepEqual(trace,[base,'stats:'+caller,'stats:'+caller,'stats:'+next,'site',base+1n]);
  assert.equal(target.evidence.length,2);
  assert.equal(target.edgeKind,'tail');
  assert.deepEqual(result.expanded.map(c=>c.addr),[next]);
  assert.equal(result.expanded[0].evidence[0].code,'fn-callee-candidate');
  assert.equal(result.partial,true);
  assert.deepEqual(reasons,['caller-cancelled']);
  assert.equal(budget.used,2);
  assert.ok(getWasmCallCount('auto_function_callers')>=calls+3);
  assert.throws(()=>mode('js',()=>api.callers(opts,api,candidates,byKey,[],()=>false)),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-CALLER-VISITS keeps code and destination types distinct on an incomplete page',async()=>{
  const {autoFunctions}=await import('../js/analysis/auto-function-wasm.js');
  const {autoEvidence}=await import('../js/analysis/auto-fusion-wasm.js');
  const api=autoFunctions({},goalFromPreset('score'),[]);
  const candidates=Array.from({length:7},(_,i)=>api.build({addr:BigInt(i+1)}));
  const byKey=new Map(candidates.map(c=>[c.key,c]));
  const {evidence}=await import('../js/evidence.js');
  const target=byKey.get('7'), reasons=[];
  target.evidence.push(evidence('fn-callee-match',1,{to:1}),
    evidence('fn-callee-candidate',1,{to:1n}),evidence('fn-callee-match',1,{to:2n}));
  const program={callersOf:addr=>{
    assert.equal(addr,1n);
    return Object.assign([7n,7n],{complete:false,incompleteReason:'query-limit'});
  }};
  const before=getWasmCallCount('auto_function_callers');
  const result=api.callers({program,autoEvidence},api,candidates,byKey,reasons,()=>false);
  assert.equal(target.evidence.length,4);
  assert.equal(target.evidence[3].code,'fn-callee-match');
  assert.equal(target.evidence[3].detail.to,1n);
  assert.deepEqual(result,{partial:true,expanded:[]});
  assert.deepEqual(reasons,['query-limit']);
  assert.equal(getWasmCallCount('auto_function_callers'),before+2);
});

test('REG-OWNER-COLUMNS joins currency and ordinary scopes without confusing goal IDs', async()=>{
  const {rankDictionary}=await import('../js/rank.js');
  const {automaticLookups}=await import('../js/analysis/auto-rank-lookup.js');
  const {scanLexicon}=await import('../js/analysis/auto-rank-text.js');
  const dict=rankDictionary();
  const names=['AdInventory','AdsManager','CoinViewController','Player','LayerShopPopup','API::CoinsResponse',
    'CurrencyLedger','Foo::lambda','Api::lambda::AdInventory','RequestCoins','Store::ScorePanel()','得点',''];
  const lookup=automaticLookups(dict);
  const columns=GOALS.map(g=>lookup.forGoal(goalFromPreset(g.id)));
  const {createPeripheralOwnerCheck,createContextOnlyOwnerCheck}=await import('../js/purpose-scope.js');
  const expected=scanLexicon(dict,names,16);
  const masks=scanLexicon(dict,names,21);
  assert.equal(new Set(masks.map(r=>r.index)).size,masks.length);
  assert.ok(masks.length>0 && masks.length<expected.length);
  const texts=Array.from({length:8193},(_,i)=>names[i%names.length]);
  const before=getWasmCallCount('auto_rank_text');
  assert.deepEqual(scanLexicon(dict,texts,21),texts.flatMap((_,i)=>{
    const row=masks.find(r=>r.index===i%names.length);
    return row ? [{...row,index:i}] : [];
  }));
  assert.equal(getWasmCallCount('auto_rank_text'),before+2);
  columns[0].preload(names,[],[]);
  const warmed=getWasmCallCount('auto_rank_text');
  for(const [id,column] of columns.entries()) {
    const goal=goalFromPreset(GOALS[id].id);
    const peripheral=createPeripheralOwnerCheck(goal), context=createContextOnlyOwnerCheck(goal);
    for(const [index,name] of names.entries()) {
      const flags=expected.find(r=>r.index===index && r.id===id)?.flags || 0;
      const mask=masks.find(r=>r.index===index);
      assert.equal(column.scope(name),flags);
      assert.equal(!!(mask?.flags&(1<<id)),peripheral(name));
      assert.equal(!!(mask?.length&(1<<id)),context(name));
    }
  }
  assert.equal(getWasmCallCount('auto_rank_text'),warmed);
  assert.throws(()=>scanLexicon(dict,names,21,1),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>scanLexicon(dict.subarray(0,3),names,21),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>mode('js',()=>scanLexicon(dict,names,21)),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-OWNER-COLUMNS classifies projected spellings once and follows mutable category links', async()=>{
  const {collectFieldCandidates}=await import('../js/pinpoint/candidates.js');
  const {lookupForAutoGoal}=await import('../js/goals.js');
  const goal=goalFromPreset('money',{autoWasm:true});
  rankCandidates({goal,sharedContext:prepareRankContext({autoWasm:true})});
  const owner=name=>({name,ivars:[{name:'_opaque',type:{kind:'int'},offset:8}],methods:[]});
  const first=owner('Player'), other=owner('OpaqueView');
  const fields={classes:new Map([[1,first],[2,other]]),classCount:2};
  const entry={name:first.name,category:'item'};
  const collect=()=>collectFieldCandidates(goal,{fields,map:{classes:[entry]}}).raw;
  const lookup=lookupForAutoGoal(goal);
  const [initial]=collect();
  assert.equal(initial.cls,first);
  assert.equal(initial.ctx.peripheralPurposeScope,false);
  const warmed=getWasmCallCount('auto_rank_text');
  assert.equal(lookup.scope(first.name),0);
  assert.equal(getWasmCallCount('auto_rank_text'),warmed);
  assert.equal(lookup.scope(other.name),32);
  assert.equal(getWasmCallCount('auto_rank_text'),warmed+1);
  entry.name=other.name;
  const [selected]=collect();
  assert.equal(selected.cls,other);
  assert.equal(selected.ctx.peripheralPurposeScope,true);
  other.name=entry.name='PlainObject';
  assert.equal(collect()[0].ctx.peripheralPurposeScope,false);
  const replacement=owner('AdInventory');
  fields.classes.set(2,replacement);
  entry.name=replacement.name;
  const [current]=collect();
  assert.equal(current.cls,replacement);
  assert.equal(current.ctx.peripheralPurposeScope,true);
});

test('REG-OWNER-COLUMNS retains field rule order, exact matches and independent weak columns', async()=>{
  const names=['coinBalance','coins','creditCard','storeKit','defaultCoins','userDefaultHP','scoreRecord',
    'coin','_m_Coins','hpMax','highScore','coolDown','coolCoin','isHealthCheck','cost','itemCount',
    '総HP','鍵','コイン','メダル','offence','resistance','rootDetect','setRootDetection','price_stone','api'];
  const rows=autoPresetFieldMatches(names);
  for(const {id} of GOALS) {
    const goal=goalFromPreset(id);
    for(const [i,name] of names.entries()) {
      const hit=matchField(goal,name);
      assert.deepEqual(rows.get(id).get(i),hit && {
        score:hit.score,term:hit.term,exact:hit.exact,role:hit.role,
      } || undefined,id+' '+name);
    }
  }
});

test('REG-OWNER-COLUMNS keeps late field rules, blocked occurrences and dynamic prefixes', async()=>{
  const {rankDictionary}=await import('../js/rank.js');
  const {encodeLexicon,scanLexicon}=await import('../js/analysis/auto-rank-text.js');
  const id=GOALS.length;
  const extra=[[0,id,'payload',8],[3,id,/blocked payload/],
    ...Array.from({length:1024},()=>[4,id,/unrelated/]),[4,id,/\bpayload\b/],
    [0,id+1,'optional',8],[4,id+1,/[xy]suffix/],
    [0,id+2,'embedded',8],[4,id+2,'\\b\0!']];
  const dictionary=Uint16Array.from([...rankDictionary(),...encodeLexicon(extra)]);
  const fields=['payload','blocked payload','blocked payload payload','xsuffix','ysuffix','apayload','x\0!'];
  const hits=scanLexicon(dictionary,fields,14).filter(r=>r.id>=id && r.id<=id+2);
  assert.deepEqual(hits.map(r=>[r.index,r.term,r.length]),[
    [0,'payload',1],[2,'payload',0],[3,'xsuffix',1],[4,'ysuffix',1],[6,'\0!',0],
  ]);
});

test('REG-RTTI-NO-RETRY: direct automatic seeding without a prepared batch stays native',()=>{
  const goal=goalFromPreset('money');
  const cxxRtti={classes:[{className:'Coin',methods:[{addr:1024n,slotIndex:0}]}]};
  const opts={cxxRtti,matchText,program:{functionRange:()=>({start:1024n,end:1280n})}};
  const manual=mode('js',()=>collectCxxRttiGoalSeeds(goal,opts));
  assert.ok(manual.length);
  for (const rttiGoals of [undefined,{}]) {
    const input={...opts,rttiGoals,autoWasm:true};
    mode('js',()=>assert.throws(()=>collectCxxRttiGoalSeeds(goal,input),{code:'AUTO_WASM_REQUIRED'}));
    assert.deepEqual(mode('auto',()=>collectCxxRttiGoalSeeds(goal,input)),manual);
  }
});

test('REG-RTTI-FREE: direct free queries use their own native class and owner column',()=>{
  const cxxRtti={classes:[
    {className:'FlamingoAbacus',methods:[{addr:1024n,slotIndex:0},2048n]},
    {className:'ZebraLedger',methods:[3072n]},
  ],byFunction:new Map([[1024n,{primaryOwner:'Base::Abacus'}],[2048n,{primaryOwner:'Other'}]])};
  const opts={cxxRtti,matchText,program:{functionRange:start=>({start,end:start+256n})}};
  const query=parseGoal('FlamingoAbacus');
  const manual=mode('js',()=>collectCxxRttiGoalSeeds(query,opts));
  assert.deepEqual(manual.map(s=>s.addr),[1024n]);
  mode('auto',()=>{
    const input={...opts,autoWasm:true};
    const before=getWasmCallCount('auto_rank_methods');
    assert.deepEqual(collectCxxRttiGoalSeeds(query,input),manual);
    assert.equal(getWasmCallCount('auto_rank_methods'),before+1);
    const rttiGoals=prepareRttiGoals(cxxRtti,GOALS,null,null,null,{autoWasm:true});
    const expanded={...parseGoal('Oriole'),raw:'Flamingo',words:['Abacus'],terms:[{word:'Ledger'}]};
    for (const goal of [query,parseGoal('ZebraLedger'),parseGoal('Flamingo Ledger'),expanded]) {
      assert.deepEqual(collectCxxRttiGoalSeeds(goal,{...input,rttiGoals}),collectCxxRttiGoalSeeds(goal,opts));
    }
    const unsupported={...query,extraTerms:[{word:'Abacus',weight:0.75}]};
    for (const goal of [parseGoal('"Abacus"'),{id:'unknown'},unsupported]) {
      assert.throws(()=>collectCxxRttiGoalSeeds(goal,input),{code:'AUTO_WASM_REQUIRED'});
    }
  });
  mode('js',()=>assert.throws(()=>collectCxxRttiGoalSeeds(query,{...opts,autoWasm:true}),
    {code:'AUTO_WASM_REQUIRED'}));
});

test('REG-RTTI-FREE: Bird ignores nonmatching substrings and unrelated preset hits',()=>{
  const goal=parseGoal('Bird');
  const classes=['Bird','Seabird','Birds','Birdwatcher','Coin'].map((className,i)=>({
    className,methods:[1024n+BigInt(256*i)],
  }));
  const opts={cxxRtti:{classes},matchText,program:{functionRange:start=>({start,end:start+256n})}};
  const manual=mode('js',()=>collectCxxRttiGoalSeeds(goal,opts));
  assert.deepEqual(manual.map(s=>s.className),['Bird']);
  assert.deepEqual(mode('auto',()=>collectCxxRttiGoalSeeds(goal,{...opts,autoWasm:true})),manual);
});

test('REG-RTTI-FREE: native weighted text and optional vendor conflicts preserve specificity',()=>{
  const classes=[{className:'FirebaseOriole',methods:[1024n]},{className:'FlamingoAbacus',methods:[2048n]}];
  const base={cxxRtti:{classes},matchText,program:{functionRange:start=>({start,end:start+256n})}};
  const prefix=parseGoal('Flamin');
  const synonym={...parseGoal('Oriole'),extraTerms:[{word:'Flamin',weight:1}]};
  for (const goal of [prefix,parseGoal('Oriole'),synonym]) {
    for (const vendors of [{},{vendorOf},{vendorOf,vendorConflicts}]) {
      const opts={...base,...vendors};
      const manual=mode('js',()=>collectCxxRttiGoalSeeds(goal,opts));
      assert.ok(manual.length);
      assert.deepEqual(mode('auto',()=>collectCxxRttiGoalSeeds(goal,{...opts,autoWasm:true})),manual);
    }
  }
});

test('REG-RTTI-FREE: context-sensitive casing and custom scorers cannot change scores silently',()=>{
  for (const [text,className,overrides] of [
    ['in','İn',{}],['in','I\u0307n',{}],['ος','ΟΣ',{}],
    ['Oriole','FirebaseOriole',{vendorOf,vendorConflicts:()=>false}],
    ['Oriole','FirebaseOriole',{vendorOf:()=>null}],
    ['Oriole','FirebaseOriole',{matchText:()=>assert.fail('manual text scorer')}],
  ]) {
    const opts={cxxRtti:{classes:[{className,methods:[1024n]}]},matchText,autoWasm:true,...overrides};
    mode('auto',()=>assert.throws(()=>collectCxxRttiGoalSeeds(parseGoal(text),opts),
      {code:'AUTO_WASM_REQUIRED'}));
  }
});

test('C9-003 method ranks reject non-finite sort keys before selecting seeds', () => {
  const ex = getHexEngineExports(), bytes = 2 * 84, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const wire = new DataView(ex.memory.buffer, ptr, bytes);
    function rank(size, specificity) {
      new Uint8Array(wire.buffer, ptr, bytes).fill(0);
      for (const i of [0, 1]) {
        wire.setBigUint64(i * 72, BigInt(i + 1), true);
        wire.setFloat64(i * 72 + 8, i ? specificity : 1, true);
        wire.setFloat64(i * 72 + 16, i ? size : 64, true);
      }
      return ex.hex_auto_rank_methods(ptr, bytes, 2, 0x80000000, 2, 2);
    }
    for (const bad of [NaN, Infinity, -Infinity]) {
      assert.equal(rank(bad, 1), -1);
      assert.equal(rank(64, bad), -1);
    }
    assert.equal(rank(64, Number.MAX_VALUE), -1);
    assert.equal(rank(128, 1), 2);
    assert.equal(wire.getFloat64(72 + 48, true), 1.35);
    assert.equal(wire.getUint32(144, true), 1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('C9-005 local function ranking requires a positive size and a valid callee count', () => {
  const ex = getHexEngineExports(), words = 2 * 16 + 1, ptr = ex.hex_engine_scratch_alloc(words * 8);
  try {
    const d = new Float64Array(ex.memory.buffer, ptr, words);
    function rank(size, calls, address = [0, 0, 0, 0]) {
      d.fill(0);
      d.set([0, size, calls, ...address], 16);
      return ex.hex_auto_function(ptr, d.byteLength, 14, 1, 0);
    }
    for (const bad of [0, -1, NaN, Infinity, -Infinity]) assert.equal(rank(bad, 0), -1);
    for (const bad of [-1, NaN, Infinity, -Infinity]) assert.equal(rank(64, bad), -1);
    for (let j = 0; j < 4; ++j) {
      const address = Array(4).fill(0xffffffff);
      address[j] = NaN;
      assert.equal(rank(64, 0, address), -1);
    }
    assert.equal(rank(64, 0, Array(4).fill(0xffffffff)), 1);
    assert.ok(Math.abs(d[16 + 5] - 6) < 1e-12);
    assert.equal(d[16 + 15], 1);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('C9-004 malformed pooled offsets leave the mask count and input intact', () => {
  const ex = getHexEngineExports(), bytes = 40 + 28 + 12 + 12 + 2, ptr = ex.hex_engine_scratch_alloc(bytes);
  try {
    const data = new Uint8Array(ex.memory.buffer, ptr, bytes);
    const offsets = new Uint32Array(data.buffer, ptr + 68, 3);
    const run = () => ex.hex_auto_rank_fields(ptr, bytes, 1, 1, 0, 2, 0x01c00000, 1, 0);
    data.fill(0);
    data[0] = 1;
    for (const invalid of [[1, 1, 1], [1, 0, 2]]) {
      offsets.set(invalid);
      const before = data.slice();
      assert.equal(run(), -1);
      assert.deepEqual(data, before);
    }
    offsets.set([1, 0, 1]);
    assert.equal(run(), 193);
  } finally { ex.hex_engine_scratch_reset(); }
});

// #10195: direct queries must keep the caller's terms and optional scorers.
function directPresetSeeds(goal, names, hooks, prepared = false) {
  const cxxRtti = {classes:names.map((className,i)=>({className,methods:[1024n+BigInt(i)*256n]}))};
  const opts = {cxxRtti,program:{functionRange:start=>({start,end:start+256n})},...hooks};
  const expected = mode('js',()=>collectCxxRttiGoalSeeds(goal,opts));
  const actual = mode('auto',()=>{
    const rttiGoals = prepared ? prepareRttiGoals(cxxRtti,GOALS,null,null,matchText,{autoWasm:true}) : null;
    return collectCxxRttiGoalSeeds(goal,{...opts,autoWasm:true,rttiGoals});
  });
  assert.deepEqual(actual,expected);
  return actual;
}

test('#10195 RTTI preset keeps typed, raw and expanded terms alongside stock patterns',()=>{
  const goal = {...parseGoal('money Flamingo'),raw:'Pelican',words:['Oriole'],terms:['Finch']};
  assert.equal(goal.id,'money');
  const names = ['Flamingo','Pelican','Oriole','Finch','Diamond','Wallet'];
  for (const prepared of [false,true]) {
    const seeds = directPresetSeeds(goal,names,{matchText,vendorOf,vendorConflicts},prepared);
    assert.equal(seeds.length,names.length);
  }
});

test('#10195 RTTI preset separates detection of vendors from conflict penalties',()=>{
  for (const hooks of [{},{vendorConflicts},{vendorOf},{vendorOf,vendorConflicts}]) {
    const seeds = directPresetSeeds(goalFromPreset('money'),['FirebaseMoney'],hooks);
    assert.equal(seeds.length,1);
  }
});

test('#10195 RTTI preset skips pattern-only hits when matchText is absent',()=>{
  const money = goalFromPreset('money');
  const names = ['Diamond','Money'];
  assert.equal(directPresetSeeds(money,names,{}).length,1);
  assert.equal(directPresetSeeds(money,names,{matchText}).length,2);
});

test('#10195 RTTI extra terms respect the preset exclusion spans',()=>{
  const seeds = directPresetSeeds(parseGoal('health Flamingo'),['healthcheck','healthkit','healthcare'],{matchText});
  assert.deepEqual(seeds.map(s=>s.className),['healthcare']);
});

test('#10195 prepared stock RTTI keeps implicit vendor and text policies',()=>mode('auto',()=>{
  const cxxRtti = {classes:['FirebaseMoney','Diamond'].map((className,i)=>({className,methods:[1024n+256n*BigInt(i)]}))};
  const goal = goalFromPreset('money');
  const rttiGoals = prepareRttiGoals(cxxRtti,GOALS,null,null,null,{autoWasm:true});
  const expected = collectCxxRttiGoalSeeds(goal,{cxxRtti,matchText,vendorOf,vendorConflicts});
  assert.equal(expected.length,2);
  assert.deepEqual(collectCxxRttiGoalSeeds(goal,{cxxRtti,rttiGoals}),expected);
}));

test('REG-NETWORK-CALL: direct API callers beat request labels even when the stub lies outside __text', () => {
  const names = ['CDBufferLoadRequest', '_send', 'resend', '_objc_msgSend$dataTaskWithRequest:completionHandler:', 'helper'];
  const addrs = [16n, 4096n, 4100n, 4104n, 4108n];
  const symbols = { addrs, names, symbolCount:names.length, nameAt:a => names[addrs.indexOf(a)],
    renames:new Map([[4108n, '_connect']]) };
  const program = {
    functionRange:a => ({start:a,end:a+8n}),
    callersOf:target => target === 4096n ? [{addr:32n,site:36n},{addr:32n,site:32n},{addr:512n,site:516n}]
      : target === 4104n ? [{addr:48n,site:52n}]
      : target >= 4100n ? [{addr:64n,site:68n}] : [],
    calleesOf:() => [], callCountOf:() => 0, statsOf:() => ({total:2,covered:true}),
  };
  const input = {strings:[], symbols, program, region:{vmAddr:16n,size:64n}, goal:goalFromPreset('network')};
  const manual = mode('js', () => rankCandidates(input));
  assert.deepEqual(manual.candidates.map(c => c.addr), [32n,48n,16n]);
  assert.equal(manual.candidates[0].reasons.length, 1);
  assert.deepEqual(manual.candidates[0].reasons[0].detail, { name:'_send', addr:4096n, site:36n });
  assert.deepEqual(mode('auto', () => rankCandidates({...input, autoWasm:true})), manual);
  assert.deepEqual(mode('auto', () => rankCandidates(input)), manual);
  assert.equal(rankCandidates({...input,goal:goalFromPreset('save')}).candidates.length, 0);
});

test('#10244 runtime goals admit stdlib and library state but exclude unrelated vendors', async () => {
  const {autoLocationSeeds} = await import('../js/analysis/auto-function-wasm.js');
  const ranked = ['stdlib','library','runtime','engine','analytics','system'].map(kind => ({vendor:{kind,confidence:'high'}}));
  const kept = text => autoLocationSeeds({...goalFromPreset('score'), text}, ranked).map(c => c.vendor.kind);
  assert.deepEqual(kept('score'), []);
  assert.deepEqual(kept('stdlib'), ['stdlib','library','runtime','engine']);
});

test('#10244 stdlib is a ranking signal without becoming a third-party SDK', async () => {
  const { rankVendorBatch } = await import('../js/vendors.js');
  const names = ['std::vector<int>::push_back', '__cxa_throw'];
  assert.deepEqual(autoVendorBatch(names, null), [null, null]);
  const hits = rankVendorBatch(names, null);
  assert.deepEqual(hits, names.map(name => vendorOf(name, null, { ranking:true })));
  for (const hit of hits) {
    assert.equal(hit.kind, 'stdlib');
    assert.equal(vendorConflicts('score', hit), true);
    assert.equal(vendorConflicts('score', hit, 'stdlib'), false);
  }
});

test('PR #10307: both exclusive and ordinary references identify the matched line', async () => {
  const {pinpointFunction} = await import('../js/pinpoint/location-function.js');
  const {autoEvidence} = await import('../js/analysis/auto-fusion-wasm.js');
  const {evidenceItem} = await import('../js/ui/result-evidence.js');
  const goal = goalFromPreset('score');
  const program = { functionsReferencing:() => [{addr:16n, site:20n}], callersOf:() => [],
    calleesOf:() => [], functionRange:() => null, callCountOf:() => 1 };
  for (const autoWasm of [false, true]) {
    const strings = [{addr:555n, text:'Menu\nTotal score'}];
    const ranked = mode(autoWasm ? 'auto' : 'js', () => rankCandidates({program,goal,strings,autoWasm})).candidates;
    const {candidates} = await pinpointFunction({goal,ranked,autoWasm,autoEvidence,shapeIndex:{byGoal:()=>[]}});
    for (const code of ['fn-string-ref', 'fn-string-exclusive']) {
      const row = candidates[0].evidence.find(e => e.code === code);
      assert.equal(row.detail.term, 'score');
      assert.match(evidenceItem(row).text, /Total score/);
      assert.doesNotMatch(evidenceItem(row).text, /Menu/);
    }
  }
});
