import test from 'node:test';
import assert from 'node:assert/strict';
import { compileGoal } from '../js/goalc.js';
import { goalFromPreset } from '../js/goals.js';
import { rankCandidates } from '../js/rank.js';
import { VERDICT, evidence, evidenceInfo, fuse, isIdentifying } from '../js/evidence.js';
import { pinpointFunction } from '../js/pinpoint.js';
import { proofText, reasonText } from '../js/narrate.js';
import { lang, setLang } from '../js/i18n.js';
import { ProgramIndex } from '../js/program.js';
import { SymbolIndex } from '../js/symbols.js';
import { structuralReason } from '../js/ui/auto-report-view.js';
import { formatCandidateReason } from '../js/ui/panels/investigation.js';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';
import { autoFunctions } from '../js/analysis/auto-function-wasm.js';
import { investigationServiceFor } from '../js/analysis/investigation-service.js';
import { collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { asksForAmount, quantitiesOf } from '../js/analysis/quantity-words.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { Program, op } from './helpers/state-key-program.mjs';

/* Functions that change a value, found without any text (member_scan.cpp, shape). */

const LABEL = 55, FORM = 45, LEADS = 64;                 // kPoints, kLead, MAX_LEADS
const addw = (d, n, m) => (0x0b000000 | m << 16 | n << 5 | d) >>> 0;
const subw = (d, n, m) => (0x4b000000 | m << 16 | n << 5 | d) >>> 0;
const subwi = (d, n, imm) => (0x51000000 | imm << 10 | n << 5 | d) >>> 0;
const change = (off, how) => [op.ldrw(8, 0, off), how, op.strw(8, 0, off)];
const gain = off => change(off, addw(8, 8, 1)), lose = off => change(off, subw(8, 8, 1));

const program = build => { const p = new Program(); build(p); return p.build(); };
async function forms(build) {
  const input = program(build), index = await collectFieldLabels(input);
  assert.ok(index, 'the engine built the index');
  assert.deepEqual(index.texts, [], 'no text is involved');
  return index.shapes.map(row => ({ name:input.name(row.addr), ...row }));
}

test('REG-MEMBER-SHAPE: a value changed by an argument is found in a program without text', async () => {
  const rows = await forms(p => p
    .fn('construct', Array.from({ length:20 }, (_, i) => op.strw(31, 0, 0x20 + 4 * i)), op.ret)
    .fn('read', op.ldrw(0, 0, 0x130), op.ret)
    .fn('release', change(0x8, subwi(8, 8, 1)), op.ret)
    .fn('lose', lose(0x130), op.ret)
    .fn('gain', gain(0x130), op.ret)
    .fn('assign', op.strw(1, 0, 0x130), op.ret)
    .fn('publish', op.str(1, 0, 0x138), op.ret));
  const names = rows.map(r => r.name), place = name => names.indexOf(name);
  assert.deepEqual(names.slice(0, 2), ['gain', 'lose']);
  assert.ok(place('assign') > 1, String(names));
  for (const name of ['construct', 'read']) assert.equal(place(name), -1, name);
  // A reference count is an update as well, but by one and not by an amount.
  assert.ok(place('release') === -1 || place('release') > place('assign'), String(names));
  assert.ok(place('publish') === -1 || place('publish') > place('assign'), String(names));
  assert.deepEqual(['gain', 'lose', 'assign'].map(n => { const { adds, subtracts, assigns } = rows[place(n)].detail; return [adds, subtracts, assigns]; }),
    [[true, false, false], [false, true, false], [false, false, true]]);
  assert.equal(rows[0].site, rows[0].addr + 8n);
  assert.equal(rows[0].detail.site, rows[0].site);
});

test('REG-MEMBER-COMMUTE: amount + value is the same update as value + amount', async () => {
  const rows = await forms(p => p.fn('left', gain(0x130), op.ret)
    .fn('right', change(0x130, addw(8, 1, 8)), op.ret)
    // Controls: the difference the other way round, and a sum of two arguments.
    .fn('reverse', change(0x130, subw(8, 1, 8)), op.ret)
    .fn('sum', addw(8, 1, 2), op.strw(8, 0, 0x130), op.ret));
  const by = Object.fromEntries(rows.map(r => [r.name, r]));
  assert.equal(by.left.points, FORM);
  assert.equal(by.right.points, FORM);
  assert.equal(by.right.detail.adds, true);
  for (const name of ['reverse', 'sum']) assert.ok((by[name]?.points ?? 0) < FORM && !by[name]?.detail.subtracts, name);
});

test('a clamped change keeps its direction', async () => {
  const cmp0 = (0x7100001f | 8 << 5) >>> 0, csel = (0x1a80a000 | 31 << 16 | 8 << 5 | 8) >>> 0; // csel w8, w8, wzr, ge
  const [row] = await forms(p => p.fn('hit', op.ldrw(8, 0, 0x130), subw(8, 8, 1), cmp0, csel, op.strw(8, 0, 0x130), op.ret));
  assert.equal(row?.name, 'hit');
  assert.equal(row.detail.subtracts, true);
});

test('REG-MEMBER-LEADS: a bounded list, and equal forms share one place', async () => {
  const rows = await forms(p => { for (let i = 0; i < 100; ++i) p.fn(`gain${i}`, gain(0x130), op.ret); p.fn('assign', op.strw(1, 0, 0x130), op.ret); });
  assert.equal(rows.length, LEADS);
  assert.ok(rows.every(r => r.points === FORM && r.name.startsWith('gain')));
  assert.deepEqual(rows.map(r => r.name), Array.from({ length:LEADS }, (_, i) => `gain${i}`));
  const few = await forms(p => { for (let i = 0; i < 10; ++i) p.fn(`gain${i}`, gain(0x130), op.ret); p.fn('assign', op.strw(1, 0, 0x130), op.ret); });
  assert.deepEqual([few.length, few[9].points, few[10].name, few[10].points], [11, FORM, 'assign', FORM / 2]);
  assert.ok(FORM < LABEL);
});

test('hex_member_rank op 3 rejects a malformed block', () => {
  const call = (header, bytes, size = bytes) => runAutoBatch('member_rank', 'hex_member_rank', bytes + 8, (run, buffer, ptr) => {
    new Uint8Array(buffer, ptr, bytes + 8).fill(0);
    new Uint32Array(buffer, ptr, 8).set(header);
    return { code:run(ptr, size, 3) };
  }).code;
  assert.equal(call([0, 0], 32), 0);
  assert.equal(call([2, 1], 32 + 2 * 16 + 16), 1);
  assert.equal(call([2, 0], 32 + 2 * 16), 0);
  for (const [header, bytes, size] of [[[2, 1], 80, 72], [[2, 1], 80, 88], [[0xffffffff, 1], 80], [[2, 0xffffffff], 80]]) {
    assert.ok(call(header, bytes, size) < 0, String(header));
  }
});

const at = i => 0x100000000n + BigInt(i * 64);
const world = (names, text = null) => {
  const addrs = names.map((_, i) => at(i)), index = a => addrs.indexOf(a);
  const string = text && { addr:0x200000000n, text };
  return { strings:string ? [string] : [], region:{ vmAddr:at(0), size:BigInt(names.length * 64) },
    symbols:{ functionCount:names.length, addrs, names, slots:() => names.keys(), exact:a => names[index(a)] ?? null,
      nameAt:a => names[index(a)] ?? null, functionStartAt:a => addrs.findLast(x => x <= a) ?? null },
    program:{ statsComplete:true, functionRange:a => ({ start:a, end:a + 64n }), calleesOf:() => [],
      // The first function refers to the text.
      functionsReferencing:a => string && a === string.addr
        ? Object.assign([{ addr:at(0), site:at(0) + 8n, kind:'load' }], { complete:true }) : [],
      callersOf:() => [], callsOf:() => [], stringsOf:() => [], callCountOf:() => 0,
      statsOf:() => ({ total:16, numeric:0, cmp:0, store:0, covered:true }) } };
};
const form = (i, points = FORM) => ({ addr:at(i), site:at(i) + 8n, points, detail:{ site:at(i) + 8n, adds:true, subtracts:false, assigns:false } });

test('REG-MEMBER-FORM-AUTO: a question lists forms, the unasked overview only strengthens what it has', () => {
  const goal = goalFromPreset('score'), w = world(['sub_0', 'sub_40', 'sub_80'], 'score %d now');
  const valueForms = [form(1), form(0, 20)];
  const points = list => Object.fromEntries(list.map(c => [c.addr, c.reasons.find(r => r.code === 'value-form')?.points]));
  const asked = rankCandidates({ goal, ...w, valueForms }).candidates;
  assert.deepEqual(points(asked), { [at(1)]:FORM, [at(0)]:20 });
  const automatic = forms => rankCandidates({ goal, ...w, autoWasm:true, valueForms:forms }).candidates;
  const plain = automatic(null), found = automatic(new Map([['score', valueForms]]));
  assert.deepEqual([plain, found].map(list => list.map(c => c.addr)), [[at(0)], [at(0)]]);
  assert.equal(found[0].score, plain[0].score + 20);
  assert.deepEqual(points(found), { [at(0)]:20 });
  // Forms of another purpose stay with that purpose.
  assert.deepEqual(automatic(new Map([['money', valueForms]])).map(c => c.score), plain.map(c => c.score));
});

test('a form is an inference that cannot name the value', async () => {
  const code = 'fn-value-form', reason = { code:'value-form', points:FORM, detail:form(1).detail };
  assert.equal(evidenceInfo(code)?.kind, 'inference');
  assert.equal(isIdentifying(code), false);
  assert.equal(fuse([evidence(code)], { candidates:20 }).identifying, 0);
  const built = autoFunctions({ functionCount:1000 }, goalFromPreset('score'), []).build({ addr:1n, reasons:[reason] });
  assert.deepEqual(built.evidence.map(e => [e.code, e.kind, !!e.id]), [[code, 'inference', false]]);
  const goal = goalFromPreset('score'), w = world(['sub_0', 'sub_40']);
  const pin = await pinpointFunction({ goal, ranked:rankCandidates({ goal, ...w, valueForms:[form(1)] }).candidates, ...w, functionCount:2 });
  assert.equal(pin.candidates[0].addr, at(1));
  assert.ok(pin.candidates[0].evidence.some(e => e.code === code));
  assert.equal(pin.verdict, VERDICT.NONE);
});

test('every wording says that the value is unknown', () => {
  const previous = lang();
  try {
    for (const [language, own, unknown] of [['ja', /[ぁ-ん]/, /不明/], ['en', /^[^ぁ-んァ-ヶ一-龥]+$/, /unknown/]]) {
      setLang(language);
      const seen = new Set();
      for (const detail of [{ adds:true }, { subtracts:true }, { adds:true, subtracts:true }, { assigns:true }, {}]) {
        const texts = [reasonText({ code:'value-form', detail }), proofText({ code:'fn-value-form', detail }), formatCandidateReason({ code:'value-form', detail })];
        for (const text of texts) { assert.match(text, own); assert.match(text, unknown); }
        seen.add(texts[0]);
      }
      assert.equal(seen.size, 4);
      assert.match(structuralReason('value-form', language === 'ja' ? ja => ja : (_, en) => en), unknown);
    }
  } finally { setLang(previous); }
});

test('which questions ask for an amount', () => {
  const goal = q => compileGoal(q).goal;
  for (const [q, id] of [['満腹度', 'food'], ['エネルギー', 'stamina'], ['燃料', 'fuel'], ['資源', 'resource'], ['耐久度', 'durability'],
    ['酸素', 'oxygen'], ['勝利点', 'points'], ['ボーナス', 'bonus']]) assert.deepEqual(quantitiesOf(goal(q)), [id], q);
  for (const id of ['damage', 'attack', 'defense']) assert.equal(asksForAmount(goalFromPreset(id)), true, id);
  for (const id of ['login', 'network', 'ads']) assert.equal(asksForAmount(goalFromPreset(id)), false, id);
  // The phrase contains a word of a purpose but names something else.
  for (const q of ['lifetime count', 'logger level reader', 'pending count', 'ログイン', '"damage"']) assert.equal(asksForAmount(goal(q)), false, q);
});

/** The real service over a program that has no string at all. */
function appOf(build) {
  const input = program(build), blob = new Blob([input.codeBytes]);
  const regions = input.regions.map(r => r.exec ? { ...r, size:BigInt(input.codeBytes.length) } : r);
  const state = { regions, sliceIndex:0, architecture:'arm64' };
  const symbols = new SymbolIndex({ funcs:[...input.symbols.funcs], regions });
  const app = {
    symbols, fields:null, program:null, imageBase:0x100000000n, codeRegion:() => regions[0],
    store:{ get:key => state[key] ?? null }, ensureShapes:async () => null, ensureRecognition:async () => null,
    analysisQueries:{ snapshot:async () => ({ snapshotId:'synthetic' }), binaryInfo:async () => ({}) },
    backend:{ gen:1, file:{ size:blob.size, slice:(a, b) => blob.slice(a, b) },
      strings:async ({ maxBytes }) => ({ results:[], scannedBytes:maxBytes, capped:false, complete:true }) },
  };
  installSharedAppArtifacts(app);
  const service = investigationServiceFor(app), index = new ProgramIndex({ regions }, symbols, regions[0]);
  service.buildProgram = async () => app.program = index;
  return { service, input };
}
const game = p => p.fn('construct', Array.from({ length:20 }, (_, i) => op.strw(31, 0, 0x20 + 4 * i)), op.ret)
  .fn('lose', lose(0x130), op.ret).fn('gain', gain(0x134), op.ret).fn('read', op.ldrw(0, 0, 0x130), op.ret);

test('REG-MEMBER-SHAPE: a question about HP is answered in a program without strings', async () => {
  const { service, input } = appOf(game);
  const names = async goal => (await service.investigate(goal, {})).candidates
    .filter(c => c.reasons.some(r => r.code === 'value-form')).map(c => input.name(c.addr)).sort();
  for (const q of ['HP', '残機', '所持金']) assert.deepEqual(await names(compileGoal(q).goal), ['gain', 'lose'], q);
  assert.deepEqual(await names(goalFromPreset('damage')), ['gain', 'lose']);
  // Not a question about an amount.
  assert.deepEqual(await names(compileGoal('ログイン').goal), []);
});

test('REG-MEMBER-FORM-AUTO: the overview lists the forms once and under no purpose', async () => {
  const { service, input } = appOf(game);
  const { report } = await service.overview();
  assert.deepEqual(report.goals.flatMap(g => g.candidates.filter(c => c.reasons.some(r => r.code === 'value-form'))), []);
  const leads = report.structuralLeads.filter(row => row.reasons.some(r => r.code === 'value-form'));
  assert.deepEqual(leads.map(row => input.name(row.addr)).sort(), ['gain', 'lose']);
  for (const row of leads) assert.deepEqual([row.structuralOnly, row.score, row.confidence], [true, 0, 0]);
});

test('without the engine a manual question has no forms and the automatic one fails', async () => {
  const input = program(game), previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.equal(await collectFieldLabels(input), null);
    await assert.rejects(collectFieldLabels({ ...input, automatic:true }), { code:'AUTO_WASM_REQUIRED' });
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = previous;
  }
});
