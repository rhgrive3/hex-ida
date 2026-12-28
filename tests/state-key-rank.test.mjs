import test from 'node:test';
import assert from 'node:assert/strict';
import { autoAnalyze } from '../js/auto.js';
import { compileGoal } from '../js/goalc.js';
import { goalFromPreset } from '../js/goals.js';
import { rankCandidates } from '../js/rank.js';
import { VERDICT, decide, evidence, fuse } from '../js/evidence.js';
import { pinpointFunction } from '../js/pinpoint.js';
import { proofText, reasonText } from '../js/narrate.js';
import { formatCandidateReason } from '../js/ui/panels/investigation.js';
import { createAutoControl } from '../js/analysis/auto-control-wasm.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { FILLER, Program, helper } from './helpers/state-key-program.mjs';

const base = 0x100000000n, at = i => base + BigInt(i * 64);
const use = (i, points, extra = {}) => ({ addr:at(i), site:at(i) + 4n, points, writes:points > 10, updates:points > 50,
  serializer:points === 8, named:points > 10 ? 1 : 0, writers:1, lr:points > 40 ? 500 : 0, ...extra });
function world(names) {
  const addrs = names.map((_, i) => at(i));
  const index = a => addrs.indexOf(a);
  return {
    strings:[],
    symbols:{ addrs, names, symbolCount:names.length, functionCount:names.length, funcs:BigUint64Array.from(addrs), gen:1,
      nameAt:a => names[index(a)] ?? null, functionStartAt:a => addrs.findLast(x => x <= a) ?? null },
    program:{ statsComplete:true, functionsReferencing:() => [], functionRange:a => ({ start:a, end:a + 64n }), calleesOf:() => [],
      callersOf:() => [], callsOf:() => [], stringsOf:() => [], callCountOf:() => 0,
      statsOf:() => ({ total:16, numeric:1, cmp:0, store:1, covered:true }) },
  };
}
const rank = (goal, w, extra) => rankCandidates({ goal, ...w, ...extra });
const rows = r => r.candidates.map(c => [c.addr, c.score, c.reasons.map(x => [x.code, x.points, x.detail?.key ?? null])]);

test('a function known only by its state key outranks one with a matching label, in both engines', () => {
  const w = world(['getScore', 'sub_40', 'sub_80', 'sub_c0']);
  const stateKeys = { complete:true, items:[{ key:'score', uses:[use(1, 56), use(2, 8), use(3, 6)] }] };
  const goal = goalFromPreset('score');
  const manual = rank(goal, w, { stateKeys }), automatic = rank(goal, w, { stateKeys, autoWasm:true });
  assert.equal(manual.candidates[0].addr, at(1));
  assert.deepEqual(rows(automatic), rows(manual));
  assert.deepEqual(automatic.candidates[0].reasons.find(r => r.code === 'state-key').detail,
    manual.candidates[0].reasons.find(r => r.code === 'state-key').detail);
  // Without the evidence the function is not a candidate at all.
  assert.ok(!rank(goal, w).candidates.some(c => c.addr === at(1)));
  // A key for another purpose adds nothing.
  assert.ok(!rank(goalFromPreset('hp'), w, { stateKeys }).candidates.some(c => c.addr === at(1)));
});

test('REG-STATE-KEY-BEST: several matching keys keep the best vote instead of adding up', () => {
  const w = world(['sub_0', 'sub_40']);
  const items = ['score', 'high_score', 'score_max', 'last_score'].map(key => ({ key, uses:[use(1, 8)] }));
  items.push({ key:'score', uses:[use(0, 18)] }, { key:'score', uses:[use(1, 6)] });
  const goal = goalFromPreset('score');
  for (const autoWasm of [false, true]) {
    const r = rank(goal, w, { stateKeys:{ complete:true, items }, autoWasm });
    assert.equal(r.candidates[0].addr, at(0), `auto ${autoWasm}`);
    const saver = r.candidates.find(c => c.addr === at(1)).reasons.filter(x => x.code === 'state-key');
    assert.equal(saver.length, 1);
    assert.equal(saver[0].points, 8);
  }
});

test('REG-COUNTDOWN-SHARED: private timers never introduce a row and a common shared timer is a weak one', () => {
  const w = world(['pauseTimer', ...Array.from({ length:12 }, (_, i) => `sub_${i}`)]);
  const goal = compileGoal('時間停止').goal;
  const row = (i, shared) => ({ addr:at(i), site:at(i), shared });
  const countdown = (list, g = goal) => new Map(rank(g, w, { countdowns:{ complete:true, rows:list } }).candidates
    .flatMap(c => c.reasons.filter(r => r.code === 'countdown').map(r => [c.addr, r.points])));
  assert.deepEqual(countdown([row(3, true)]), new Map([[at(3), 48]]));
  assert.deepEqual(countdown([row(3, false)]), new Map());
  const many = countdown(Array.from({ length:8 }, (_, i) => row(i + 1, true)));
  assert.equal(many.size, 8);
  assert.ok([...many.values()].every(p => p === 12));
  assert.equal(countdown([row(3, true)], compileGoal('コイン').goal).size, 0, 'not a question about time');
});

test('questions about time expect a countdown, other endings do not', () => {
  const counts = q => compileGoal(q).goal.expects?.countdown === true;
  for (const q of ['時間停止', '即終了', '残り時間', 'タイマー', '強制終了', 'instant finish', 'time limit', 'force end']) assert.ok(counts(q), q);
  for (const q of ['コイン', 'スコア', 'アプリ終了', '体力', 'finish', 'timeline', 'setTimeZone:', '"time limit"']) assert.ok(!counts(q), q);
});

test('REG-QUALIFIER-OWNER: the owner in a query stays weaker than the value it asks for', () => {
  const weight = (q, word) => compileGoal(q).goal.extraTerms?.find(t => t.word.toLowerCase() === word)?.weight;
  for (const word of ['player', 'user']) {
    const w = weight('プレイヤーランクEXP', word);
    assert.ok(w === undefined || w <= 0.4, `${word} ${w}`);
  }
  // Asked for on its own, the owner is the subject.
  assert.ok((weight('プレイヤー', 'player') ?? 1) > 0.4);
  const r = rank(compileGoal('プレイヤーランクEXP').goal, world(['-[UserKeyType setUserKey:]', '-[Game addExp:]']));
  assert.equal(r.candidates[0].addr, at(1));
});

test('REG-STATE-KEY-PRIORITY: static key evidence does not take the shared checks of a stronger goal', () => {
  const order = entries => {
    const control = createAutoControl({ analyze() {} }, entries.length);
    return control.order(entries, { goals:[], stats:{} }).ordered.map(e => e.goal.id);
  };
  const entry = (id, ...list) => ({ goal:{ id }, ranked:{ matchedStrings:[], notes:[],
    candidates:list.map(([score, state]) => ({ score, reasons:state ? [{ code:'state-key', points:state }] : [] })) } });
  assert.deepEqual(order([entry('a', [81, 56], [20, 0]), entry('b', [50, 0]), entry('c')]), ['b', 'a', 'c']);
  // The runner-up decides when the keyed row had nothing else.
  assert.deepEqual(order([entry('a', [56, 56], [40, 0]), entry('b', [30, 0])]), ['a', 'b']);
  assert.deepEqual(order([entry('a', [10, 0]), entry('b', [20, 0])]), ['b', 'a']);
});

test('state keys reach the pinpoint verdict but never settle it on their own', async () => {
  const w = world(['sub_0', 'sub_40', 'sub_80']), goal = goalFromPreset('score');
  const stateKeys = { complete:true, items:[{ key:'score', uses:[use(1, 56, { lr:5e4 }), use(2, 6)] }] };
  const ranked = rank(goal, w, { stateKeys }).candidates;
  const pin = await pinpointFunction({ goal, ranked, ...w, functionCount:200000 });
  assert.equal(pin.candidates[0].addr, at(1));
  assert.ok(pin.candidates[0].evidence.some(e => e.code === 'fn-state-key' && e.lr === 5e4));
  assert.ok(![VERDICT.LIKELY, VERDICT.CONFIRMED].includes(pin.verdict), pin.verdict);
  // Even in a small program with every other hint, one source is not proof.
  const fusion = fuse([evidence('fn-state-key', 1, null, 1e5), evidence('fn-store-observed'), evidence('fn-numeric'),
    evidence('fn-field-rmw-clamped')], { candidates:20 });
  assert.ok(![VERDICT.LIKELY, VERDICT.CONFIRMED].includes(decide([{ fusion }]).verdict));
  // A countdown says how, not what.
  assert.equal(fuse([evidence('fn-countdown')], { candidates:20 }).identifying, 0);
});

test('REG-STATE-KEY-LR: a partial key match cannot claim the exclusivity of an exact one', () => {
  const w = world(['sub_0', 'sub_40']);
  const reason = (key, autoWasm) => {
    const stateKeys = { complete:true, items:[{ key, uses:[use(1, 56)] }] };
    return rank(goalFromPreset('level'), w, { stateKeys, autoWasm }).candidates[0].reasons.find(r => r.code === 'state-key');
  };
  for (const autoWasm of [false, true]) {
    assert.equal(reason('exp', autoWasm).detail.lr, 500);
    const partial = reason('rank', autoWasm);
    assert.ok(partial.points < 56, String(partial.points));
    assert.equal(partial.detail.lr, 0);
  }
});

test('REG-STATE-KEY-VERIFY: the writer is opened even after other goals spent the shared checks', async () => {
  const words = ['network request', 'crypto key', 'item', 'save data', 'attack', 'damage', 'speed', 'purchase', 'login'];
  const names = words.flatMap(word => Array.from({ length:14 }, (_, i) => `${word.replace(/ (.)/, (_, c) => c.toUpperCase())}${i}`));
  names.push('sub_writer');
  const w = world(names), writer = at(names.length - 1);
  const stateKeys = { complete:true, items:[{ key:'medal', uses:[use(names.length - 1, 56, { lr:5e4 })] }] };
  const run = async keys => {
    const opened = new Set();
    const report = await autoAnalyze({ ...w, stateKeys:keys, shapes:new Map(), deepLimit:0,
      analyze:async a => { opened.add(a); return null; } });
    return { opened, report };
  };
  const { opened, report } = await run(stateKeys);
  assert.ok(opened.has(writer));
  assert.equal(report.goals.find(g => g.goal.id === 'medal').best.addr, writer);
  const plain = await run(null);
  assert.ok(plain.opened.size >= 48, `the other goals exhaust the shared limit (${plain.opened.size})`);
  assert.ok(opened.size <= plain.opened.size + 4, `${opened.size} <= ${plain.opened.size} + 4`);
  for (const a of plain.opened) assert.ok(opened.has(a), 'no other check is lost');
});

test('the reasons are described without claiming a verified meaning', () => {
  const detail = { key:'karma', writes:true, updates:true, writers:2 };
  for (const text of [reasonText({ code:'state-key', detail }), proofText({ code:'fn-state-key', detail }),
    formatCandidateReason({ code:'state-key', detail })]) assert.match(text, /karma/);
  for (const text of [reasonText({ code:'countdown', detail:{ shared:true } }), proofText({ code:'fn-countdown', detail:{} }),
    formatCandidateReason({ code:'countdown', detail:{ shared:true } })]) assert.match(text, /未確認|unverified/);
});

function service() {
  const p = helper(new Program());
  p.saver('save', [...FILLER, ['medal', 0x180]]).bump('earn', 0x180).bump('other', 0x100);
  const input = p.build(), blob = new Blob([input.codeBytes]);
  const regions = input.regions.map(r => r.exec ? { ...r, size:BigInt(input.codeBytes.length) } : r);
  const symbolsFor = funcs => ({ ...input.symbols, funcs, functionCount:funcs.length, nameAt:() => null,
    functionAt:a => ({ start:a, end:a + 4n }), functionStartAt:a => funcs.findLast(f => f <= a) ?? null });
  const program = { gen:1, graphCompleteness:{ complete:true }, ...world([]).program };
  const app = {
    backend:{ gen:1, file:{ size:blob.size, slice:(a, b) => blob.slice(a, b) } }, symbols:symbolsFor(input.symbols.funcs), fields:null, program, ensureShapes:async () => null,
    store:{ get:key => ({ regions, sliceIndex:0, architecture:'arm64' })[key] ?? null }, imageBase:0x100000000n,
    codeRegion:() => regions[0],
    analysisQueries:{ snapshot:async () => ({ snapshotId:'synthetic' }), binaryInfo:async () => ({}) },
  };
  program.symbols = app.symbols;
  const svc = new InvestigationService(app);
  svc.buildProgram = async () => program;
  const strings = Object.assign([], { complete:true });
  svc.collectStrings = async () => strings;
  return { svc, app, program, symbolsFor, input };
}

test('REG-STATE-KEY-CACHE: one scan serves every goal, and a new function list is scanned again', async () => {
  const { svc, app, program, symbolsFor, input } = service();
  const goal = goalFromPreset('medal'), options = { budget:{ pinpoint:0 } };
  const scans = () => getWasmCallCount('state_key_scan');
  let before = scans();
  const first = await svc.investigate(goal, options);
  assert.equal(first.candidates[0].addr, input.at.get('earn'));
  assert.ok(scans() > before);
  before = scans();
  await svc.investigate(goalFromPreset('money'), options);
  assert.equal(scans(), before, 'the second goal reuses the scan');
  app.symbols = program.symbols = symbolsFor(input.symbols.funcs.slice());
  const again = await svc.investigate(goal, options);
  assert.ok(scans() > before, 'extents may have moved');
  assert.equal(again.candidates[0].addr, input.at.get('earn'));
});

test('manual search in JavaScript mode still answers, without this evidence', async () => {
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    const r = await service().svc.investigate(goalFromPreset('medal'), { budget:{ pinpoint:0 } });
    assert.ok(!r.candidates.some(c => c.reasons.some(x => x.code === 'state-key')));
    assert.ok(!r.ranked.notes.includes('state-keys-failed'));
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
});
