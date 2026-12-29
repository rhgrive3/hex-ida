/*
 * What the overview looks for, and which function it gives as the answer.
 * REG-MORE-QUANTITIES: magic points, ammunition, lives and supplies.
 * REG-NAMED-VALUE-FIRST: a value changed next to its name outweighs a loose text.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { GOALS, goalFromPreset, matchField, matchText, parseGoal } from '../js/goals.js';
import { autoPresetTextMatches, prepareRankContext, rankCandidates } from '../js/rank.js';
import { QUANTITIES, quantitiesOf } from '../js/analysis/quantity-words.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { pinpointFunction } from '../js/pinpoint.js';
import { VERDICT, pickWithFunction, pinStrength } from '../js/evidence.js';
import { compileGoal } from '../js/goalc.js';
import { __investigationInternalsForTests } from '../js/analysis/investigation-service.js';
import { createAutoControl } from '../js/analysis/auto-control-wasm.js';

const MORE = ['mp', 'ammo', 'lives', 'resource'];

test('REG-MORE-QUANTITIES: the overview has a goal for each, with its words', () => {
  for (const id of MORE) {
    assert.ok(GOALS.some(goal => goal.id === id), id);
    assert.ok(quantitiesOf(goalFromPreset(id)).length, id);
  }
  assert.deepEqual(quantitiesOf(goalFromPreset('resource')), ['food', 'fuel', 'resource']);
  assert.deepEqual(quantitiesOf(goalFromPreset('defense')), ['armor', 'shield']);
  for (const word of ['Ammunition', 'ammo', 'MP', 'mana', 'Lives', 'fuel', 'food', '弾薬', '残機', '魔力', '食料']) {
    assert.ok(quantitiesOf(compileGoal(word).goal).length, `typed ${word}`);
  }
  // Every goal named by a quantity exists, and a typed word opens the same one.
  for (const quantity of QUANTITIES) if (quantity.goal) assert.ok(goalFromPreset(quantity.goal), quantity.id);
  for (const [text, id] of [['弾薬', 'ammo'], ['残機', 'lives'], ['魔力', 'mp'], ['燃料', 'resource']]) {
    assert.equal(parseGoal(text).id, id, text);
  }
});

// The same line as the key of a table: 「average_damage_per_game」 was a text about attack.
test('REG-STATISTICS-TEXT: a key made of the words of a record line is left out too', () => {
  const texts = ['average_damage_per_game', 'total_hp_per_match', 'Average damage per game', 'damage_per_second', 'attack_total'];
  const hits = autoPresetTextMatches(texts);
  for (const [i, expected] of [false, false, false, true, true].entries()) {
    const id = texts[i].includes('hp') ? 'hp' : 'attack';
    assert.equal(!!matchText(goalFromPreset(id), texts[i]), expected, texts[i]);
    assert.equal(hits.get(id).has(i), expected, `engine ${texts[i]}`);
  }
});

test('REG-MORE-QUANTITIES: words of games match, formats and libraries do not', () => {
  const texts = [
    ['ammo', 'Ammo: %d', true], ['ammo', 'data/ammo.json', true], ['ammo', 'Bullet Physics SDK', false],
    ['mp', 'MP %d/%d', true], ['mp', 'not enough mana', true], ['mp', 'video/mp4', false], ['mp', 'MP3 decoder', false], ['mp', 'マナーモード', false],
    ['lives', 'Lives: %d', true], ['lives', 'extra life', true], ['lives', 'You have %d lives left', true], ['lives', 'the wizard who lives far away', false], ['lives', 'the file lives in %s', false], ['lives', 'olives', false],
    ['resource', 'fuel left', true], ['resource', '食料が足りません', true], ['resource', 'resource not found', false], ['resource', 'refueling', false],
  ];
  const hits = autoPresetTextMatches(texts.map(row => row[1]));
  for (const [i, [id, text, expected]] of texts.entries()) {
    assert.equal(!!matchText(goalFromPreset(id), text), expected, `${id} / ${text}`);
    assert.equal(hits.get(id).has(i), expected, `engine ${id} / ${text}`);
  }
  for (const [id, name] of [['ammo', '_ammoCount'], ['lives', 'm_lives'], ['mp', 'currentMp'], ['resource', 'fuel']]) {
    assert.ok(matchField(goalFromPreset(id), name), name);
  }
});

/*
 * cdogs-sdl, asc and xevil: the overview listed the function that adds
 * ammunition first (field-label 49 points), and gave another one, which only
 * mentions the word, as the answer. A text that one function uses weighed more
 * than the name of the value that changes.
 */
for (const autoWasm of [false, true]) {
  test(`REG-NAMED-VALUE-FIRST: the function that changes the named value is the answer (${autoWasm ? 'automatic' : 'manual'})`, async () => {
    const goal = goalFromPreset('ammo'), at = i => 0x100001000n + BigInt(i) * 0x100n, count = 1200;
    const addrs = Array.from({ length:count }, (_, i) => at(i));
    // 1 tells the player about the ammunition, 2 changes it for a caller that shows it.
    const strings = ['Not enough ammo', 'Ammo crate found'].map((text, i) => ({ addr:0x100900000n + BigInt(i) * 0x100n, text, byteLength:text.length }));
    const symbols = { addrs, names:addrs.map((_, i) => `sub_${i}`), symbolCount:count, functionCount:count, functionStartAt:a => a, nameAt:() => null, renames:new Map() };
    const program = { functionRange:start => ({ start, end:start + 0x40n }), calleesOf:() => [], callersOf:() => [], callCountOf:() => 1,
      functionsReferencing:a => strings.some(s => s.addr === a) ? [{ addr:at(1), site:at(1) }] : [],
      statsOf:() => ({ total:16, numeric:1, load:1, store:1, cmp:1, covered:true }) };
    const label = points => ({ addr:at(2), site:at(2) + 8n, reader:at(5), label:'ammo_%s', points, keyed:false, delegated:false });
    const form = (points, detail) => ({ addr:at(2), site:at(2) + 8n, points, detail:{ site:at(2) + 8n, adds:true, subtracts:false, assigns:false, ...detail } });
    const pin = async (named, change, detail) => {
      const input = { strings, symbols, program, limit:12 }, fieldLabels = named ? [label(named)] : [], valueForms = change ? [form(change, detail)] : [];
      const { candidates } = rankCandidates(autoWasm
        ? { goal, ...input, autoWasm, sharedContext:prepareRankContext({ ...input, fieldLabels:new Map([['ammo', fieldLabels]]), valueForms:new Map([['ammo', valueForms]]), autoWasm }) }
        : { goal, ...input, fieldLabels, valueForms });
      return { candidates, pin:await pinpointFunction({ goal, ranked:candidates, program, symbols, strings, functionCount:count, autoWasm, autoEvidence,
        ...(autoWasm ? { stringsByFunc:new Map([[at(1), strings]]), shapeIndex:{ byGoal:() => [], evidence:() => null } } : null) }) };
    };
    const strong = await pin(49, 50);
    assert.equal(strong.candidates[0].addr, at(2));
    assert.equal(strong.pin.candidates[0].addr, at(2));
    assert.equal(strong.pin.top.addr, at(2));
    assert.equal(strong.pin.runnerUp.addr, at(1));
    assert.equal(strong.pin.verdict, VERDICT.AMBIGUOUS, 'a label is an inference and settles nothing');
    assert.equal(strong.pin.namedValue, true);
    assert.equal(pinStrength(strong.pin), 0.5);
    // A faint label stays behind the text.
    for (const [note, ...args] of [
      // YWP: 「all_num_hp01_0_1_1」 is the picture of a number, set up next to another member.
      ['a name without a visible change', 55, 0],
      ['a change that a caller only shows next to a word', 0, 50, { text:'Ammo', where:'caller' }],
      ['a faint name', 6, 50], ['a faint change', 49, 8],
    ]) {
      const other = (await pin(...args)).pin;
      assert.equal(other.namedValue, undefined, note);
      assert.equal(other.top.addr, at(1), note);
    }
    // endless-sky and lgeneral: no text about it at all, so there was no answer.
    strings.length = 0;
    const alone = await pin(55, 44);
    assert.equal(alone.pin.top.addr, at(2));
    assert.equal(alone.pin.verdict, VERDICT.AMBIGUOUS);
    assert.equal((await pin(55, 0)).pin.verdict, VERDICT.NONE);
  });
}

/*
 * pioneer (fuel) and cdogs-sdl (ammunition): the function that changes the named
 * value was first, but a place at 0.97 that nothing settles was the answer.
 */
test('REG-NAMED-VALUE-FIRST: the named value goes before an unsettled place, not before a settled one or a better field', () => {
  const pin = (kind, probability, extra = {}) => ({ kind, verdict:'ambiguous', ...extra, top:{ fusion:{ identifying:1, verified:1, probability } } });
  const named = pin('function', 0.001, { namedValue:true });
  named.top.fusion.identifying = 0;
  // The overview (engine) and the manual search compare the three answers in the same order.
  const { beats } = __investigationInternalsForTests;
  const best = (place, field = null) => {
    const control = createAutoControl({ analyze() {}, fields:{ classCount:+!!field } }, 1);
    control.order([], { goals:[], stats:{} });
    const next = control.begin([1]);
    let task = next();
    for (const pin of [...(field ? [field] : []), place]) {
      assert.equal(task.mode, pin.kind);
      task = next(pin, 0);
    }
    assert.equal(task.mode, 'function');
    const automatic = next(named, 0).best.kind;
    const manual = pickWithFunction(beats, named, field, beats(place, field) ? place : field).kind;
    assert.equal(automatic, manual);
    return automatic;
  };
  const place = pin('location', 0.97), settled = pin('location', 0.9, { verdict:'likely' });
  assert.equal(best(place), 'function');
  assert.equal(best(settled), 'location');
  // The place beats the field and the function the place: the field was lost.
  assert.equal(best(place, pin('field', 0.6)), 'field');
  assert.equal(best(place, pin('field', 0.4)), 'function');
  assert.equal(best(settled, pin('field', 0.6)), 'location');
  assert.equal(pickWithFunction(beats, null, null, place), place);
});
