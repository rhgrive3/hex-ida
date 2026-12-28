/** REG-SAVED-VALUE-ANSWER: the place that the program saves under a matching name is the answer. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { VERDICT } from '../js/evidence.js';
import { preferSavedValue } from '../js/analysis/saved-value-answer.js';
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

test('a rival place and an unnamed shared timer stay undecided', () => {
  assert.equal(prefer(null, [row(0x100n, 60, 'coin'), row(0x500n, 58, 'gem')]).verdict, VERDICT.AMBIGUOUS);
  const timer = { addr:0x700n, site:0x740n, shared:true, writes:true, place:{ base:0x9100n, offset:4, size:4, indirect:true } };
  const ranked = [{ addr:0x700n, score:48, reasons:[{ code:'countdown', points:48, detail:{ site:0x740n, shared:true, total:1 } }] }];
  const pin = prefer(null, ranked, { countdowns:{ rows:[timer] } });
  assert.deepEqual([pin.verdict, pin.top.base, pin.top.offset, pin.top.savedAs, pin.top.sites[0].firstStore], [VERDICT.AMBIGUOUS, '*(0x9100)', 4n, null, 0x740n]);
  assert.equal(prefer(null, ranked, { countdowns:{ rows:[{ ...timer, writes:false }] } }), null);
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
