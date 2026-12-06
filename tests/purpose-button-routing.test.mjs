import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileGoal } from '../js/goalc.js';
import { matchField, matchName } from '../js/goals.js';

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
  assert.throws(() => compileGoal('movement speed', { presetId: 'not-a-preset' }), RangeError);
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
  assert.match(ui, /onClick: \(\) => \{ input\.value = item\.query; runInvestigation\(app, item\); \}/);
});
