import assert from 'node:assert/strict';
import test from 'node:test';
import { OP } from '../../../js/ir.js';
import { repairCanonicalPostTestLoop } from '../../../js/decompiler/loop-repair.js';

// Already supplied display model. These rows are ordinary invented captions;
// no discovery, native inputs, or execution of their text.
const title = (text, row = 6, indent = 1, kind = 'ctrl') => ({ text, row, indent, kind });
const section = (...tail) => [
  title('if (count < 9) {', 4), title('goto loc_1;', 5, 2), ...tail, title('End', 7, 1, 'label'),
];
const format = lines => lines.map(x => '    '.repeat(x.indent) + x.text).join('\n');
function show(lines, { step = 1n, bits = 32, labels = () => 1n } = {}) {
  const inside = { id: 2, bits };
  const limit = { const: 9n, bits };
  const pair = { op: OP.CMP, bits, args: [{value: inside}, {value: limit}] };
  const term = { op: OP.CBR, row: 4, cond: 'lt', extra:{target: 1n}, args:[{value:{def:pair}}] };
  const loop = { header:0, nodes:new Set([0]), exits:new Set([1]) };
  const ready = { name:'count', loop, step, value:{id:1,bits}, init:{const:0n,bits}, inside, conditionInst:term };
  const result = { semantic:true, lines:structuredClone(lines), pseudocode:format(lines),
    ir:{loops:[loop], blocks:[{startRow:1,endRow:4,succ:[0,1]}]}, ctx:{inductions:[ready]} };
  repairCanonicalPostTestLoop(result, labels);
  assert.equal(result.pseudocode, format(result.lines));
  return result.lines;
}
function unchanged(lines, opts) {
  assert.deepEqual(show(lines, opts), lines);
}
function compact(lines, step = 1n, bits = 32, expected = 'count++;') {
  const out = show(lines, { step, bits });
  assert.deepEqual(out.map(x => x.kind), ['decl','ctrl','stmt','ctrl','label']);
  assert.equal(out[1].text, 'do {');
  assert.equal(out[2].text, expected);
  assert.equal(out[2].row, 4);
  assert.equal(out[2].indent, 2);
  assert.match(out[3].text, /^\} while \(.+\);$/);
  assert.deepEqual(out[4], lines.at(-1));
}
test('#9993 B252 keep the complete second branch even when its first text shares a heading', () => {
  unchanged(section(title('} else {'), title('printTitle();',6,2,'stmt'), title('}')));
  unchanged(section(title('} else { printTitle();'), title('}')));
  unchanged(section(title('} else if (checked) {'), title('}')));
  unchanged(section(title(' } else { // note'), title('}')));
});
test('#9993 B252 preserve comments inside either branch, not just visible statements', () => {
  unchanged(section(title('} else {'), title('// note',6,2,'comment'), title('}')));
  unchanged(section(title('/* text */',6,2,'comment'),title('} else {'),title('}')));
  unchanged(section(title('} else {'), title('/* label */ printTitle(); /* text */',6,2,'stmt'), title('}')));
});
test('#9993 B252 a separate else still belongs to its heading across blank lines and comments', () => {
  for (const gap of [[],[title(' ')],[title('// note',6,1,'comment')],[title('// note')],[title('/* note */')]]) {
    unchanged(section(title(' } '), ...gap, title('else {'), title('printTitle();',6,2,'stmt'), title('}')));
  }
  unchanged(section(title('}'),title('/* note */ else {'),title('printTitle();',6,2,'stmt'),title('}')));
  unchanged(section(title('}'),title('/* note */ else {',6,1,'comment'),title('printTitle();',6,2,'stmt'),title('}')));
});
test('#9993 B252 truly empty second branches still compact, unlike branches with content', () => {
  compact(section(title('} else {'), title('}')));
  compact(section(title(' }else{ '), title(' '), title('  }  ')));
  compact(section(title('}')));
});
test('#9993 B252 a shared row label cannot split the heading from its second branch', () => {
  const lines = section(title('} else {'), title('printTitle();',6,2,'stmt'), title('}'));
  lines[1].row=4;
  unchanged(lines);
});
test('#9993 B252 no label provider leaves the complete display alone', () => {
  unchanged(section(title('}')), { labels:null });
});
test('#9993 B252 display the step with its own width; keep ordinary increments and larger steps', () => {
  for (const bits of [8,16,32,64]) {
    compact(section(title(' } ')), (1n << BigInt(bits)) - 1n,bits,'count--;');
    compact(section(title('}')), -1n,bits,'count--;');
    compact(section(title('}')), 3n,bits,'count += 3;');
  }
  compact(section(title('}')), 255n,16,'count += 255;');
});

test('#9993 B252 unrelated captions sharing a row cannot capture a later linear form', () => {
  const end = title('End', 7, 1, 'label');
  const flat = title('if (count < 9) goto loc_1;', 4);
  const bare = title('goto loc_1;', 4, 2);
  const prior = [title('if (selected) {', 4), title('Title', 8, 2, 'label'), title('}', 9)];
  const caption = section(title('}'));
  caption[0].kind = 'comment';
  unchanged(caption);
  for (const [prefix, branch] of [
    [prior, flat], [prior, bare], [[title('if (selected) {', 5)], bare],
    [[title('if (selected) {', 4, 1, 'comment')], bare],
    [[title('if (selected) {', 4, 2)], bare],
  ]) {
    const rows = show([...prefix, branch, end]);
    assert.deepEqual(rows.slice(0, prefix.length), prefix);
    assert.deepEqual(rows.slice(prefix.length).map(x => x.kind), ['decl','ctrl','stmt','ctrl','label']);
    assert.equal(rows.at(-4).text,'do {');
    assert.equal(rows.at(-3).text,'count++;');
    assert.deepEqual(rows.at(-1),end);
  }
});
test('#9993 B252 scope the second branch to its own heading, past a preceding same-row caption', () => {
  const prior = [title('if (selected) {', 4), title('}', 9)];
  const blank = section(title('} else {'), title('}'));
  blank[1].row = 4;
  const rows = show([...prior, ...blank]);
  assert.deepEqual(rows.slice(0,2),prior);
  assert.deepEqual(rows.slice(2),show(blank));
  const full = section(title('} else {'), title('printTitle();',6,2,'stmt'), title('}'));
  full[1].row = 4;
  full.splice(1,0,title('// note',6,1,'comment'),title('',6,0));
  unchanged([...prior, ...full]);
});
