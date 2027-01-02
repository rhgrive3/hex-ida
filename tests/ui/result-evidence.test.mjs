// REG-RESULT-EVIDENCE-WALL: the HP result of the sample printed nine full
// sentences under one heading. A guess from a class name and an instruction
// that was read looked alike. Each clue is now one short line in the group that
// says how far it goes, and only the producer of the clue decides that group.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang, lang } from '../../js/i18n.js';
import { proofText } from '../../js/narrate.js';
import { claimConclusion, claimEvidence, claimSubject, evidenceItem, siteRole, splitEvidence } from '../../js/ui/result-evidence.js';

const before = lang();
test.beforeEach(() => setLang('ja'));
test.after(() => setLang(before));

const STORE = 0x1000004acn, START = 0x100000490n;
const evidence = [
  { code:'field-name-exact', lr:30, kind:'fact', detail:{ name:'_hp' } },
  { code:'class-category', lr:3, kind:'inference', detail:{ className:'BattleManager' } },
  { code:'rmw-verified', lr:6, kind:'verified', detail:{ sel:'applyDamage:', address:STORE, addr:START } },
  { code:'getter-verified', lr:20, kind:'verified', detail:{ sel:'hp', className:'BattleManager' } },
  { code:'guard-verified', lr:3, kind:'verified', detail:{ value:0 } },
  { code:'sibling-fields', lr:2, kind:'inference', detail:{ n:3 } },
  { code:'type-numeric', lr:1.5, kind:'fact', detail:{} },
];
const claim = (extra = {}) => ({ verdict:'confirmed', address:null,
  source:{ top:{ kind:'field', className:'BattleManager', field:{ name:'_hp' }, evidence, ...extra } } });

test('what was read in the code comes first; a guess is marked and never joins it', () => {
  const items = claimEvidence(claim());
  assert.deepEqual(items.map(item => item.group), ['code', 'code', 'code', 'clue', 'clue', 'clue', 'clue']);
  assert.ok(items.filter(item => item.group === 'code').every(item => !item.inferred));
  assert.deepEqual(items.filter(item => item.inferred).map(item => item.code), ['class-category', 'sibling-fields']);
  assert.equal(items.find(item => item.code === 'rmw-verified').address, STORE, 'the line leads to its instruction');
  assert.ok(items.every(item => item.text.length <= 40), items.map(item => item.text).join('\n'));
});

test('a clue is not promoted by its strength, and a weakening one speaks against', () => {
  assert.equal(evidenceItem({ code:'class-category', kind:'inference', lr:1000, detail:{ className:'A' } }).group, 'clue');
  const against = evidenceItem({ code:'type-numeric', kind:'verified', lr:0.2, detail:{} });
  assert.equal(against.group, 'against');
  assert.equal(against.inferred, false);
});

test('a clue without a short line keeps its full sentence instead of vanishing', () => {
  const entry = { code:'fn-string-exclusive', lr:4, kind:'fact', detail:{} };
  assert.equal(evidenceItem(entry)?.text ?? '', proofText(entry) || '');
  assert.equal(evidenceItem({ code:'no-such-code' })?.text ?? '', proofText({ code:'no-such-code' }) || '');
});

test('the first view is short, but nothing that speaks against is folded away', () => {
  const row = (group, i) => ({ group, text:`${group}${i}`, inferred:false, address:null, code:'' });
  const items = [...[0, 1, 2, 3, 4].map(i => row('code', i)), ...[0, 1, 2, 3].map(i => row('clue', i)), ...[0, 1, 2, 3].map(i => row('against', i))];
  const { shown, rest } = splitEvidence(items);
  assert.equal(shown.length + rest.length, items.length);
  assert.deepEqual(['code', 'clue', 'against'].map(group => shown.filter(item => item.group === group).length), [3, 2, 4]);
  assert.ok(rest.every(item => item.group !== 'against'));
  // One hidden line would cost as much room as the row that hides it.
  assert.equal(splitEvidence(items.slice(0, 4)).rest.length, 0);
});

test('the conclusion sounds as sure as its verdict', () => {
  const words = { goal:'HP', subject:'BattleManager._hp', role:'update', functionName:'applyDamage' };
  const say = verdict => claimConclusion({ ...claim(), verdict }, words);
  assert.equal(say('confirmed'), '「HP」は BattleManager._hp に入っています。applyDamage が、下の行で書き換えます。');
  assert.match(say('likely'), /可能性が高い/);
  assert.match(say('ambiguous'), /まだ確かめられていません/);
  assert.match(say('contradicted'), /合わない記録/);
  assert.doesNotMatch(say('ambiguous') + say('contradicted'), /入っています/);
});

test('the marked line is called a write only if the record names that instruction', () => {
  const sites = [{ addr:START, stores:1, firstStore:STORE }];
  const top = claim({ evidence:[], sites });
  assert.equal(siteRole(top, { address:STORE, functionStart:START }), 'write');
  assert.equal(siteRole(top, { address:STORE + 4n, functionStart:START }), 'use');
  assert.equal(siteRole(claim(), { address:STORE, functionStart:START }), 'update');
});

test('a text is not named after the function its address would have', () => {
  const name = address => `sub_${address.toString(16)}`;
  assert.equal(claimSubject({ address:0x5000n, source:{ users:[], text:'coin' } }, name), '');
  assert.equal(claimSubject({ address:0x5000n, source:{ top:{ kind:'function' } } }, name), 'sub_5000');
});

test('REG-RESULT-NEXT-FUNCTION: code of variable length ends where its function ends', async () => {
  const { instructionsAround } = await import('../../js/ui/result-view.js');
  // One ret, and right behind it another function.
  const rows = [[0x1000n, 'ret'], [0x1001n, 'push'], [0x1002n, 'mov']].map(([address, mnemonic]) => ({ address, mnemonic, operands: '' }));
  const viewer = { mode: 'asm', isVariableAsm: () => true, rowOfAddress: (at) => rows.findIndex((row) => row.address === at), rowData: (i) => rows[i] };
  const site = { address: 0x1000n, functionStart: 0x1000n };
  const lines = (symbols) => instructionsAround({ viewer, symbols }, site).map((line) => line.mnemonic);
  assert.deepEqual(lines({ functionAt: () => ({ start: 0x1000n, end: 0x1001n }) }), ['ret']);
  assert.deepEqual(lines({ functionAt: () => ({ start: 0x1000n, index: 0 }), funcs: [0x1000n, 0x1001n] }), ['ret'], 'no size: up to the next function');
  assert.deepEqual(lines({ functionAt: () => null }), ['ret', 'push', 'mov'], 'nothing known about the end');
});

test('REG-SCORE-EXCERPT: preserve the matched word beyond the first record', () => {
  for (const code of ['fn-string-ref', 'fn-string-exclusive']) {
    const row = evidenceItem({code, lr:3, detail:{text:'unrelated'.repeat(8) + '\0ScoreTotal\0noise', term:'score', users:1}});
    assert.match(row.text, /「ScoreTotal」/);
    assert.doesNotMatch(row.text, /unrelated|noise/);
  }
});

test('PR #10307: the answer panel and evidence list quote the same matched line', () => {
  for (const locale of ['ja', 'en']) {
    setLang(locale);
    for (const heading of ['Menu', 'Main menu and configuration options']) {
      const row = {code:'fn-string-exclusive', lr:4, detail:{text:heading + '\nTotal score', term:'score', users:1, of:100}};
      for (const text of [proofText(row), evidenceItem(row).text]) {
        assert.match(text, /Total score/);
        assert.doesNotMatch(text, /menu/i);
      }
    }
  }
});
