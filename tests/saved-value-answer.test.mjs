/** REG-SAVED-VALUE-ANSWER: the place that the program saves under a matching name is the answer. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { VERDICT } from '../js/evidence.js';
import { preferSavedValue } from '../js/analysis/saved-value-answer.js';
import { collectStateKeys } from '../js/analysis/state-key-wasm.js';
import { compileGoal } from '../js/goalc.js';
import { rankCandidates } from '../js/rank.js';
import { findingCodeSite } from '../js/ui/finding-site.js';
import { Program, helper, op, FILLER, STATE, inlineKey } from './helpers/state-key-program.mjs';
import { buildGoalCandidateSummary, findGoalHighlightLines } from '../js/ui/function-analysis-presentation.js';
import { collectReport, reportHtml, reportMarkdown } from '../js/ui/investigation-report.js';
import { savedPlace } from '../js/ui/auto-report-view.js';
import { describeStrongestAnswer } from '../js/ui/panels/investigation.js';

const goal = { id:'money', expects:{ numeric:true, store:true } };
const use = (addr, more = {}) => ({ addr, site:addr + 0x40n, points:50, writes:true, serializer:false, ...more });
const item = (key, offset, uses, more = {}) => ({ key, uses, place:{ base:0x9000n, offset, size:4, indirect:false, ...more } });
const row = (addr, score, key, more = {}) => ({ addr, score, reasons:[{ code:'state-key', points:score, detail:{ key, site:addr + 0x40n, writes:true, serializer:false, ...more } }] });
const field = (verdict) => ({ kind:'field', verdict, top:{ kind:'field', className:'AdBanner', field:{ name:'coin' }, offset:8 } });
const items = [item('coin', 24, [use(0x300n), use(0x100n), use(0x200n, { serializer:true }), use(0x400n, { writes:false })]), item('gem', 32, [use(0x500n)])];
const prefer = (pin, ranked, evidence = { stateKeys:{ items } }, g = goal) => preferSavedValue(pin, g, ranked, evidence);

test('an undecided field with a matching name gives way to the saved value and its write', () => {
  const pin = prefer(field(VERDICT.AMBIGUOUS), [row(0x100n, 60, 'coin'), row(0x500n, 20, 'gem')]);
  assert.equal(pin.kind, 'location');
  assert.equal(pin.verdict, VERDICT.LIKELY);
  assert.deepEqual([pin.top.base, pin.top.offset, pin.top.savedAs], ['0x9000', 24n, 'coin']);
  // The ranked function first, other writers next, the loader of the save file last, readers never.
  assert.deepEqual(pin.top.sites.map(s => [s.addr, s.firstStore]), [[0x100n, 0x140n], [0x300n, 0x340n], [0x200n, 0x240n]]);
  assert.equal(describeStrongestAnswer({}, goal, pin).title, '0x9000 + 0x18');
});

test('REG-SAVED-VALUE-FORM: a row that ranks by a label and a form does not hide the saved value', () => {
  const formed = { addr:0x800n, score:123, reasons:[{ code:'field-label', points:55, detail:{ label:'coin' } }, { code:'value-form', points:50, detail:{ adds:true, answers:true } }] };
  const said = { addr:0x900n, score:80, reasons:[{ code:'string-ref', points:20, detail:{} }] };
  const answer = { kind:'function', verdict:VERDICT.AMBIGUOUS, namedValue:true, top:{ addr:0x800n } };
  const pin = prefer(answer, [formed, row(0x100n, 60, 'coin')]);
  assert.deepEqual([pin.kind, pin.verdict, pin.top.savedAs, pin.top.sites[0].addr], ['location', VERDICT.LIKELY, 'coin', 0x100n]);
  assert.equal(prefer(null, [formed, row(0x100n, 60, 'coin'), row(0x500n, 58, 'gem')]).verdict, VERDICT.AMBIGUOUS, 'its rival still counts');
  // Texts, a name or a class before it are other evidence, and no key is no saved value.
  assert.equal(prefer(answer, [formed, said, row(0x100n, 60, 'coin')]), answer);
  assert.equal(prefer(answer, [formed]), answer);
  assert.equal(prefer(null, []), null);
});

test('a rival place and an unnamed shared timer stay undecided', () => {
  assert.equal(prefer(null, [row(0x100n, 60, 'coin'), row(0x500n, 58, 'gem')]).verdict, VERDICT.AMBIGUOUS);
  const timer = { addr:0x700n, site:0x740n, shared:true, writes:true, place:{ base:0x9100n, offset:4, size:4, indirect:true } };
  const ranked = [{ addr:0x700n, score:48, reasons:[{ code:'countdown', points:48, detail:{ site:0x740n, shared:true, total:1 } }] }];
  const pin = prefer(null, ranked, { countdowns:{ rows:[timer] } });
  assert.deepEqual([pin.verdict, pin.top.base, pin.top.offset, pin.top.savedAs, pin.top.sites[0].firstStore], [VERDICT.AMBIGUOUS, '*(0x9100)', 4n, null, 0x740n]);
  assert.equal(prefer(null, ranked, { countdowns:{ rows:[{ ...timer, writes:false }] } }), null);
});

test('a key with punctuation is taken as it is', () => {
  for (const key of ['high_score', 'coin.v2', 'a+b (c)', 'x/y-[1]']) {
    const own = [item(key, 24, [use(0x100n)])], ask = text => ({ ...goal, text });
    assert.equal(prefer(null, [row(0x100n, 60, key)], { stateKeys:{ items:own } }, ask(key)).verdict, VERDICT.LIKELY, key);
    assert.equal(prefer(null, [row(0x100n, 60, key)], { stateKeys:{ items:own } }, ask(`enemy ${key}`)).verdict, VERDICT.AMBIGUOUS, key);
  }
});

test('a write to another part of the saved cell is not a write of the answer', () => {
  const cell = [item('coin', 0x180, [use(0x100n, { at:0, width:4 }), use(0x200n, { at:4, width:4, points:90 }), use(0x300n, { at:0, width:8, points:10 }), use(0x400n, { at:2, width:2, points:40 }), use(0x500n, { points:5 })], { size:8 })];
  const pin = prefer(null, [row(0x100n, 60, 'coin')], { stateKeys:{ items:cell } });
  assert.deepEqual([pin.top.offset, pin.top.size], [0x180n, 4]);
  assert.deepEqual(pin.changeSites.map(site => site.addr), [0x100n, 0x400n, 0x300n, 0x500n]);
});

test('the engine decides, and without it there is no answer', () => {
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => prefer(null, [row(0x100n, 60, 'coin')]), { code:'AUTO_WASM_REQUIRED' });
  } finally { if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous; }
});

test('what is proven or named stays, and a routine is not answered with a value', () => {
  const ranked = [row(0x100n, 60, 'coin')];
  for (const pin of [field(VERDICT.LIKELY), field(VERDICT.CONFIRMED), { kind:'location', verdict:VERDICT.CONFIRMED, top:{} }, { kind:'function', verdict:VERDICT.LIKELY, top:{} }])
    assert.equal(prefer(pin, ranked), pin);
  assert.equal(prefer({ kind:'location', verdict:VERDICT.LIKELY, top:{ base:'x19' } }, ranked).top.savedAs, 'coin');
  assert.equal(prefer(null, ranked, undefined, { id:'purchase', expects:{ call:true } }), null);
  assert.equal(prefer(null, [row(0x200n, 60, 'coin', { serializer:true })]), null);
  assert.equal(prefer(null, [row(0x400n, 60, 'coin', { writes:false })]), null);
  assert.equal(prefer(null, [{ addr:0x900n, score:80, reasons:[] }, ...ranked]), null);
});

test('the function view calls it a write and marks the write, not the first line', () => {
  const pinpoint = prefer(null, [row(0x100n, 60, 'coin')]);
  const context = { goal, pinpoint, functionAddr:0x100n };
  assert.match(buildGoalCandidateSummary(context).fieldOperations[0].text, /\[0x9000\+0x18\] (?:へ 4 バイト書き込む)|^Writes 4 bytes to \[0x9000\+0x18\]/);
  const lines = ['void sub_100(void* a1)  // 0x100', '{', '    v1 = sub_80(a1);', '    v2 = sub_90(v1 + 24, 1);', '}'];
  assert.deepEqual(findGoalHighlightLines(lines, context), [3]);
});

test('the exported report lists the place, its function and the write', () => {
  const pinpoint = prefer(null, [row(0x100n, 60, 'coin')]);
  assert.deepEqual(savedPlace(pinpoint.top), { label:'0x9000 + 0x18', write:'0x140', addr:0x100n });
  assert.equal(savedPlace({ kind:'location', base:'x19', offset:8n }), null);
  const app = { store:{ get:() => null }, symbols:{ nameAt:() => 'addCoin' }, lastGoalContext:{ goal, pinpoint } };
  const model = collectReport(app);
  assert.equal(model.findings.length, 1);
  assert.match(reportMarkdown(model, { ja:true }), /0x9000 \+ 0x18 \(`0x100`\).*「coin」として保存される値 \/ 書き込む命令: 0x140/);
  assert.match(reportHtml(model, { ja:false }), /0x9000 \+ 0x18[^]*Saved as (?:"|&quot;)coin(?:"|&quot;)[^]*Writing instruction: 0x140/);
});

test('the engine names the bytes that the instruction writes, not the whole cell', async () => {
  // A value at +0x180 is saved with its mask at +0x184. One function writes only the mask.
  const p = new Program();
  helper(p);
  p.fn('save', op.subSp(0x40), [...FILLER, ['coin', 0x180]].map(([k, o]) => [op.adrp(8, STATE), op.ldrw(9, 8, o), op.ldrw(12, 8, o + 4), inlineKey(k), op.bl('helper')]), op.addSp(0x40), op.ret);
  p.bump('reseed', 0x184);
  const input = p.build(), stateKeys = await collectStateKeys(input);
  const coin = stateKeys.items.find(row => row.key === 'coin'), write = coin.uses.find(row => row.writes);
  assert.deepEqual([coin.place.size, write.at, write.width], [8, 4, 4]);
  const { top } = prefer(null, [{ addr:write.addr, score:60, reasons:[{ code:'state-key', points:56, detail:{ key:'coin', site:write.site, writes:true } }] }], { stateKeys });
  assert.equal(BigInt(top.base) + top.offset, coin.place.base + BigInt(coin.place.offset) + 4n);
  assert.equal(top.size, 4);

  // Both halves are written, the mask first: the value is still the answer.
  const both = new Program();
  helper(both);
  both.fn('save', op.subSp(0x40), [...FILLER, ['coin', 0x180]].map(([k, o]) => [op.adrp(8, STATE), op.ldrw(9, 8, o), op.ldrw(12, 8, o + 4), inlineKey(k), op.bl('helper')]), op.addSp(0x40), op.ret);
  both.bump('earn', 0x184, 0x180);
  const earn = (await collectStateKeys(both.build())).items.find(row => row.key === 'coin').uses.find(row => row.writes);
  assert.deepEqual([earn.at, earn.width], [0, 4]);
});

// REG-SAVED-VALUE-PARTS (PR #10232)
test('a function that writes both parts is a writer of either part, once and at the write that counts', async () => {
  const p = new Program();
  helper(p);
  p.fn('save', op.subSp(0x40), [...FILLER, ['coin', 0x180]].map(([k, o]) => [op.adrp(8, STATE), op.ldrw(9, 8, o), op.ldrw(12, 8, o + 4), inlineKey(k), op.bl('helper')]), op.addSp(0x40), op.ret);
  p.bump('mask', 0x184);
  p.bump('both', 0x180, 0x184);
  p.bump('value', 0x180);
  const stateKeys = await collectStateKeys(p.build());
  const coin = stateKeys.items.find(row => row.key === 'coin'), writes = coin.uses.filter(row => row.writes);
  assert.equal(writes.length, 3);
  const both = writes.find(row => row.parts.length), others = writes.filter(row => row !== both);
  assert.deepEqual([both.at, both.width, both.parts.map(part => [part.at, part.width, part.site > both.site])], [0, 4, [[4, 4, true]]]);
  assert.ok(writes.every(row => row.writers === 3), 'a part is no further writer');
  const answer = write => prefer(null, [{ addr:write.addr, score:60, reasons:[{ code:'state-key', points:56, detail:{ key:'coin', site:write.site, writes:true } }] }], { stateKeys });
  const mask = others.find(row => row.at === 4), value = others.find(row => row.at === 0);
  assert.deepEqual(answer(mask).changeSites.map(s => [s.addr, s.firstStore]), [[mask.addr, mask.site], [both.addr, both.parts[0].site]]);
  assert.deepEqual(new Map(answer(value).changeSites.map(s => [s.addr, s.firstStore])), new Map([[value.addr, value.site], [both.addr, both.site]]));
  assert.equal(answer(both).top.offset, answer(value).top.offset);
});

// REG-SAVED-VALUE-PARTS (PR #10232)
test('a wider write at the same start is a writer of the second part, whichever comes first', async () => {
  for (const wideFirst of [false, true]) {
    const p = new Program(), narrow = op.strw(9, 8, 0x180), wide = op.str(10, 8, 0x180);
    helper(p);
    p.fn('save', op.subSp(0x40), [...FILLER, ['coin', 0x180]].map(([k, o]) => [op.adrp(8, STATE), op.ldrw(9, 8, o), op.ldrw(12, 8, o + 4), inlineKey(k), op.bl('helper')]), op.addSp(0x40), op.ret);
    p.bump('mask', 0x184);
    p.fn('both', p.field(0x180), op.addw(9, 9, 1), op.mov(10, 9), wideFirst ? [wide, narrow, wide] : [narrow, wide, wide], op.ret);
    const stateKeys = await collectStateKeys(p.build());
    const writes = stateKeys.items.find(row => row.key === 'coin').uses.filter(row => row.writes);
    const mask = writes.find(row => row.at === 4), both = writes.find(row => row.at === 0);
    assert.equal(writes.length, 2);
    assert.deepEqual([both.width, both.parts.map(part => [part.at, part.width, part.site - both.site])], wideFirst ? [8, []] : [4, [[0, 8, 4n]]]);
    const pin = prefer(null, [{ addr:mask.addr, score:60, reasons:[{ code:'state-key', points:56, detail:{ key:'coin', site:mask.site, writes:true } }] }], { stateKeys });
    assert.deepEqual(pin.changeSites.map(s => [s.addr, s.firstStore]), [[mask.addr, mask.site], [both.addr, both.site + (wideFirst ? 0n : 4n)]]);
  }
});

test('an address below its base is folded, a pointed-to one keeps its sign', () => {
  const at = more => savedPlace(prefer(null, [row(0x100n, 60, 'coin')], { stateKeys:{ items:[item('coin', -8, [use(0x100n)], more)] } }).top).label;
  assert.equal(at(), '0x8FF8 + 0x0');
  assert.equal(at({ indirect:true }), '*(0x9000) - 0x8');
});

test('a question that asks for more than the saved value, or a weak vote, stays undecided', () => {
  const verdict = (text, key = 'coin') => {
    const asked = compileGoal(text).goal, stateKeys = { items:[item(key, 24, [use(0x100n)])] };
    return preferSavedValue(null, asked, [row(0x100n, 60, key)], { stateKeys }).verdict;
  };
  for (const [text, key] of [['コインが増える場所'], ['コインを増やしたい'], ['コインの数'], ['where coins increase'], ['add coin'], ['コイン'], ['スコアが加算される', 'score'],
    ['経験値が増える処理', 'exp'], ['メダルを獲得する処理', 'medal'], ['HP', 'hp'],
    ['コインを増やしてください'], ['コインを増やす方法'], ['コインを増やす関数はどこですか？'], ['コインを使う処理'], ['所持金を変更したい'], ['スコアを上げたい', 'score'], ['HPを回復する処理', 'hp'],
    ['レベルアップ処理', 'level'], ['スタミナを消費する処理', 'stamina'], ['how to get more coins'], ['where is the score updated', 'score'], ['spend stamina', 'stamina'], ['level up', 'level'], ["where a player gets coins"], ['player1', 'player1']]) assert.equal(verdict(text, key), VERDICT.LIKELY, text);
  for (const [text, key] of [['敵のHP', 'hp'], ['enemy hp', 'hp'], ['ボスの体力', 'hp'], ['コインの最大値'], ['max coin'], ['coin cost'], ['2PのHP', 'hp'], ['プレイヤー2のHP', 'hp'], ['フレンドのスコア', 'score'], ['next level', 'level'], ['player 2 hp', 'hp'], ['レベルアップに必要な経験値', 'exp']]) assert.equal(verdict(text, key), VERDICT.AMBIGUOUS, text);
  const weak = [{ ...row(0x100n, 50, 'coin') }];
  weak[0].reasons[0].points = 4;
  assert.equal(prefer(null, weak).verdict, VERDICT.AMBIGUOUS);
});

test('one function that writes two matching values is as undecided as two functions', () => {
  const at = i => 0x100000000n + BigInt(i * 64), addrs = [at(0), at(1)];
  const program = { statsComplete:true, functionsReferencing:() => [], functionRange:a => ({ start:a, end:a + 64n }), calleesOf:() => [], callersOf:() => [], callsOf:() => [], stringsOf:() => [],
    callCountOf:() => 0, statsOf:() => ({ total:16, numeric:1, cmp:0, store:1, covered:true }) };
  const symbols = { addrs, names:['sub_0', 'sub_1'], symbolCount:2, functionCount:2, funcs:BigUint64Array.from(addrs), gen:1, nameAt:() => null, functionStartAt:a => addrs.findLast(x => x <= a) ?? null };
  const ranked = keys => {
    const stateKeys = { complete:true, items:keys.map(([key, offset]) => ({ key, uses:[use(at(0), { points:56, updates:true, named:1, writers:1 })], place:{ base:0x9000n, offset, size:4, indirect:false } })) };
    const asked = compileGoal('コイン').goal, out = rankCandidates({ goal:asked, strings:[], symbols, program, stateKeys, autoWasm:true });
    return preferSavedValue(null, asked, out.semanticCandidates ?? out.candidates, { stateKeys });
  };
  assert.equal(ranked([['coin', 24]]).verdict, VERDICT.LIKELY);
  assert.equal(ranked([['coin', 24], ['gem', 32]]).verdict, VERDICT.AMBIGUOUS);
  assert.equal(ranked([['coin', 24], ['gold', 24]]).verdict, VERDICT.LIKELY, 'two names of one place agree');
});

test('open code on the results page goes to the write', () => {
  const { top } = prefer(null, [row(0x100n, 60, 'coin')]);
  assert.deepEqual(findingCodeSite({ address:null, source:{ top } }, { ownerStart:addr => addr < 0x200n ? 0x100n : null }), { address:0x140n, functionStart:0x100n });
  // The last function of the list has no known end: its start is still code to open.
  assert.deepEqual(findingCodeSite({ address:null, source:{ top } }, { ownerStart:addr => addr === 0x100n ? addr : null }), { address:0x100n, functionStart:0x100n });
});
