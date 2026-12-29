/** Values kept XORed with a key, and the callers that make them grow (member_scan.cpp, member_rank.cpp). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { VERDICT } from '../js/evidence.js';
import { goalById, parseGoal } from '../js/goals.js';
import { lang, setLang } from '../js/i18n.js';
import { reasonText } from '../js/narrate.js';
import { collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { quantitiesOf } from '../js/analysis/quantity-words.js';
import { preferSavedValue } from '../js/analysis/saved-value-answer.js';
import { savedPlace } from '../js/ui/auto-report-view.js';
import { describeStrongestAnswer } from '../js/ui/panels/investigation.js';
import { Program, op } from './helpers/state-key-program.mjs';

const r3 = base => (d, n, m) => (base | m << 16 | n << 5 | d) >>> 0;
const eorw = r3(0x4a000000), addw = r3(0x0b000000), addx = r3(0x8b000000), ldrbR = r3(0x38606800), strbR = r3(0x38206800);
const ldrb = (t, n, off) => (0x39400000 | off << 10 | n << 5 | t) >>> 0;
const sub = (d, n, imm) => (0xd1000000 | imm << 10 | n << 5 | d) >>> 0;
const cmp = (n, imm) => (0xf1000000 | imm << 10 | n << 5 | 31) >>> 0;
const bne = words => (0x54000001 | (words & 0x7ffff) << 5) >>> 0;
const negw = (d, m) => (0x4b0003e0 | m << 16 | d) >>> 0;
const b = name => (at, address) => (0x14000000 | Number((address(name) - at) >> 2n) & 0x03ffffff) >>> 0;
const movnw = (d, imm) => (0x12800000 | imm << 5 | d) >>> 0;

/* earn(object, n) of a shipped game, instruction by instruction: the value at +4 is stored
 * XORed with the key at +8, whose bytes are in reverse order. set() stores it again. */
const join = ({ value = 4, last = 0xb, rounds = 4, mix = eorw(11, 12, 11), step = sub(9, 9, 1), read = ldrb(11, 11, value) } = {}) => [
  op.movz(8, 0), op.strw(31, 31, 0xc), op.movw(9, last), op.add(10, 31, 0xc),
  addx(11, 0, 8), read, ldrbR(12, 0, 9), mix, strbR(11, 10, 8), op.add(8, 8, 1), step, cmp(8, rounds), bne(-8), op.ldrw(8, 31, 0xc)];
const setter = p => p.fn('set', op.nop, op.ret);
const earn = (p, name = 'earn', options = {}) => p.fn(name, op.subSp(0x10), join(options), options.change ?? addw(1, 8, 1), op.addSp(0x10), b('set'));

const index = async build => {
  const p = new Program(); build(p);
  const input = p.build(), found = await collectFieldLabels(input);
  assert.ok(found, 'the engine built the index');
  return { input, found, name:addr => input.name(addr) };
};
const forms = async build => {
  const { found, name } = await index(build);
  return found.shapes.map(row => ({ name:name(row.addr), ...row }));
};

test('REG-MEMBER-MASKED-LOOP: bytes joined with a reversed key, plus an amount, are an update', async () => {
  const rows = await forms(p => { setter(p); earn(p); });
  assert.deepEqual(rows.map(r => r.name), ['earn']);
  assert.deepEqual([rows[0].detail.adds, rows[0].detail.subtracts], [true, false]);
  assert.deepEqual(rows[0].detail.masked, { parameter:1, offset:4n, key:8n, size:4, reversed:2, setter:true, place:true });
});

test('REG-MEMBER-MASKED: two words of one object joined, changed and handed to its setter', async () => {
  // x0->value (+0x40) ^ x0->key (+0x48); the setter gets the object they stand in.
  const code = (...tail) => [op.ldrw(8, 0, 0x40), op.ldrw(9, 0, 0x48), eorw(8, 8, 9), ...tail];
  const rows = await forms(p => { setter(p);
    p.fn('virtual', code(addw(1, 8, 1), op.add(0, 0, 0x38), b('set')));
    // The same key joins the new value again.
    p.fn('inlined', code(addw(8, 8, 1), op.ldrw(9, 0, 0x48), eorw(8, 9, 8), op.strw(8, 0, 0x40), op.ret)); });
  assert.deepEqual(rows.map(r => r.name).sort(), ['inlined', 'virtual']);
  assert.deepEqual(rows.find(r => r.name === 'virtual').detail.masked, { parameter:1, offset:0x40n, key:0x48n, size:4, reversed:0, setter:true, place:true });
  assert.deepEqual(rows.find(r => r.name === 'inlined').detail.masked, { parameter:1, offset:0x40n, key:0x48n, size:4, reversed:0, setter:false, place:true });
  for (const row of rows) assert.equal(row.detail.adds, true, row.name);
});

test('REG-MEMBER-REJOINED: a changed value stored without its own key is a plain update', async () => {
  const code = (...tail) => [op.ldrw(8, 0, 0x40), op.ldrw(9, 0, 0x48), eorw(8, 8, 9), addw(8, 8, 1), ...tail, op.ret];
  const rows = await forms(p => {
    p.fn('plain', code(op.strw(8, 0, 0x40)));                                                // 10 ^ 3 + 2 = 12, and 12 ^ 3 is 15
    p.fn('otherKey', code(op.ldrw(9, 0, 0x50), eorw(8, 8, 9), op.strw(8, 0, 0x40)));
    p.fn('overKey', code(eorw(8, 8, 9), op.strw(8, 0, 0x48)));                               // the key's own place
    p.fn('again', code(eorw(8, 8, 9), addw(8, 8, 1), op.strw(8, 0, 0x40)));                  // changed after it was hidden
    p.fn('againBy1', code(eorw(8, 8, 9), op.addw(8, 8, 1), op.strw(8, 0, 0x40)));
    p.fn('turned', code(eorw(8, 8, 9), eorw(8, 8, 3), op.strw(8, 0, 0x40)));
    p.fn('half', code(eorw(8, 8, 9), (0x53017c00 | 8 << 5 | 8) >>> 0, op.strw(8, 0, 0x40)));  // LSR W8,W8,#1
    p.fn('kept', code(eorw(8, 8, 9), op.strw(8, 0, 0x40)));
    p.fn('swapped', code(op.ldrw(10, 0, 0x40), eorw(8, 10, 8), op.strw(8, 0, 0x48)));       // the first half is the key as well
  });
  assert.deepEqual(rows.filter(r => r.detail.masked).map(r => r.name).sort(), ['kept', 'swapped']);
  // Still an update of the field that is written.
  assert.equal(rows.find(r => r.name === 'plain').detail.adds, true);
});

test('REG-MEMBER-MASKED: the address of the value itself is no place', async () => {
  const [row] = await forms(p => { setter(p); earn(p, 'earn', { value:0, last:7 }); });
  assert.deepEqual([row.detail.masked.offset, row.detail.masked.key, row.detail.masked.place], [0n, 4n, false]);
});

test('REG-MEMBER-MASKED: hashes, copies, comparisons and other objects are no encrypted value', async () => {
  const words = (a, c, ...tail) => [op.ldrw(8, a[0], a[1]), op.ldrw(9, c[0], c[1]), eorw(8, 8, 9), ...tail];
  const none = {
    getter:p => p.fn('f', join(), op.mov(0, 8), op.ret),                                    // reads only
    unchanged:p => p.fn('f', join(), op.mov(1, 8), b('set')),                                // copies
    other:p => p.fn('f', join(), addw(1, 8, 1), op.mov(0, 2), b('set')),                     // another object
    twoObjects:p => p.fn('f', words([0, 4], [2, 8], addw(1, 8, 1), b('set'))),
    distant:p => p.fn('f', words([0, 4], [0, 0x200], addw(1, 8, 1), b('set'))),
    same:p => p.fn('f', words([0, 4], [0, 4], addw(1, 8, 1), b('set'))),
    behind:p => p.fn('f', words([0, 4], [0, 8], addw(1, 8, 1), op.add(0, 0, 0x20), b('set'))), // the receiver starts after the value
    rounds:p => earn(p, 'f', { rounds:5 }),                                                  // five bytes are no number
    added:p => earn(p, 'f', { mix:addw(11, 12, 11) }),                                       // a checksum, not a key
    stuck:p => earn(p, 'f', { step:op.nop }),                                                // unknown instruction in the loop
    overlap:p => earn(p, 'f', { last:9 }),                                                   // value and key share bytes
  };
  for (const [name, build] of Object.entries(none)) {
    assert.deepEqual((await forms(p => { setter(p); build(p); })).filter(r => r.detail.masked).map(r => r.name), [], name);
  }
});

const print = (p, text) => { const addr = p.text(text); return [op.adrp(0, addr), op.add(0, 0, Number(addr & 4095n)), op.bl('log')]; };
/** Two routines print a money text beside earn(); the battle loop and the shop call it without any text. */
const game = p => {
  p.fn('log', op.nop, op.ret); setter(p); earn(p);
  p.fn('helper', op.strw(1, 0, 0x20), op.ret);
  const filler = Array.from({ length:80 }, () => op.nop);
  p.fn('defeat', print(p, 'HP %d'), filler, op.movw(1, 5), op.bl('earn'), print(p, 'bonus cash %d'), op.ret);
  p.fn('refund', op.movw(1, 5), op.bl('earn'), op.bl('helper'), print(p, 'cashback %d'), op.ret);
  p.fn('battle', filler, op.bl('log'), op.mov(1, 0), op.bl('earn'), op.ret);
  p.fn('shop', op.mov(3, 1), negw(1, 3), op.bl('earn'), op.ret);
  p.fn('fine', movnw(1, 9), op.nop, op.bl('earn'), op.ret);
  for (let i = 0; i < 40; ++i) p.fn(`other${i}`, op.movw(1, i), op.bl('helper'), op.ret);
};

test('REG-MEMBER-GROWS: the caller without a text that raises the value follows its writer', async () => {
  const { found, input, name } = await index(game);
  const rows = (await found.leads(['money'])).map(r => ({ name:name(r.addr), ...r }));
  const at = who => rows.findIndex(r => r.name === who), row = who => rows[at(who)];
  assert.equal(rows[0].name, 'earn');
  assert.match(rows[0].detail.text, /cash/);
  // Two directions: a call with a negative amount is a payment (REG-MEMBER-PAYMENT).
  assert.deepEqual(['battle', 'shop', 'fine'].map(who => [row(who).detail.adds, row(who).detail.subtracts]), [[true, false], [false, true], [false, true]]);
  assert.ok(at('battle') < at('shop'));
  assert.equal(row('battle').site, input.at.get('battle') + BigInt(82 * 4));
  assert.deepEqual(rows[0].detail.callers.map(c => [name(c.addr), c.adds]), [['battle', true], ['defeat', true], ['refund', true], ['shop', false], ['fine', false]]);
  // Functions listed by their own text do not appear twice.
  assert.deepEqual([at('defeat'), at('refund')], [-1, -1]);
});

test('REG-MEMBER-PAYMENT: the sign is read from the register that holds the amount', async () => {
  // add(table, index, amount) and add(object, float amount): W1 says nothing about them.
  const { found, name } = await index(p => {
    p.fn('log', op.nop, op.ret);
    p.fn('third', op.ldrw(8, 0, 0x30), addw(8, 8, 2), op.strw(8, 0, 0x30), op.ret);
    p.fn('named', op.movw(1, 0), op.movw(2, 5), op.bl('third'), print(p, 'bonus cash %d'), op.ret);
    p.fn('pays', op.movw(1, 0), movnw(2, 9), op.bl('third'), op.ret);
    p.fn('second', movnw(1, 9), op.movw(2, 5), op.bl('third'), op.ret);
  });
  const rows = (await found.leads(['money'])).map(r => ({ name:name(r.addr), ...r }));
  assert.equal(rows[0].name, 'third');
  for (const who of ['pays', 'second']) {
    const { detail } = rows.find(r => r.name === who);
    assert.deepEqual([detail.gives, detail.adds, detail.subtracts], [true, false, false], who);
    assert.match(reasonText({ code:'value-form', detail }), /変える量|changes/);
  }
  assert.ok(rows[0].detail.callers.every(c => !c.adds && !c.subtracts));
});

test('REG-MEMBER-HELPER / REG-MEMBER-NEAREST: a common helper and another quantity take no word from a caller', async () => {
  const { found, name } = await index(game);
  const money = (await found.leads(['money'])).map(r => ({ name:name(r.addr), ...r })), hp = (await found.leads(['hp'])).map(r => ({ name:name(r.addr), ...r }));
  // One of 41 callers prints a money text, five of five call earn().
  const helper = money.find(r => r.name === 'helper');
  assert.ok(!helper || helper.points < money[0].points);
  // "HP %d" is 80 instructions away from the call that stands beside "bonus cash %d".
  const claimed = hp.find(r => r.name === 'earn');
  assert.equal(claimed?.detail.where, undefined);
  assert.equal(hp.some(r => r.detail.gives), false);
});

test('a masked value is the place of the answer, never a likely one, and its callers are listed', async () => {
  const { found, input } = await index(game);
  const goal = goalById('money'), lead = (await found.leads(['money']))[0];
  const ranked = [{ addr:lead.addr, score:52, reasons:[{ code:'value-form', points:lead.points, detail:lead.detail }] }];
  const counter = { kind:'location', verdict:VERDICT.AMBIGUOUS, top:{ kind:'location', base:'x0', offset:0xa8n } };
  const pin = preferSavedValue(counter, goal, ranked, {});
  assert.deepEqual([pin.verdict, pin.top.base, pin.top.offset, pin.top.size, pin.top.fromSave], [VERDICT.AMBIGUOUS, 'x0', 4n, 4, false]);
  assert.equal(pin.top.sites[0].addr, input.at.get('earn'));
  assert.equal(describeStrongestAnswer({}, goal, pin).title, 'x0 + 0x4');
  // earn() ends in `B set`. That instruction stores nothing, so it is no place to patch.
  const [site] = pin.top.sites, call = `0x${lead.site.toString(16).toUpperCase()}`;
  assert.deepEqual([site.firstStore, site.stores, site.storeCall], [null, 0, lead.site]);
  assert.deepEqual([savedPlace(pin.top).write, savedPlace(pin.top).storeCall], [null, call]);
  assert.equal(pin.top.masked.callers[0].addr, input.at.get('battle'));
  // The address of the value itself, shared by every encrypted number, is no place.
  const own = [{ ...ranked[0], reasons:[{ ...ranked[0].reasons[0], detail:{ ...lead.detail, masked:{ ...lead.detail.masked, offset:0n, key:4n, place:false } } }] }];
  assert.equal(preferSavedValue(counter, goal, own, {}), counter);
  // An answer that is already likely stays, and so does one without a text beside a call.
  const likely = { ...counter, verdict:VERDICT.LIKELY };
  assert.equal(preferSavedValue(likely, goal, ranked, {}), likely);
  const bare = [{ ...ranked[0], reasons:[{ ...ranked[0].reasons[0], detail:{ ...lead.detail, text:undefined } }] }];
  assert.equal(preferSavedValue(counter, goal, bare, {}), counter);
});

test('the sentences name the encryption and the direction, in both languages', async () => {
  const { found } = await index(game), rows = await found.leads(['money']), previous = lang();
  try {
    for (const [language, masked, up, down] of [['ja', /暗号化/, /増やす量/, /減らす量/], ['en', /encrypted/, /raises/, /lowers/]]) {
      setLang(language);
      const say = row => reasonText({ code:'value-form', detail:row.detail });
      assert.match(say(rows[0]), masked);
      assert.match(say(rows.find(r => r.detail.gives && r.detail.adds)), up);
      assert.match(say(rows.find(r => r.detail.gives && r.detail.subtracts)), down);
    }
  } finally { setLang(previous); }
});

test('battle funds ask for the same quantity as money', () => {
  assert.deepEqual(quantitiesOf(parseGoal('戦闘中のお金を増減する処理')), ['money']);
  assert.deepEqual(quantitiesOf(goalById('battle-money')), ['money']);
});
