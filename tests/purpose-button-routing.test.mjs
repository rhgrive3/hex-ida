import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileGoal } from '../js/goalc.js';
import { GOALS, matchField, matchName, matchText } from '../js/goals.js';
import { rankCandidates } from '../js/rank.js';

test('a fixed purpose chooses its entity by id, not competing translated words', () => {
  const ambiguous = 'クールダウン・移動速度を判定する処理';
  assert.equal(compileGoal(ambiguous).goal.id, 'speed');
  const picked = compileGoal(ambiguous, { presetId: 'cooldown' });
  assert.equal(picked.entity.goal, 'cooldown');
  assert.equal(picked.goal.id, 'cooldown');
  assert.equal(picked.goal.isPreset, true);
  assert.equal(picked.action, 'check');
  assert.equal(picked.dataflow.shape, 'compare');
  assert.ok(picked.entity.terms.includes('cooldown'));
  assert.ok(!picked.entity.terms.includes('speed'));
  assert.ok(!picked.entity.terms.includes('interval'));
  assert.equal(matchName(picked.goal, 'renderInterval'), null);
  assert.equal(matchField(picked.goal, 'renderInterval'), null);
  assert.ok(matchName(picked.goal, 'recastDuration'));
  assert.throws(() => compileGoal('movement speed', { presetId: 'not-a-preset' }), { name:'RangeError', message:'goal-preset-unknown' });
});

test('medal count and score purposes keep separate evidence vocabularies in both languages', () => {
  for (const copy of ['where the medal count increases', 'メダルの所持数が増える処理']) {
    const medal = compileGoal(copy, { presetId: 'medal' });
    assert.equal(medal.goal.id, 'medal');
    assert.equal(medal.action, 'increase');
    assert.equal(medal.dataflow.shape, 'read-modify-write');
    assert.ok(matchName(medal.goal, 'updateMedalCount'));
    assert.ok(matchField(medal.goal, 'medalCount'));
    assert.equal(matchName(medal.goal, 'recordScore'), null);
    assert.equal(matchName(medal.goal, 'decorationMedallion'), null);
    assert.equal(matchName(medal.goal, 'updateCoinCount'), null);
    assert.equal(compileGoal(copy).goal.id, 'medal');
  }
  for (const copy of ['where score increases', 'スコアが増える処理']) {
    const score = compileGoal(copy, { presetId: 'score' });
    assert.equal(score.goal.id, 'score');
    assert.equal(score.action, 'increase');
    assert.ok(matchName(score.goal, 'updateScore'));
    assert.equal(matchName(score.goal, 'updateMedalCount'), null);
  }
});

test('Investigate and Quickstart purpose clicks preserve their preset id through compilation', () => {
  const ui = readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  const common = ui.slice(ui.indexOf('const commonGoals ='), ui.indexOf('hero.body.append(suggestions,'));
  for (const id of ['hp', 'attack', 'damage', 'money', 'item', 'score', 'medal', 'ads', 'purchase', 'cooldown', 'speed']) {
    assert.match(common, new RegExp("\\{ id: '" + id + "', label:"));
  }
  assert.doesNotMatch(common, /無敵・クールダウン|広告・課金/);
  assert.match(common, /goalPresetButton\(preset, [^\n]+\(\) => selectPreset\(preset\)\)/);
  assert.match(ui, /rememberQuery\(preset, app\);\s*runInvestigation\(app, preset\);/);
  assert.match(ui, /goalPresetButton\(preset, [^\n]+\(\) => runInvestigation\(app, preset\)\)/);
  assert.match(ui, /compileGoal\(investigation\.query, \{ presetId: investigation\.id \}\)/);
  assert.match(ui, /onClick: \(\) => \{ setInvestigationInput\(item\.query, item\.id \? item : null\); runInvestigation\(app, item\); \}/);
});

test('fixed gameplay operations are independent of translated button text', () => {
  for (const [id, operation, ja, en] of [
    ['hp', 'set', 'HPを書き換える処理', 'where HP is written'],
    ['attack', 'calculate', '攻撃力を決める・書き換える処理', 'where attack power is calculated or written'],
    ['damage', 'calculate', 'ダメージを計算して適用する処理', 'where damage is calculated and applied'],
    ['item', 'update', 'アイテム・所持品を増減する処理', 'where inventory items are changed'],
    ['cooldown', 'check', 'クールダウンを判定する処理', 'where cooldown is checked'],
    ['speed', 'set', '移動速度を設定する処理', 'where movement speed is set'],
  ]) {
    const left = compileGoal(ja, { presetId:id });
    const right = compileGoal(en, { presetId:id });
    assert.equal(left.action, operation);
    assert.equal(right.action, operation);
    assert.deepEqual(left.goal.expects, right.goal.expects);
    assert.deepEqual(left.expect, right.expect);
    assert.deepEqual(left.dataflow, right.dataflow);
    assert.deepEqual(left.context, right.context);
    assert.equal(left.event, right.event);
    assert.equal(left.fixedOperation, operation);
    assert.equal(compileGoal(ja).fixedOperation, undefined);
    if (operation === 'calculate') assert.deepEqual(left.expect.calls, []);
  }
  assert.equal(compileGoal('ガチャの結果を決める処理', { presetId:'gacha' }).action, 'decide');
});

test('battle funds is an explicit scope, without importing general wallet vocabulary', () => {
  assert.ok(!GOALS.some(g=>g.id==='battle-money'),'scoped goals must not participate in automatic overview budgets');
  for (const text of ['戦闘中のお金','where battle funds are changed','in-match cash']) {
    const q=compileGoal(text);
    assert.equal(q.goal.id,'battle-money');
    assert.equal(q.goal.extraTerms.length,0);
    assert.equal(matchName(q.goal,'GoldMembershipResult'),null);
    assert.equal(matchName(q.goal,'PremiumWalletAmount'),null);
    assert.ok(matchName(q.goal,'combatMoneyBalance'));
    for (const name of ['loginMoneyCheck','Shop::walletMoney','Telemetry::getMoney','PremiumMoneyCheckout'])
      assert.equal(matchName(q.goal,name),null,name);
    assert.ok(matchName(q.goal,'combatMoneyBalance').score>matchName(q.goal,'formatMoneyForLocale').score);
    assert.ok(matchName(q.goal,'grantCashback'));
  }
  for (const text of ['money','coins','wallet']) assert.equal(compileGoal(text).goal.id,'money');
  const fixed=compileGoal('where battle funds are changed',{presetId:'battle-money'});
  assert.equal(fixed.action,'update');
});

test('explicit resource names are matched as phrases, not separate words or fuzzy fields', () => {
  const q=compileGoal('"Supply Shard"');
  assert.deepEqual(q.entity.terms,['Supply Shard']);
  assert.equal(q.goal.id,'free');
  assert.deepEqual(q.goal.extraTerms,[]);
  assert.equal(q.missing.includes('action'),false);
  for(const name of ['SupplyShardAmount','supply_shard','supplyShardCounter','readSupplyshard']) assert.ok(matchName(q.goal,name),name);
  for(const name of ['supplyCount','shardCount','oversupplyShard','supplyshardprobe']) {
    assert.equal(matchName(q.goal,name),null,name);
    assert.equal(matchField(q.goal,name),null,name);
  }
  assert.ok(matchField(q.goal,'supplyShardAmount'));
  assert.ok(matchName(compileGoal('「星のかけら」').goal,'特別な星のかけらの残り'));
  assert.equal(matchName(compileGoal('「星のかけら」').goal,'星くずの残り'),null);
  assert.equal(matchName(compileGoal('"charge.*"').goal,'chargeEverything'),null);
  assert.equal(compileGoal('"gold"').goal.id,'free','quotation takes priority over expanded currency aliases');
});


test('quoted field identifiers preserve exact spelling without substring matches', () => {
  for (const name of ['medalCount', '_hp', 'HTTPStatus', 'm_resourceID']) {
    const goal = compileGoal('"' + name + '"').goal;
    assert.equal(matchField(goal, name)?.exact, true, name);
    assert.equal(matchField(goal, 'unrelated' + name + 'suffix'), null, name);
  }
});

test('quoted names respect Unicode identifier boundaries and canonical NFC/NFD equivalence', () => {
  const cal = compileGoal('"calibration"').goal;
  for (const bad of ['precalibration', 'écalibration', 'calibrationé', 'calibrationéProbe', 'calibration\u20DDProbe']) {
    assert.equal(matchText(cal, bad), null, bad);
    assert.equal(matchName(cal, bad), null, bad);
    assert.equal(matchField(cal, bad), null, bad);
  }
  assert.ok(matchName(cal, 'calibrationProbe'));

  const cafe = compileGoal('“Café”').goal;
  for (const good of ['Café', 'Cafe\u0301', 'CaféProbe', 'CaféReading', 'getCaféReading', 'Cafe\u0301Reading']) {
    assert.ok(matchText(cafe, good), good);
    assert.ok(matchName(cafe, good), good);
    assert.ok(matchField(cafe, good), good);
  }
  assert.ok(matchField(cafe, 'Cafe\u0301')?.exact);
  for (const bad of ['écafé', 'caféé', 'précafé']) {
    assert.equal(matchName(cafe, bad), null, bad);
    assert.equal(matchField(cafe, bad), null, bad);
  }

  const program = {
    functionsReferencing: () => [{ addr: 0x1000n, site: 0x1010n, kind: 'adrp' }],
    functionStartOf: a => a,
    functionRange: () => ({ start: 0x1000n, end: 0x1020n }),
    calleesOf: () => [],
    callersOf: () => [],
    callCountOf: () => 0,
    statsOf: () => ({ total: 10 }),
  };
  const rankedCal = rankCandidates({
    goal: cal,
    strings: [{ addr: 0x100n, text: '{calibration}' }],
    program,
    symbols: { addrs: [], names: [] },
  });
  assert.equal(rankedCal.candidates.length, 1);

  const rankedCafe = rankCandidates({
    goal: cafe,
    strings: [{ addr: 0x100n, text: 'Cafe\u0301' }],
    program,
    symbols: { addrs: [], names: [] },
  });
  assert.equal(rankedCafe.candidates.length, 1);
});
