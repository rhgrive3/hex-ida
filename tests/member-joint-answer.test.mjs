/* REG-MEMBER-JOINT and REG-RELAY-UNSETTLED: which function answers "where does
 * the score change" when no name settles it (member_rank.cpp, auto_fusion.cpp). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';
import { collectFieldLabels } from '../js/analysis/member-label-wasm.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { VERDICT } from '../js/evidence.js';
import { goalFromPreset } from '../js/goals.js';
import { missingText } from '../js/narrate.js';
import { pinpointFunction } from '../js/pinpoint.js';
import { Program, op } from './helpers/state-key-program.mjs';

const FORM = 50, LEADS = 64;                                        // kLead, MAX_LEADS
const addw = (d, n, m) => (0x0b000000 | m << 16 | n << 5 | d) >>> 0;
const gain = (off, by = 1) => [op.ldrw(8, 0, off), addw(8, 8, by), op.strw(8, 0, off)];

/* The panel prints the score of the object, add_score(object, n) has no text at
 * all, and the last screen copies an amount beside its own "Score". Its text was
 * worth more than the label that the panel gives to the field. */
test('REG-MEMBER-JOINT: the form of a change and the label of its field are one order', async () => {
  const p = new Program(), draws = (text, ...rest) => { const at = p.text(text); return [op.adrp(0, at), op.add(0, 0, Number(at & 4095n)), op.bl('draw'), rest]; };
  const idle = (name, n) => { for (let i = 0; i < n; ++i) p.fn(`${name}${i}`, op.ldrw(0, 0, 0x10), op.ret); };
  p.fn('draw', op.ret).fn('panel', op.mov(19, 0), op.ldrw(1, 19, 0x130), draws('Score: %d'), op.ret);
  idle('a', 40);
  p.fn('last_screen', gain(0x2c0), Array.from({ length:6 }, () => [op.ldrw(9, 0, 0x10), op.bl('draw')]), draws('Score'), op.ret);
  idle('b', 40);
  p.fn('add_score', gain(0x130), op.ret).fn('other', gain(0x2d0), op.ret);
  const input = p.build(), index = await collectFieldLabels(input), name = row => input.name(row.addr);
  const fields = await index.rank(['score']);
  assert.deepEqual(fields.map(name), ['add_score']);
  const joint = await index.leads(['score'], undefined, undefined, fields);
  assert.deepEqual(joint.slice(0, 2).map(name), ['add_score', 'last_screen']);
  assert.deepEqual(joint.filter(row => row.detail.answers).map(name), ['add_score']);
  // Without the label the screen is all that the program ties to the score.
  const alone = await index.leads(['score']);
  assert.equal(name(alone[0]), 'last_screen');
  assert.deepEqual(alone.filter(row => row.detail.answers).map(name), ['last_screen']);
  // Nothing about food: a form alone is no answer.
  assert.equal((await index.leads(['food'], undefined, undefined, [])).some(row => row.detail.answers), false);
});

/** hex_member_rank op 3 with given scores. hints: function, weight, kind. */
function leads(scores, hints, capacity = LEADS) {
  const bytes = 32 + scores.length * 16 + hints.length * 16 + capacity * 16;
  return runAutoBatch('member_rank', 'hex_member_rank', bytes, (run, buffer, ptr) => {
    const view = new DataView(buffer, ptr, bytes), hintAt = 32 + scores.length * 16, outAt = hintAt + hints.length * 16;
    new Uint8Array(buffer, ptr, bytes).fill(0);
    [scores.length, capacity, hints.length].forEach((n, i) => view.setUint32(i * 4, n, true));
    scores.forEach((score, i) => { view.setUint32(32 + i * 16, i, true); view.setFloat32(40 + i * 16, score, true); });
    hints.forEach(([fn, weight, kind], i) => { view.setUint32(hintAt + i * 16, fn, true); view.setFloat32(hintAt + i * 16 + 4, weight, true); view.setUint32(hintAt + i * 16 + 8, kind, true); });
    const count = run(ptr, bytes, 3);
    return { answer:view.getUint32(20, true), rows:Array.from({ length:count }, (_, i) => [view.getUint32(outAt + i * 16 + 8, true), view.getFloat64(outAt + i * 16, true)]) };
  });
}

test('REG-MEMBER-JOINT: clearer forms of other values do not push the answer out of the list', () => {
  const own = 0, called = 1, elsewhere = 2, field = 3, many = Array.from({ length:LEADS + 6 }, () => 4);
  const late = leads([...many, 1], [[many.length, .45, called]]);
  assert.deepEqual([late.answer, late.rows.length, late.rows[0], late.rows[1]], [1, LEADS, [many.length, FORM], [0, FORM]]);
  assert.equal(leads([...many, 1], []).answer, 0);
  // Its callers speak of another value: no tie. A label of the field outweighs them.
  assert.equal(leads([4, 1], [[1, 1, elsewhere]]).answer, 0);
  // A faint label is no tie.
  assert.deepEqual([.19, .21].map(weight => leads([4, 1], [[1, weight, field]]).answer), [0, 1]);
  const [labelled, silent] = [leads([2, 2], [[0, .5, own], [1, 1, elsewhere], [1, .5, field]]), leads([2, 2], [[0, .5, own], [1, 1, elsewhere]])];
  assert.deepEqual([labelled, silent].map(x => [x.answer, x.rows[0][0]]), [[1, 1], [1, 0]]);
});

const at = i => 0x100001000n + BigInt(i) * 0x100n;
const covered = store => ({ covered:true, total:40, store, atomic:0 });
const row = (i, reasons, store = 2) => ({ addr:at(i), name:null, stats:covered(store), strings:reasons.filter(r => r.code === 'string-ref').map(r => ({ text:r.detail.text, users:1, score:1 })), reasons });
const texts = ['Score', 'High score', 'Your score: %d'].map((text, i) => ({ code:'string-ref', points:[25, 15, 9][i], detail:{ text } }));
const form = (points, detail) => ({ code:'value-form', points, detail:{ adds:true, subtracts:false, assigns:false, ...detail } });
const pin = (id, ranked, autoWasm) => pinpointFunction({ goal:goalFromPreset(id), ranked, functionCount:9000, autoWasm, autoEvidence,
  shapeIndex:autoWasm ? { byGoal:() => [], evidence:() => null } : undefined });

for (const autoWasm of [false, true]) {
  test(`REG-MEMBER-JOINT: the marked form is the answer wherever the list has it, autoWasm=${autoWasm}`, async () => {
    const said = [row(1, texts.slice(0, 1))], marked = row(3, [form(50, { text:'Score', where:'caller', answers:true })]);
    const first = await pin('score', [...said, row(2, [form(50)]), marked], autoWasm);
    assert.deepEqual([first.top.addr, first.verdict, first.namedValue], [at(3), VERDICT.AMBIGUOUS, true]);
    assert.equal(first.candidates[0].addr, at(3));
    // A key under which the program saves the value names it better, a faint one does not.
    const saved = points => row(4, [{ code:'state-key', points, detail:{ key:'score', site:at(4), writes:true } }, form(40)]);
    assert.equal((await pin('score', [saved(56), ...said, marked], autoWasm)).top.addr, at(4));
    assert.equal((await pin('score', [saved(6), ...said, marked], autoWasm)).top.addr, at(3));
    // Without a mark, a label counts as before, and a form alone never does.
    const label = row(5, [{ code:'field-label', points:49, detail:{ label:'Score', site:at(5) } }, form(50)]);
    assert.equal((await pin('score', [label, ...said], autoWasm)).top.addr, at(5));
    assert.equal((await pin('score', [row(2, [form(50)]), ...said], autoWasm)).namedValue, undefined);
  });

  test(`REG-RELAY-UNSETTLED: texts of a function that stores nothing settle no change, autoWasm=${autoWasm}`, async () => {
    const about = [...texts, { code:'numeric', points:9, detail:{ mul:2 } }, { code:'calls-match', points:8, detail:{ to:at(7) } }];
    const table = await pin('score', [row(1, about, 0)], autoWasm);
    assert.ok(table.top.fusion.probability >= .85, 'would otherwise be likely');
    assert.equal(table.verdict, VERDICT.AMBIGUOUS);
    assert.ok(table.missing.includes('no-value-change') && missingText('no-value-change'));
    const writer = await pin('score', [row(1, about, 2)], autoWasm);
    assert.deepEqual([writer.verdict, writer.missing.includes('no-value-change')], [VERDICT.LIKELY, false]);
    // The change is the answer, and the reason was about the table.
    const both = await pin('score', [row(1, about, 0), row(3, [form(50, { answers:true })])], autoWasm);
    assert.deepEqual([both.top.addr, both.missing.includes('no-value-change')], [at(3), false]);
  });
}
