import test from 'node:test';
import assert from 'node:assert/strict';
import { compileGoal } from '../js/goalc.js';
import { goalFromPreset } from '../js/goals.js';
import { rankCandidates } from '../js/rank.js';
import { VERDICT, evidence, fuse } from '../js/evidence.js';
import { pinpointFunction } from '../js/pinpoint.js';
import { proofText, reasonText } from '../js/narrate.js';
import { formatCandidateReason } from '../js/ui/panels/investigation.js';
import { createAutoControl } from '../js/analysis/auto-control-wasm.js';
import { storedValueNote } from '../js/ui/auto-report-view.js';
import { lang, setLang } from '../js/i18n.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { FILLER, Program, helper, op } from './helpers/state-key-program.mjs';

const base = 0x100000000n, at = i => base + BigInt(i * 64);
const use = (i, points, extra = {}) => ({ addr:at(i), site:at(i) + 4n, points, writes:points > 10, updates:points > 50,
  serializer:points === 8, named:points > 10 ? 1 : 0, writers:1, ...extra });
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

test('REG-STATE-KEY-SUBJECT: a longer key that contains the term names something else', () => {
  const w = world(['sub_0', 'sub_40', 'sub_80']);
  const items = [{ key:'bonus_level', uses:[use(1, 56)] }, { key:'level', uses:[use(2, 18)] }];
  for (const autoWasm of [false, true]) {
    const r = rank(goalFromPreset('level'), w, { stateKeys:{ complete:true, items }, autoWasm });
    assert.deepEqual(r.candidates.map(c => c.addr), [at(2)], `auto ${autoWasm}`);
  }
});

test('REG-STATE-KEY-SEEDS: state keys do not take the call evidence of functions with matching text', () => {
  // 40 functions with a matching name fill the seeds; the last one has a caller.
  const names = [...Array(40).fill('getScore'), 'sub_a00', ...Array(8).fill(0).map((_, i) => `sub_w${i}`)];
  const w = world(names), goal = goalFromPreset('score');
  w.program.callersOf = a => a === at(39) ? [{ addr:at(40), site:at(40) + 4n }] : [];
  // A named function gains points too, and unnamed ones appear.
  const uses = [use(0, 44), ...[41, 42, 43, 44, 45, 46, 47, 48].map(i => use(i, 56))];
  const stateKeys = { complete:true, items:[{ key:'score', uses }] };
  for (const autoWasm of [false, true]) {
    const called = extra => rank(goal, w, { autoWasm, limit:100, ...extra }).candidates.find(c => c.addr === at(40))?.reasons;
    assert.ok(called({})?.some(r => r.code === 'calls-match'), `control, auto ${autoWasm}`);
    assert.deepEqual(called({ stateKeys }), called({}), `auto ${autoWasm}`);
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

test('REG-TIME-SUBJECT: only a question about time itself expects a countdown', () => {
  const counts = q => compileGoal(q).goal.expects?.countdown === true;
  for (const q of ['時間停止', '即終了', '残り時間', '制限時間を延長する', 'タイマー', '強制終了', 'バトルを即終了', 'instant finish', 'time limit',
    'stop the timer', 'remaining time', 'force end',
    // REG-TIME-ELAPSED: what is left of the play time does run out.
    'プレイ時間制限', '残りプレイ時間', 'プレイ時間切れ', 'プレイ時間を止める', 'play time left', 'play time limit',
    'remaining play time', 'stop play time']) assert.ok(counts(q), q);
  // REG-EARLY-END-PHRASE: ways to say the same thing. The first two found nothing.
  for (const q of ['即座に終了する関数', 'すぐ終わる処理', 'すぐに終了する', '即時終了', '直ちに終わらせる', '瞬時に終わる', '一瞬で終わらせる関数',
    '強制的に終了させる処理', 'ゲームを即座に終了する', 'すぐにバトルを終わらせる', '試合をすぐ終わらせるコード', 'ステージを一瞬でクリアする',
    'すぐに勝利する', '戦闘にすぐ勝つ', '即座に終わらせる場所はどこ', '今すぐ終える', 'instantly end the game', 'end the battle immediately',
    'function that ends the match instantly', 'finish the stage right away', 'instantly finishes', 'win instantly']) assert.ok(counts(q), q);
  for (const q of ['アプリを即座に終了する', 'セッションをすぐ終了する', '通信を強制的に終了する', 'スレッドをすぐに終わらせる', '終了する関数', '終わる処理',
    'すぐに保存する', '即座に反映する', '即座にコインを増やす', 'end the session immediately', 'function that ends the process instantly', 'immediately close',
    'force end of file', '即死', 'すぐにログインする', '広告をすぐに終了する']) assert.ok(!counts(q), q);
  for (const q of ['コイン', 'スコア', 'アプリ終了', '体力', 'finish', 'timeline', 'setTimeZone:', '"time limit"',
    // Another subject that merely has a time or a timer.
    'injection time', 'current time', 'event time', 'dispatch timer', 'user engagement timer', 'timeout callback',
    'time to live millis', 'force close timeout', '更新時間', 'ログイン時間', 'force end session',
    // REG-TIME-ELAPSED: a time that was spent, not one that runs out.
    '処理時間', 'プレイ時間', 'プレイ時間を増やす', 'play time', 'playtime']) assert.ok(!counts(q), q);
});

test('REG-QUALIFIER-OWNER: the owner in a query stays weaker than the value it asks for', () => {
  const weight = (q, word) => compileGoal(q).goal.extraTerms?.find(t => t.word.toLowerCase() === word)?.weight;
  for (const word of ['player', 'user']) {
    const w = weight('プレイヤーランクEXP', word);
    assert.ok(w === undefined || w <= 0.4, `${word} ${w}`);
  }
  // Asked for on its own, the owner is the subject.
  assert.ok((weight('プレイヤー', 'player') ?? 1) > 0.4);
  const r = rank(compileGoal('プレイヤーランクEXP').goal, world(['-[UserKeyType assignUserKind:]', '-[Game addExp:]']));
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

test('state keys reach the pinpoint evidence as an inference that cannot name the value', async () => {
  const w = world(['sub_0', 'sub_40', 'sub_80']), goal = goalFromPreset('score');
  const stateKeys = { complete:true, items:[{ key:'score', uses:[use(1, 56), use(2, 6)] }] };
  const ranked = rank(goal, w, { stateKeys }).candidates;
  const pin = await pinpointFunction({ goal, ranked, ...w, functionCount:3 });
  assert.equal(pin.candidates[0].addr, at(1));
  assert.ok(pin.candidates[0].evidence.some(e => e.code === 'fn-state-key'));
  // However small the program, the key alone settles nothing.
  assert.equal(pin.verdict, VERDICT.NONE);
  for (const code of ['fn-state-key', 'fn-countdown']) {
    assert.equal(evidence(code).kind, 'inference');
    assert.equal(fuse([evidence(code)], { candidates:20 }).identifying, 0);
  }
});

test('the reasons are described without claiming a verified meaning', () => {
  const detail = { key:'karma', writes:true, updates:true, writers:2 };
  for (const text of [reasonText({ code:'state-key', detail }), proofText({ code:'fn-state-key', detail }),
    formatCandidateReason({ code:'state-key', detail })]) assert.match(text, /karma/);
  for (const text of [reasonText({ code:'countdown', detail:{ shared:true } }), proofText({ code:'fn-countdown', detail:{} }),
    formatCandidateReason({ code:'countdown', detail:{ shared:true } })]) assert.match(text, /未確認|unverified/);
});

function service(pads = 0) {
  const p = helper(new Program()), pad = new Uint32Array(16000).fill(op.nop);
  for (let i = 0; i < pads; ++i) p.list.push({ name:'pad' + i, code:pad });
  p.saver('save', [...FILLER, ['medal', 0x180]]).bump('earn', 0x180).bump('other', 0x100);
  const input = p.build(), blob = new Blob([input.codeBytes]);
  const regions = input.regions.map(r => r.exec ? { ...r, fileOffset:0n, size:BigInt(input.codeBytes.length) } : r);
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

test('REG-CODE-TAIL-SHARED: code behind the first 32 MiB is read once, and only when a scan needs it', async () => {
  const { svc, app, input } = service(530), { file } = app.backend, from = 32 * 1024 * 1024;
  assert.ok(input.codeBytes.length > from);
  let reads = 0, onRead = () => {};
  app.backend.file = { size:file.size, slice(a, b) { if (Number(a) === from) { ++reads; onRead(); } return file.slice(a, b); } };
  const options = { budget:{ pinpoint:0 } };
  // The keys and the labels start together. The reader is cancelled with the
  // first question; the second one, which only needs the keys, still gets the code.
  const controller = new AbortController();
  onRead = () => { onRead = () => {}; queueMicrotask(() => controller.abort()); };
  const [first, second] = await Promise.allSettled([svc.investigate(goalFromPreset('money'), { ...options, signal:controller.signal }),
    svc.investigate(goalFromPreset('login'), options)]);
  assert.deepEqual([first.status, second.status], ['rejected', 'fulfilled']);
  assert.equal(svc.stateEvidence.keys.value.complete, true);
  assert.ok(svc.stateEvidence.keys.value.items.some(item => item.key === 'medal'));
  assert.equal(svc.stateEvidence.labels, undefined);

  svc.stateEvidence = {}; svc.codeTails = new WeakMap(); reads = 0;
  const { candidates } = await svc.investigate(goalFromPreset('battle-money'), options);
  assert.ok(candidates && svc.stateEvidence.labels.value.complete);
  assert.equal(reads, 1, 'one read for both scans');
  // This question also needs the data sections, so the input is built again. The
  // finished scans still answer it: nothing may read the code for them.
  const input32 = svc.fileBackedInput.input;
  await svc.investigate(goalFromPreset('score'), options);
  assert.notEqual(svc.fileBackedInput.input, input32);
  assert.equal(reads, 1);
});

test('REG-STATE-KEY-AUTOMATIC: the overview does not reuse an index that tolerates a missing engine', async () => {
  const { svc } = service();
  // REG-QUERY-STRICT: a question no longer builds a tolerant index on ARM64, so
  // put one where a session of an older version left it.
  const mode = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  try { await svc.investigate(goalFromPreset('medal'), { budget:{ pinpoint:0 } }); }
  finally { if (mode === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = mode; }
  const manual = svc.stateEvidence.labels = { automatic:false, value:{ leads:async () => new Map(), rank:async () => [] } };
  await svc.overview();
  const automatic = svc.stateEvidence.labels;
  assert.equal(automatic.automatic, true);
  assert.notEqual(automatic.value, manual.value);
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    await assert.rejects(automatic.value.leads(['medal']), { code:'AUTO_WASM_REQUIRED' });
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
  // The other way round costs nothing: a strict index answers a question too.
  await svc.investigate(goalFromPreset('medal'), { budget:{ pinpoint:0 } });
  assert.equal(svc.stateEvidence.labels, automatic);
});

test('REG-STATE-KEY-NOTE: partial and missing evidence is worded for both screens', () => {
  const previous = lang();
  try {
    for (const [language, own] of [['ja', /[ぁ-ん]/], ['en', /^[^ぁ-んァ-ヶ一-龥]+$/]]) {
      setLang(language);
      const partial = storedValueNote(['x', 'state-keys-partial']), failed = storedValueNote(['state-keys-failed']);
      assert.match(partial, own); assert.match(failed, own);
      assert.notEqual(partial, failed);
      assert.equal(storedValueNote(['name-matches-capped']), '');
      assert.equal(storedValueNote(undefined), '');
    }
  } finally { setLang(previous); }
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

test('T1-M1 automatic analysis cannot reuse the optional manual member engine', async () => {
  const { svc } = service();
  const previous = globalThis.HEX_ENGINE;
  try {
    await svc.investigate(goalFromPreset('medal'), { budget:{ pinpoint:0 } });
    const manual = Object.values(svc.stateEvidence).find(e => e.value.labels)?.value;
    assert.ok(manual);
    await svc.overview({ budget:{ pinpoint:0 } });
    const indices = Object.values(svc.stateEvidence).map(e => e.value).filter(v => v.labels);
    const automatic = indices.at(-1);
    globalThis.HEX_ENGINE = 'js';
    // REG-QUERY-STRICT: on ARM64 the index of a question is strict as well.
    await assert.rejects(manual.rank(['medal']), { code:'AUTO_WASM_REQUIRED' });
    await assert.rejects(automatic.rank(['medal']), { code:'AUTO_WASM_REQUIRED' });
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
});
