/**
 * Members of a typed ARM64 request: evidence, lanes and class owners come from
 * the engine. The explicit JavaScript mode is the oracle.
 *
 * REG-QUERY-FIELD: which of member and property met the typed words.
 * REG-QUERY-LANES: exact owners first, weaker spellings in their own lane.
 * REG-QUERY-RTTI: class owners are matched with the request's own dictionary.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileGoal } from '../js/goalc.js';
import { autoQueryGoal, bindAutoGoal, matchField, matchText, typeFits } from '../js/goals.js';
import { vendorConflicts, vendorOf } from '../js/vendors.js';
import { rankQueryDictionary } from '../js/rank.js';
import { automaticLookups } from '../js/analysis/auto-rank-lookup.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { buildFieldEvidence } from '../js/pinpoint/evidence-build.js';
import { narrowFieldCandidates } from '../js/pinpoint/candidates.js';
import { runFieldPinpointCore } from '../js/pinpoint/rank-core.js';
import { collectCxxRttiGoalSeeds } from '../js/analysis/cxx/rtti-goal-seeder.js';

function bound(text) {
  const goal = compileGoal(text).goal, copy = autoQueryGoal(goal);
  bindAutoGoal(copy, automaticLookups(rankQueryDictionary(copy), [copy.id]).forGoal(copy));
  return { goal, copy };
}
let seed = 1;
const next = n => (seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0) % n;
const pick = list => list[next(list.length)];
const NAMES = ['maxHp', '_maxHp', 'max_hp', 'hpMax', 'max', 'maxHpBar', 'hp', 'coinCount', '_coinCounts', 'countOfCoins', 'coin',
  'position', 'xPosition', 'genericParams', '_auctionResponseGenericParam', 'sessionTask', 'downloadTaskSession', 'enemyHealth', 'price'];
const REQUESTS = ['maxHp', 'coinCount', 'generic params', 'session tasks', '"maxHp"', 'x position', 'enemy health', 'コインの数'];
const TYPES = ['int', 'float', 'object', 'bool', 'cstring', 'struct', 'array', 'pointer'].map(kind => ({ kind, bytes:kind === 'bool' ? 1 : 4 }));

function record(goal, i) {
  const cxx = next(4) === 0, name = pick(NAMES), prop = next(2) ? { name:pick(NAMES), type:pick(TYPES) } : null, type = pick(TYPES);
  const cls = { name:pick(['Hero', 'GADHeroView', 'EnemyHealth']), source:cxx ? 'cxx' : 'objc' };
  const iv = { name, type, size:pick([1, 4, 8, 16, null]), offset:8 * i, source:cxx ? 'cxx' : undefined, property:prop, anonymous:cxx && next(3) === 0 };
  return { key:`${cls.name}#${i % 90}#${name}`, source:cxx ? 'cxx' : 'objc', cls, iv, cxx,
    nameHit:matchField(goal, name), propHit:prop && matchField(goal, prop.name), fit:typeFits(goal, type),
    ctx:{ categoryHit:next(3) === 0, category:'battle', nameHit:matchText(goal, cls.name), siblings:next(6), selectors:next(4),
      strings:next(4), vendor:next(3) ? null : { vendor:'x', kind:'ads', confidence:next(2) ? 'high' : 'low' }, vendorConflict:next(4) === 0 },
    accessors:{ getter:next(3) ? null : { sel:name }, setter:next(3) ? null : { sel:'set:' } } };
}

test('REG-QUERY-FIELD: typed spellings, sequences, words and plurals weigh the same as in the manual mode', () => {
  const seen = new Set();
  for (const text of REQUESTS) {
    const { goal, copy } = bound(text);
    const rows = Array.from({ length:2300 }, (_, i) => record(goal, i));
    for (const opts of [{}, { mapExactTierToAsked:true, legacySizeFits:true }]) {
      const engine = autoEvidence.fieldEvidence(rows, copy, opts);
      for (const [i, row] of rows.entries()) {
        const { verified, ...actual } = engine[i], expected = buildFieldEvidence(row, goal, opts);
        assert.deepEqual(actual, expected, `${text}: ${row.iv.name}/${row.iv.property?.name}`);
        for (const item of expected.evidence) seen.add(item.code);
      }
    }
  }
  for (const code of ['field-name-asked', 'field-name-exact-spelling', 'field-name-exact-normalized', 'field-name-contains',
    'field-name-words', 'field-name-strong', 'field-name-weak', 'property-name']) assert.ok(seen.has(code), code);
});

test('REG-QUERY-LANES: the engine keeps the lanes of the manual mode', () => {
  const lr = [1, 0.06, 0.01, 0.12, 40, NaN];
  for (let round = 0; round < 600; ++round) {
    const only = next(5), rescue = pick([0, 1, 3, 64]);
    const list = Array.from({ length:next(40) }, (_, i) => ({ key:pick(['A', 'B', 'Bé', '対象']) + i, source:next(5) ? 'objc' : 'cxx', recallLane:false,
      askedByName:only === 0 && next(3) === 0, askedBySpelling:next(2) === 0, askedByIvarSpelling:next(3) === 0,
      askedBySequence:only < 2 && next(3) === 0, askedByWords:only < 3 && next(4) === 0,
      askedByPlural:only < 4 && next(4) === 0, askedByPluralSequence:next(2) === 0,
      evidence:Array.from({ length:next(4) }, () => ({ code:'x', lr:pick(lr) })) }));
    const run = extra => {
      const rows = list.map(row => ({ ...row }));
      const { candidates, ...rest } = narrowFieldCandidates(rows, 500, { maxLexicalRescue:rescue, ...extra });
      return { ...rest, candidates:candidates.map(c => [c.key, c.recallLane]), lanes:rows.map(c => c.recallLane) };
    };
    assert.deepEqual(run({ autoWasm:true, autoEvidence }), run({}), `round ${round}`);
  }
  assert.throws(() => autoEvidence.narrowFields([{ key:'x'.repeat(1 << 20) }], 1, 1), { code:'AUTO_WASM_REQUIRED' });
});

test('REG-QUERY-FIELD: a typed member wins with the same verdict and nothing is computed in JavaScript', async () => {
  const type = { kind:'int', bytes:4 };
  const make = (name, ivars) => ({ name, source:'objc', methods:[{ sel:'hp', addr:1n }, { sel:'maxHp', addr:2n }],
    ivars:ivars.map(([n, property], i) => ({ name:n, type, size:4, offset:8 + 8 * i, property:property && { name:property, type } })) });
  const classes = new Map([make('Hero', [['_maxHp', 'maxHp'], ['_hp'], ['_mp']]), make('HeroView', [['_bar', 'maxHp'], ['maxHpBar']]),
    make('Shop', [['_price'], ['_count']])].map(c => [c.name, c]));
  const fields = { classes, classCount:3, fieldCount:7, classInfo:name => classes.get(name) ?? null, ownerOf:() => null };
  for (const text of ['maxHp', 'max hp', 'hp', 'bar', 'price', '"maxHp"', 'unknown thing']) {
    const { goal, copy } = bound(text);
    const shape = r => ({ verdict:r.verdict, universe:r.universe, missing:r.missing, prior:r.priorCandidates,
      rows:r.candidates.map(c => [c.key, c.recallLane, +c.fusion.logOdds.toFixed(9), c.stars, c.why.map(w => w.code)]) });
    const strings = [{ addr:1n, text:'unused' }];
    const engine = await runFieldPinpointCore({ goal:copy, fields, strings, matchedStrings:[], autoWasm:true, autoEvidence });
    assert.deepEqual(shape(engine), shape(await runFieldPinpointCore({ goal, fields, strings })), text);
    if (text === 'maxHp') assert.equal(engine.top.key, 'Hero#8#_maxHp');
  }
});

test('REG-QUERY-RTTI: class owners of a request are those of the manual mode', () => {
  const names = ['game::Hero', 'game::HeroHealth', 'EnemyHealthBar', 'Coin', 'CoinBag<Coin>', 'std::__shared_ptr_emplace<Coin>',
    'Player::Coin::$_3', 'ui::PositionX', 'MaxHpGauge', 'Vector<MaxHp>', 'SessionTask', 'Unrelated'];
  const classes = names.map((className, i) => ({ className, methods:[0, 1].map(k => ({ fnVa:BigInt(0x1000 + 0x100 * i + 0x40 * k) })) }));
  const cxxRtti = { classes, byFunction:new Map(classes.flatMap(c => c.methods.map(m => [m.fnVa, { primaryOwner:c.className }]))) };
  const program = { functionRange:a => ({ start:a, end:a + 0x40n }), calleesOf:() => [] };
  let total = 0;
  for (const text of [...REQUESTS, 'coin', '"Coin"', 'ヒーロー', 'health bar']) {
    const { goal, copy } = bound(text);
    const opts = { cxxRtti, program, matchText, vendorOf, vendorConflicts, stringsByFunc:new Map() };
    const rows = seeds => seeds.map(s => [s.addr, s.className, +s.rankScore.toFixed(9)]).sort((a, b) => b[2] - a[2] || (a[0] < b[0] ? -1 : 1));
    const manual = rows(collectCxxRttiGoalSeeds(goal, opts));
    assert.deepEqual(rows(collectCxxRttiGoalSeeds(copy, { ...opts, autoWasm:true })), manual, text);
    total += manual.length;
  }
  assert.ok(total > 20);
});
