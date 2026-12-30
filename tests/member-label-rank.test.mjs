import test from 'node:test';
import assert from 'node:assert/strict';
import { compileGoal } from '../js/goalc.js';
import { goalFromPreset } from '../js/goals.js';
import { prepareRankContext, rankCandidates } from '../js/rank.js';
import { VERDICT, evidence, evidenceInfo, fuse, isIdentifying } from '../js/evidence.js';
import { pinpointFunction } from '../js/pinpoint.js';
import { proofText, reasonText } from '../js/narrate.js';
import { lang, setLang } from '../js/i18n.js';
import { ProgramIndex } from '../js/program.js';
import { SymbolIndex } from '../js/symbols.js';
import { formatCandidateReason } from '../js/ui/panels/investigation.js';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';
import { createAutoControl } from '../js/analysis/auto-control-wasm.js';
import { autoFunctions } from '../js/analysis/auto-function-wasm.js';
import { investigationServiceFor } from '../js/analysis/investigation-service.js';
import { collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { quantitiesOf } from '../js/analysis/quantity-words.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { Program, STATE, TEXTS, op } from './helpers/state-key-program.mjs';

const TOP = 55;                                          // points of the best writer
const PLAYER = STATE + 0x10n, ENEMY = STATE + 0x20n;     // global object pointers
const addReg = (d, n, m) => (0x0b000000 | m << 16 | n << 5 | d) >>> 0;
const near = (actual, expected, note) => assert.ok(Math.abs(actual - expected) < 1e-6, `${note ?? ''} ${actual} != ${expected}`);

/** Functions that work on an object in x0, or behind a global pointer. */
class Objects extends Program {
  object(slot) { return slot == null ? [] : [op.adrp(8, slot), op.ldr(0, 8, Number(slot & 4095n))]; }
  /** draw("text", object->field) */
  show(name, text, offset, slot) {
    return this.fn(name, this.object(slot), op.ldrw(1, 0, offset), this.literalKey(text), op.bl('draw'), op.ret);
  }
  /** object->field += n */
  gain(name, ...offsets) {
    return this.fn(name, offsets.map(o => [op.ldrw(9, 0, o), addReg(9, 9, 1), op.strw(9, 0, o)]), op.ret);
  }
  /** callee(object, n) for each callee */
  pass(name, slot, ...callees) {
    return this.fn(name, op.mov(20, 1), callees.map(c => [this.object(slot), op.mov(1, 20), op.bl(c)]), op.ret);
  }
  /** Unrelated functions, so that the ones around them are far apart. */
  others(n, offset) {
    for (let i = 0; i < n; ++i) this.fn(`other${this.list.length}`, offset == null ? op.nop : op.ldrw(9, 0, offset), op.ret);
    return this;
  }
}
async function rankProgram(p, quantity) {
  const input = p.fn('draw', op.nop, op.ret).build();
  const index = await collectFieldLabels(input);
  const rows = new Map((await index.rank([quantity])).map(r => [input.name(r.addr), r]));
  return { rows, index, input, points:name => rows.get(name)?.points ?? 0 };
}

test('REG-MEMBER-ROLE: a limit is half a label of the quantity, not none', async () => {
  const p = new Objects().show('purse', 'gold', 0x40).show('limits', 'max_gold', 0x144).gain('earn', 0x40).gain('raise', 0x144);
  for (const text of ['体力', '最大体力', 'maxHp', 'HPBar', 'ship', 'gold mine']) p.text(text);
  // Code must refer to a text before the engine looks at it.
  p.fn('texts', p.strings.map(s => [p.literalKey(s.text), op.bl('draw')]), op.ret);
  const { index, points } = await rankProgram(p, 'money');
  const weight = (id, text) => index.labels.get(id).find(l => index.texts[l.text] === text)?.weight;
  assert.deepEqual(['gold', 'max_gold', 'gold mine'].map(t => weight('money', t)), [1, 0.5, 1]);
  assert.deepEqual(['体力', '最大体力', 'HPBar', 'maxHp', 'ship'].map(t => weight('hp', t)), [1, 0.5, 1, 0.5, undefined]);
  near(points('earn'), TOP);
  near(points('raise'), TOP / 2);
});

test('REG-MEMBER-ASSET: the name of a picture, a sound or a film is a weaker label than a name', async () => {
  const p = new Objects(), texts = ['medal_get000.mamodel', 'sounds/medal.wav', 'all_num_medal01_0_3_1', 'medal_get', 'player.medal', 'medal2', 'Medals: %d', 'title.mp4', 'theme.mp3', 'mp_panel'];
  for (const text of texts) p.text(text);
  p.fn('texts', p.strings.map(s => [p.literalKey(s.text), op.bl('draw')]), op.ret);
  const { index } = await rankProgram(p, 'medal');
  const weight = (id, text) => index.labels.get(id).find(l => index.texts[l.text] === text)?.weight;
  const near = (value, expected, text) => assert.ok(Math.abs(value - expected) < 1e-6, `${text}: ${value}`);
  for (const [text, expected] of [['medal_get000.mamodel', .4], ['sounds/medal.wav', .4], ['all_num_medal01_0_3_1', .4], ['medal_get', 1], ['player.medal', 1], ['medal2', 1], ['Medals: %d', 1]]) near(weight('medal', text), expected, text);
  assert.deepEqual(['title.mp4', 'theme.mp3', 'mp_panel'].map(text => weight('mp', text)), [undefined, undefined, 1]);
});

test('REG-MEMBER-CAMEL: the words of a joined name count like those of a separated one', async () => {
  const p = new Objects().show('purse', 'Gold', 0x40).show('panel', 'btnClearUpperGold', 0x144).gain('earn', 0x40).gain('press', 0x144);
  const pairs = [['btnClearUpperGold', 'btn_clear_upper_gold'], ['playerGoldText', 'player_gold_text'], ['heroGold', 'hero_gold'], ['GOLDIcon', 'gold icon']];
  for (const text of pairs.flat()) p.text(text);
  p.fn('texts', p.strings.map(s => [p.literalKey(s.text), op.bl('draw')]), op.ret);
  const { index, points } = await rankProgram(p, 'money');
  const weight = text => Math.round(index.labels.get('money').find(l => index.texts[l.text] === text)?.weight * 100);
  assert.deepEqual(pairs.map(pair => pair.map(weight)), [[45, 45], [80, 80], [100, 100], [100, 100]]);
  near(points('earn'), TOP);
  near(points('press'), TOP * .45, 'a widget name was worth as much as the word "Gold"');
});

test('REG-MEMBER-RARE: an offset that every class has links only nearby functions', async () => {
  const p = new Objects().show('a', 'gold', 8).show('b', 'coins', 0x30c).gain('close', 8)
    .others(75, 8).gain('common', 8).gain('rare', 0x30c);
  const { points } = await rankProgram(p, 'money');
  near(points('rare'), TOP);
  assert.ok(points('common') < points('rare') / 3, `common ${points('common')}`);
  assert.ok(points('close') > points('common') * 2, `close ${points('close')}`);
});

test('REG-MEMBER-FOCUS: changing one counter outranks resetting thirty fields', async () => {
  const many = Array.from({ length:29 }, (_, i) => 0x100 + 4 * i);
  const p = new Objects().show('status', 'Exp', 0x38).gain('new_level', 0x38, ...many).gain('add_exp', 0x38);
  const { points } = await rankProgram(p, 'exp');
  near(points('add_exp'), TOP);
  // Still a writer of the field.
  assert.ok(points('new_level') > 0 && points('new_level') < TOP / 2, `new_level ${points('new_level')}`);
});

test('REG-MEMBER-PASSED: a global object is followed through arguments until two objects meet', async () => {
  const p = new Objects().show('status', 'Exp', 0x38, PLAYER).others(70)
    // Placed before their callers: they learn their object in a later round.
    .fn('relay', op.bl('relayed_gain'), op.ret).fn('mixed', op.bl('mixed_gain'), op.ret)
    .pass('play', PLAYER, 'player_gain', 'shared_gain', 'relay', 'mixed').pass('fight', ENEMY, 'enemy_gain', 'shared_gain', 'mixed');
  for (const name of ['player_gain', 'relayed_gain', 'enemy_gain', 'shared_gain', 'mixed_gain', 'uncalled_gain']) p.gain(name, 0x38);
  const { points } = await rankProgram(p, 'exp');
  near(points('player_gain'), TOP);
  near(points('relayed_gain'), TOP);
  assert.ok(points('uncalled_gain') > 0 && points('uncalled_gain') < TOP * 0.8, `uncalled ${points('uncalled_gain')}`);
  for (const name of ['enemy_gain', 'shared_gain', 'mixed_gain']) near(points(name), points('uncalled_gain'), name);
});

test('REG-MEMBER-PASSED: a second object still counts when it arrives through seven functions', async () => {
  const p = new Objects().show('status', 'Exp', 0x38, PLAYER).others(70);
  // Each step stands before its caller, so one round moves the object one step.
  for (let i = 0; i < 7; ++i) p.fn(`step${i}`, op.bl(i ? `step${i - 1}` : 'leaf'), op.ret);
  p.pass('play', PLAYER, 'leaf').pass('fight', ENEMY, 'step6').gain('leaf', 0x38).gain('uncalled_gain', 0x38);
  const { points } = await rankProgram(p, 'exp');
  near(points('leaf'), points('uncalled_gain'));
});

test('REG-MEMBER-KEYED: set(key, get(key) + n) updates a value that has no field', async () => {
  const p = new Objects(), key = () => p.literalKey('money');
  p.fn('add_money', op.mov(19, 0), key(), op.bl('get'), addReg(1, 0, 19), key(), op.bl('set'), op.ret)
    .fn('reset', op.movw(1, 0), key(), op.bl('set'), op.ret)
    .fn('peek', key(), op.bl('get'), op.ret)
    .fn('get', op.nop, op.ret).fn('set', op.nop, op.ret);
  const { rows, points } = await rankProgram(p, 'money');
  assert.deepEqual([...rows.keys()], ['add_money']);
  assert.equal(rows.get('add_money').keyed, true);
  near(points('add_money'), TOP);
  // One callee for the key: this prints a sum, it stores nothing.
  const q = new Objects();
  q.fn('print_sum', op.mov(19, 0), op.bl('get'), addReg(1, 0, 19), q.literalKey('money'), op.bl('print'), op.ret)
    .fn('get', op.nop, op.ret).fn('print', op.nop, op.ret);
  assert.equal((await rankProgram(q, 'money')).rows.size, 0);
});

test('REG-MEMBER-SCALE: writers compare with the best of their program, faint pairs stay faint', async () => {
  const only = async (text, ...code) => {
    const p = new Objects().show('status', text, 0x40).others(70).fn('writer', ...code, op.ret);
    return (await rankProgram(p, 'money')).points('writer');
  };
  const add = [op.ldrw(9, 0, 0x40), addReg(9, 9, 1), op.strw(9, 0, 0x40)];
  near(await only('gold', add), TOP);
  near(await only('You have %d gold in your bag', add), TOP);
  const faint = await only('You found %d pieces of gold in the old chest', op.strw(1, 0, 0x40));
  assert.ok(faint > 0 && faint < TOP / 2, `faint ${faint}`);
});

const base = 0x100000000n, at = i => base + BigInt(i * 64);
function world(names, text = null) {
  const addrs = names.map((_, i) => at(i));
  const index = a => addrs.indexOf(a);
  const string = text && { addr:TEXTS, text, byteLength:text.length };
  return {
    strings:string ? [string] : [],
    symbols:{ addrs, names, symbolCount:names.length, functionCount:names.length, funcs:BigUint64Array.from(addrs), gen:1,
      nameAt:a => names[index(a)] ?? null, functionStartAt:a => addrs.findLast(x => x <= a) ?? null },
    program:{ statsComplete:true, functionRange:a => ({ start:a, end:a + 64n }), calleesOf:() => [],
      // The first function refers to the text.
      functionsReferencing:a => string && a === string.addr
        ? Object.assign([{ addr:at(0), site:at(0) + 8n, kind:'load' }], { complete:true }) : [],
      callersOf:() => [], callsOf:() => [], stringsOf:() => [], callCountOf:() => 0,
      statsOf:() => ({ total:16, numeric:0, cmp:0, store:0, covered:true }) },
  };
}
const row = (i, points, extra = {}) => ({ addr:at(i), site:at(i) + 16n, points, label:'score', keyed:false, reader:at(9), ...extra });
const manual = (goal, w, fieldLabels, stateKeys = null) => rankCandidates({ goal, ...w, stateKeys, fieldLabels }).candidates;
const automatic = (goal, w, fieldLabels, stateKeys = null) => rankCandidates({ goal, ...w, autoWasm:true,
  sharedContext:prepareRankContext({ ...w, stateKeys, fieldLabels:new Map([[goal.id, fieldLabels]]), autoWasm:true }) }).candidates;

for (const [engine, rank] of [['manual', manual], ['automatic', automatic]]) {
  test(`REG-MEMBER-ONCE: a label the function reads itself is paid once, ${engine} ranking`, () => {
    const goal = goalFromPreset('score'), w = world(['sub_0', 'sub_40'], 'score %d now');
    const use = { addr:at(1), site:at(1), points:56, writes:true, updates:true, serializer:false, named:1, writers:1 };
    const stateKeys = { complete:true, items:[{ key:'score', uses:[use] }] };
    const screen = (points, reader) => {
      const candidates = rank(goal, w, [row(0, points, { reader })], stateKeys);
      const c = candidates.find(x => x.addr === at(0));
      const sum = code => c.reasons.reduce((n, r) => n + (r.code === code ? r.points : 0), 0);
      return { first:candidates[0].addr, score:c.score, text:sum('string-ref'), label:sum('field-label') };
    };
    const own = screen(39, at(0));
    assert.ok(own.text > 17, `the text alone is worth ${own.text}`);
    assert.deepEqual([own.first, own.score, own.label], [at(1), 39, 39 - own.text]);
    // Text shown by another function is separate evidence.
    const other = screen(39, at(9));
    assert.deepEqual([other.first, other.score, other.label], [at(0), 39 + own.text, 39]);
    // Worth less than the text: nothing to add, nothing to take away.
    const less = screen(10, at(0));
    assert.deepEqual([less.score, less.label], [own.text, 0]);
  });
}

test('REG-MEMBER-ONCE: a name match halves the text, so only that half was paid', () => {
  const goal = goalFromPreset('score'), w = world(['addScore', 'sub_40'], 'score %d now');
  const label = rank => rank(goal, w, [row(0, 39, { reader:at(0) })]).find(c => c.addr === at(0))
    .reasons.find(r => r.code === 'field-label').points;
  assert.ok(Math.abs(label(automatic) - label(manual)) <= 1, `${label(automatic)} ${label(manual)}`);
});

test('automatic ranking without a prepared context keeps the labels', () => {
  const goal = goalFromPreset('score'), w = world(['sub_0', 'sub_40']);
  const found = rankCandidates({ goal, ...w, autoWasm:true, fieldLabels:new Map([['score', [row(0, 39)]]]) }).candidates;
  assert.deepEqual(found.map(c => [c.addr, c.score]), [[at(0), 39]]);
});

test('a field label and a state key are one hint in both engines', () => {
  const goal = goalFromPreset('score'), w = world(['getScore', 'sub_40', 'sub_80']);
  const use = (i, points) => ({ addr:at(i), site:at(i), points, writes:true, updates:true, serializer:false, named:1, writers:1 });
  const stateKeys = { complete:true, items:[{ key:'score', uses:[use(1, 56), use(2, 18)] }] };
  const view = candidates => candidates.map(c => [c.addr, c.score, c.reasons.map(r => [r.code, r.points, r.detail?.label ?? null])]);
  const rows = [row(1, 40), row(2, 40)];
  const result = manual(goal, w, rows, stateKeys);
  assert.deepEqual(view(automatic(goal, w, rows, stateKeys)), view(result));
  const codes = i => result.find(c => c.addr === at(i)).reasons.map(r => [r.code, r.points]);
  assert.deepEqual(codes(1), [['state-key', 56]]);
  assert.deepEqual(codes(2), [['field-label', 40]]);
  // Without the rows there is no candidate at all.
  assert.ok(!manual(goal, w, []).some(c => c.addr === at(2)));
});

const asked = q => quantitiesOf(compileGoal(q).goal);
test('REG-QUANTITY-HEAD: the last noun of an English phrase is what the question asks for', () => {
  for (const [q, id] of [['level', 'level'], ['player level', 'level'], ['gold amount', 'money'], ['time limit', 'time'],
    ['maximum time limit', 'time'], ['経験値', 'exp'], ['所持金を増やす', 'money']]) assert.deepEqual(asked(q), [id], q);
  for (const q of ['logger level reader', 'health check', 'gold mine map', 'coinCount', 'healthCheck', 'score_table', '"level"']) {
    assert.deepEqual(asked(q), [], q);
  }
  // Both words name the quantity. A longer word is another word.
  for (const [q, id] of [['gold coins', 'money'], ['cash money', 'money'], ['exp experience', 'exp']]) assert.deepEqual(asked(q), [id], q);
  for (const q of ['マナーモード', 'ダイヤル', 'ライフサイクル']) assert.deepEqual(asked(q), [], q);
  // A purpose button may cover several quantities.
  assert.deepEqual(quantitiesOf(goalFromPreset('level')), ['exp', 'level']);
});

test('REG-QUANTITY-WORDS: a question in Japanese finds the English name', () => {
  const found = (q, name) => manual(compileGoal(q).goal, world([name]), null).length > 0;
  const words = [['弾薬', 'ammo'], ['残弾', 'ammo'], ['残機', 'lives'], ['食料', 'food'], ['評判', 'reputation'],
    ['名声', 'fame'], ['マナ', 'mana'], ['魔力', 'mana'], ['シールド', 'shield']];
  for (const [q, name] of words) {
    assert.ok(found(q, name), `${q} finds ${name}`);
    assert.ok(!found(q, 'banner'), `${q} does not find everything`);
  }
  assert.ok(!found('マナー', 'mana'), 'manners are not mana');
  assert.ok(!found('mp3 player', 'mana'));
});

test('REG-MEMBER-COMPOUND: a word that only contains a quantity is another word', async () => {
  const ids = q => quantitiesOf(compileGoal(q).goal);
  for (const [q, want] of [['ライフルの残弾', ['ammo']], ['ドライフルーツ', []], ['ライフサイクル', []], ['マナーモード', []], ['ダイヤル', []],
    ['エンドポイント', []], ['チェックポイント', []], ['hit points', ['hp']], ['magic points', ['mp']], ['spell points', ['mp']],
    // Controls: the plain words, alone and inside a phrase.
    ['ライフ', ['hp']], ['ライフを増やす', ['hp']], ['マナ', ['mp']], ['ダイヤ', ['gem']], ['ポイント', ['points']],
    ['ライフルとライフ', ['hp']], ['ハードライフ', ['hp']], ['hit  points', ['hp']], ['skill points', ['points']], ['player hit points', ['hp']], ['mana points', ['mp']]]) assert.deepEqual(ids(q), want, q);
  const labels = async (quantity, texts) => {
    const p = new Objects();
    texts.forEach((text, i) => p.show(`show${i}`, text, 0x20 + 4 * i));
    const { index } = await rankProgram(p, quantity);
    return index.labels.get(quantity).map(l => index.texts[l.text]).sort();
  };
  assert.deepEqual(await labels('hp', ['ライフル', 'ライフサイクル開始', 'ドライフルーツ', 'ライフ', 'ライフルのライフ', 'シールドライフ']),
    ['シールドライフ', 'ライフ', 'ライフルのライフ'].sort());
  assert.deepEqual(await labels('mp', ['マナーモード', 'マナ']), ['マナ']);
  assert.deepEqual(await labels('gem', ['ダイヤル', 'ダイヤ']), ['ダイヤ']);
  assert.deepEqual(await labels('time', ['タイムライン', '残り時間']), ['残り時間']);
  assert.deepEqual(await labels('points', ['エンドポイント', 'ポイント']), ['ポイント']);
});

test('REG-MEMBER-TECH-LEVEL: the level of a log or an allocator is not a level in the game', async () => {
  const program = texts => { const p = new Objects(); texts.forEach((text, i) => p.show(`show${i}`, text, 0x20 + 4 * i)); return p; };
  const labels = async texts => {
    const { index } = await rankProgram(program(texts), 'level');
    return index.labels.get('level').map(l => index.texts[l.text]).sort();
  };
  const real = ['Level', 'level', 'StageLv', 'PROG_clearLowerLevel', 'rhgr_level', 'Lv%d', 'low_level_alloc level', 'follow level',
    'prevLevel', 'prev_level', 'gainOneLevel'];
  assert.deepEqual(await labels([...real, 'low_level_alloc.cc', 'i < prev->levels', 'api_level', 'logLevel', 'too few levels in Next()',
    'zoom level', 'LOG_LEVEL']), [...real].sort());
  const ids = q => quantitiesOf(compileGoal(q).goal);
  for (const [q, want] of [['log level', []], ['api level', []], ['level', ['level']], ['player level', ['level']], ['Level', ['level']]])
    assert.deepEqual(ids(q), want, q);
});

test('REG-MEMBER-MANY: one text that names many quantities does not stop the overview', async () => {
  const text = 'HP:%d MP:%d EXP:%d Gold:%d Food:%d Ammo:%d';
  for (const automatic of [false, true]) {
    const input = new Objects().show('status', text, 0x20).gain('earn', 0x20).fn('draw', op.nop, op.ret).build();
    const index = await collectFieldLabels({ ...input, automatic });
    for (const id of ['hp', 'mp', 'exp', 'money', 'food', 'ammo']) assert.equal(index.labels.get(id).length, 1, id);
    assert.deepEqual((await index.rank(['hp'])).map(r => input.name(r.addr)), ['earn']);
  }
});

test('a medal label belongs to the medal button', () => {
  assert.deepEqual(quantitiesOf(goalFromPreset('medal')), ['medal']);
});

test('one question can be cancelled without spoiling the index for the next', async () => {
  const { index, input } = await rankProgram(new Objects().show('status', 'Gold', 0x20).gain('earn', 0x20), 'money');
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(index.rank(['money'], stop.signal), { name:'AbortError' });
  await assert.rejects(index.leads(['money'], stop.signal), { name:'AbortError' });
  assert.deepEqual((await index.rank(['money'], new AbortController().signal)).map(r => input.name(r.addr)), ['earn']);
});

const LABEL_ROW = { code:'field-label', points:40, detail:{ label:'karma', site:4n, keyed:false, reader:8n } };
test('a field label is an inference that cannot name the value', async () => {
  const code = 'fn-field-label';
  assert.equal(evidenceInfo(code)?.kind, 'inference');
  assert.equal(isIdentifying(code), false);
  assert.equal(fuse([evidence(code)], { candidates:20 }).identifying, 0);
  // Automatic Reasons stage.
  const built = autoFunctions({ functionCount:1000 }, goalFromPreset('score'), []).build({ addr:1n, reasons:[LABEL_ROW] });
  assert.deepEqual(built.evidence.map(e => [e.code, e.kind, !!e.id, e.detail.label]), [[code, 'inference', false, 'karma']]);
  // Manual pinpoint: the best row of a tiny program still settles nothing.
  const goal = goalFromPreset('score'), w = world(['sub_0', 'sub_40']);
  const pin = await pinpointFunction({ goal, ranked:manual(goal, w, [row(1, 55)]), ...w, functionCount:2 });
  assert.equal(pin.candidates[0].addr, at(1));
  assert.ok(pin.candidates[0].evidence.some(e => e.code === code));
  assert.equal(pin.verdict, VERDICT.NONE);
});

test('static label evidence does not take the shared checks of a stronger goal', () => {
  const entry = (id, ...list) => ({ goal:{ id }, ranked:{ matchedStrings:[], notes:[],
    candidates:list.map(([score, label]) => ({ score, reasons:label ? [{ code:'field-label', points:label }] : [] })) } });
  const entries = [entry('a', [81, 55], [20, 0]), entry('b', [50, 0])];
  const control = createAutoControl({ analyze() {} }, entries.length);
  assert.deepEqual(control.order(entries, { goals:[], stats:{} }).ordered.map(e => e.goal.id), ['b', 'a']);
});

test('the reason is worded in Japanese and English, and as a guess', () => {
  const previous = lang();
  try {
    for (const [language, own, guess] of [['ja', /[ぁ-ん]/, /推定/], ['en', /^[^ぁ-んァ-ヶ一-龥]+$/, /infer/]]) {
      setLang(language);
      for (const keyed of [false, true]) {
        const detail = { ...LABEL_ROW.detail, keyed };
        for (const text of [reasonText({ code:'field-label', detail }), proofText({ code:'fn-field-label', detail }),
          formatCandidateReason({ code:'field-label', detail })]) {
          assert.match(text, /karma/);
          assert.match(text, own);
          if (!keyed) assert.match(text, guess);
        }
      }
      assert.match(formatCandidateReason({ code:'field-label', detail:{} }), own);
    }
  } finally { setLang(previous); }
});

test('hex_member_rank rejects a malformed header or size', () => {
  const call = (op, header, bytes, size = bytes, shift = 0) => runAutoBatch('member_rank', 'hex_member_rank', bytes + 8, (run, buffer, ptr) => {
    new Uint8Array(buffer, ptr, bytes + 8).fill(0);
    new Uint32Array(buffer, ptr, 8).set(header);
    return { code:run(ptr + shift, size, op) };
  }).code;
  // Smallest valid block of each operation: no rows, only the fixed tables.
  const valid = [[0, [0, 0, 0, 0], 32], [1, [0, 0, 0], 32 + 16384 * 4], [2, [0, 1], 48], [3, [0, 1], 48],
    [4, [0, 0, 0], 32], [5, [0], 64], [6, [0, 0, 0], 32]];
  for (const [op, header, bytes] of valid) {
    assert.equal(call(op, header, bytes), 0, `op ${op}`);
    assert.ok(call(op, header, bytes, bytes - 8) < 0, `op ${op} short`);
    assert.ok(call(op, header, bytes, bytes + 8) < 0, `op ${op} long`);
    assert.ok(call(op, header, bytes, bytes, 4) < 0, `op ${op} unaligned`);
    for (const i of header.keys()) {
      const wrong = header.slice(); wrong[i] = 0xffffffff;
      assert.ok(call(op, wrong, bytes) < 0, `op ${op} header ${i}`);
    }
  }
  assert.ok(call(0, [0], 32, 0) < 0);
  assert.ok(call(7, [0], 32) < 0, 'unknown operation');
  // An edge to a function that is not there.
  assert.equal(call(2, [1, 1, 0, 0, 0, 0, 0, 0], 64), 0);
  assert.ok(call(2, [1, 2], 64 + 8) < 0);
});

/** A program with one label behind `extra` other texts, read through the real string index. */
function appOf(extra, textBytes = 0x10000) {
  const p = new Objects();
  for (let i = 0; i < extra; ++i) p.text(`t${String(i).padStart(4, '0')}`);
  return appFor(p.show('status', 'coins', 0x40).gain('earn', 0x40).others(3).fn('draw', op.nop, op.ret), textBytes);
}
/** `shift` moves the whole image; its code only uses relative addresses. */
function appFor(p, textBytes = 0x10000, shift = 0n) {
  const input = p.build(), blob = new Blob([input.codeBytes]);
  for (const [name, addr] of input.at) input.at.set(name, addr + shift);
  input.symbols.funcs = input.symbols.funcs.map(f => f + shift);
  const regions = input.regions.map(r => r.exec ? { ...r, size:BigInt(input.codeBytes.length) }
    : r.cstrings ? { ...r, size:BigInt(textBytes) } : r).map(r => ({ ...r, vmAddr:r.vmAddr + shift }));
  const state = { regions, sliceIndex:0, architecture:'arm64' };
  const symbols = new SymbolIndex({ funcs:[...input.symbols.funcs], regions });
  const app = {
    symbols, fields:null, program:null, imageBase:0x100000000n + shift, codeRegion:() => regions[0],
    store:{ get:key => state[key] ?? null }, ensureShapes:async () => null, ensureRecognition:async () => null,
    analysisQueries:{ snapshot:async () => ({ snapshotId:'synthetic' }), binaryInfo:async () => ({}) },
    backend:{ gen:1, file:{ size:blob.size, slice:(a, b) => blob.slice(a, b) },
      async strings({ regionId, limit, maxBytes }) {
        const all = regionId === 'str' ? input.strings.map(s => ({ ...s, addr:s.addr + shift, offset:Number(s.addr - TEXTS), byteLength:s.text.length })) : [];
        return { results:all.slice(0, limit), scannedBytes:maxBytes, capped:all.length > limit, complete:all.length <= limit };
      } },
  };
  installSharedAppArtifacts(app);
  const service = investigationServiceFor(app);
  const program = new ProgramIndex({ regions }, symbols, regions[0]);
  service.buildProgram = async () => app.program = program;
  return { service, input };
}

test('REG-SMALL-STRING-BATCH: the overview of a small image sees a label behind the first batch', async () => {
  const { service, input } = appOf(2100);
  const { report, context } = await service.overview();
  assert.equal(context.strings.complete, true);
  assert.ok(context.strings.some(s => s.text === 'coins'));
  // From the text to the automatic ranking, in one run.
  const money = report.goals.find(g => g.goal.id === 'money');
  const earn = money?.candidates.find(c => c.addr === input.at.get('earn'));
  const reason = earn?.reasons.find(r => r.code === 'field-label');
  assert.equal(reason?.detail.label, 'coins');
  assert.equal(reason.points, TOP);
});

test('REG-SMALL-STRING-BATCH: the overview of a large image keeps the bounded first batch', async () => {
  const large = 5 * 1024 * 1024;
  assert.equal((await appOf(10, large).service.overview()).context.strings.complete, false);
  // A question still reads all of it.
  const question = await appOf(10, large).service.investigate(goalFromPreset('money'), {});
  assert.equal(question.context.strings.complete, true);
});

const PARTIAL = 'state-keys-partial';
test('REG-MEMBER-CUT: a question with too many labels does not mark the next one', async () => {
  const p = new Objects().show('vital', 'hp', 0x50).gain('heal', 0x50).fn('draw', op.nop, op.ret);
  for (let i = 0; i < 4097; ++i) p.show(`shop${i}`, 'gold', 0x40);
  const { service, input } = appFor(p);
  const ask = async q => (await service.investigate(compileGoal(q).goal, { budget:{ pinpoint:0 } })).ranked;
  const first = await ask('体力'), many = await ask('お金'), again = await ask('体力');
  assert.ok(first.candidates.some(c => c.addr === input.at.get('heal') && c.reasons.some(r => r.code === 'field-label')));
  assert.ok(!first.notes.includes(PARTIAL));
  assert.ok(many.notes.includes(PARTIAL), 'the cut itself is reported');
  // REG-PARTIAL-REASON: with the amount, and not beside a complete answer.
  assert.equal(many.coverageGaps.storedValues.questions, 1);
  assert.equal(first.coverageGaps, undefined);
  assert.deepEqual(again.notes, first.notes);
  // The overview asks for every purpose at once, and says so too.
  assert.ok((await service.overview()).report.notes.includes(PARTIAL));
  assert.deepEqual((await ask('体力')).notes, first.notes);
});

test('REG-MEMBER-ADDRESS: an image above 2^53 reports that its labels were not read', async () => {
  const program = () => new Objects().show('status', 'coins', 0x40).gain('earn', 0x40).others(3).fn('draw', op.nop, op.ret);
  for (const [shift, partial] of [[0n, false], [0xfffffff007004000n - 0x100000000n, true]]) {
    const { service, input } = appFor(program(), 0x10000, shift);
    const { ranked } = await service.investigate(compileGoal('コイン').goal, { budget:{ pinpoint:0 } });
    const found = ranked.candidates.some(c => c.addr === input.at.get('earn') && c.reasons.some(r => r.code === 'field-label'));
    assert.deepEqual([found, ranked.notes.includes(PARTIAL)], [!partial, partial]);
    assert.equal((await service.overview()).report.notes.includes(PARTIAL), partial);
  }
});

test('an index that lost part of a function is reported by a question and by the overview', async () => {
  const p = new Objects().show('status', 'coins', 0x40).gain('earn', 0x40).fn('draw', op.nop, op.ret)
    .gain('wide', ...Array.from({ length:1025 }, (_, i) => 0x100 + 4 * i));
  const { service } = appFor(p);
  const { ranked } = await service.investigate(compileGoal('コイン').goal, { budget:{ pinpoint:0 } });
  const { report } = await service.overview();
  for (const result of [ranked, report]) {
    assert.ok(result.notes.includes(PARTIAL));
    // REG-PARTIAL-REASON (tests/partial-reason.test.mjs): one function, known in part.
    assert.deepEqual(result.coverageGaps.storedValues, { largeFunctions:0, partialFunctions:1, codeBytes:0, rows:0, questions:0 });
  }
});

test('a cancelled question stops inside the label index, which still serves the next one', async () => {
  const { service, input } = appOf(10);
  const goal = compileGoal('コイン').goal, options = { budget:{ pinpoint:0 } };
  await service.investigate(goal, options);
  const index = await service.stateEvidence.labels.value;
  for (const method of ['rank', 'leads']) {
    const stop = new AbortController(), own = index[method];
    let seen = null;
    index[method] = function (quantities, signal, cut) { seen = signal; stop.abort(); return own.call(this, quantities, signal, cut); };
    try { await assert.rejects(service.investigate(goal, { ...options, signal:stop.signal }), { name:'AbortError' }); }
    finally { delete index[method]; }
    assert.equal(seen?.aborted, true, method);
  }
  const { candidates } = await service.investigate(goal, options);
  assert.ok(candidates.some(c => c.addr === input.at.get('earn') && c.reasons.some(r => r.code === 'field-label')));
});

test('building the label index can be cancelled while it follows pointers and reads texts', async () => {
  // Each pass over many texts or calls lets other work run, and looks at the signal then.
  const p = new Objects().show('status', 'coins', 0x40, PLAYER).gain('earn', 0x40).pass('play', PLAYER, 'earn').fn('draw', op.nop, op.ret);
  const input = p.build();
  let checks = 0;
  const signal = { aborted:false, throwIfAborted() { ++checks; } };
  assert.ok(await collectFieldLabels({ ...input, signal }));
  const total = checks;
  assert.ok(total >= 3, `${total}`);
  for (let at = 1; at <= total; ++at) {
    let n = 0;
    const stop = { aborted:false, throwIfAborted() { if (++n === at) throw new DOMException('stop', 'AbortError'); } };
    await assert.rejects(collectFieldLabels({ ...input, signal:stop }), { name:'AbortError' }, `check ${at}`);
  }
});

test('a manual question ranks the writer of a labelled field, and the engine is optional only there', async () => {
  const { service, input } = appOf(10);
  const { candidates } = await service.investigate(compileGoal('コイン').goal, {});
  const label = candidates.find(c => c.addr === input.at.get('earn'))?.reasons.find(r => r.code === 'field-label');
  assert.equal(label?.detail.label, 'coins');
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.equal(await collectFieldLabels(input), null);
    await assert.rejects(collectFieldLabels({ ...input, automatic:true }), { code:'AUTO_WASM_REQUIRED' });
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
});
