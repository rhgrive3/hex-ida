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
import { compileGoal } from '../js/goalc.js';
import {
  GOALS, autoQueryGoal, matchField, matchName, matchText, numericSymbolRole,
} from '../js/goals.js';
import { createContextOnlyOwnerCheck, createPeripheralOwnerCheck } from '../js/purpose-scope.js';
import { rankCandidates, rankQueryDictionary, rankRequestSteps } from '../js/rank.js';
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
  // #10241: the shape corroborates existing value evidence; it cannot
  // turn a semantic candidate into a shape-only result.
  const corroborated = ranked.semanticCandidates.find(c => c.addr === at + 0x80n);
  assert.equal(corroborated?.score, 24);
  assert.equal(!!corroborated.structuralOnly, false);
  assert.equal(corroborated.reasons.find(r => r.code === 'increase-shape')?.points, 4);
  assert.equal(ranked.candidates[0].addr, at);
  assert.equal(matchText(goal, 'mana_points').score, matchText(bound, 'mana_points').score);
  // The timers do not belong to this request, and nobody may add them.
  assert.ok(!ranked.candidates.some(c => c.reasons.some(r => r.code === 'countdown')));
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
