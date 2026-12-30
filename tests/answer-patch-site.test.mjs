/*
 * REG-ANSWER-PATCH-SITE: Patch on an answer opened the first line of the
 * function. Failing inputs: battlecats HP, function 0x1002215B4, whose reason
 * names the write at 0x1002215B8; and its money, 0x10000BAC8, whose site is the
 * call at 0x10000BB0C while `add w1, w8, w1` at 0x10000BB04 makes the amount.
 * REG-PATCH-PARKED: undo brought a switched-off edit back switched on.
 * REG-UNWIND-TEXT: the compact unwind banner of YWP was English in Japanese.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { App } from '../js/app.js';
import { lang, plainWarningText, setLang } from '../js/i18n.js';
import { assemble, PatchSet } from '../js/patch.js';
import { answerInstruction, candidateInstruction, findingCodeSite } from '../js/ui/finding-site.js';
import { patchStart } from '../js/ui/value-producer.js';

const HP = 0x1002215b4n, WRITE = 0x1002215b8n, MONEY = 0x10000bac8n;
const ownerStart = (a) => (a >= HP && a < HP + 0x40n ? HP : a >= MONEY && a < MONEY + 0x24n ? MONEY : null);
const form = (site, more = {}) => ({ code: 'fn-value-form', detail: { site, answers: true, ...more } });

test('a function answer leads to the instruction its reason names', () => {
  const top = { kind: 'function', addr: HP, evidence: [form(WRITE)] };
  assert.deepEqual(answerInstruction(top, HP, { ownerStart }), { address: WRITE, argument: 1, recorded: true });
  assert.deepEqual(findingCodeSite({ address: HP, source: { top } }, { ownerStart }), { address: WRITE, functionStart: HP });
  // The form that made it the answer comes before other updates in the function.
  const several = { kind: 'function', evidence: [{ code: 'fn-field-rmw', detail: { fields: [{ storeAddr: HP + 0x20n }] } }, form(HP + 0x10n, { answers: false }), form(WRITE)] };
  assert.equal(answerInstruction(several, HP, { ownerStart }).address, WRITE);
  // A saved-value key counts when the function writes it, not when it copies all of them.
  const key = (detail) => ({ kind: 'function', evidence: [{ code: 'fn-state-key', detail: { site: WRITE, ...detail } }] });
  assert.equal(answerInstruction(key({ writes: true }), HP, { ownerStart }).address, WRITE);
  assert.equal(answerInstruction(key({ writes: false }), HP, { ownerStart }).recorded, false);
  assert.equal(answerInstruction(key({ writes: true, serializer: true }), HP, { ownerStart }).recorded, false);
});

test('a site in another function, or none, falls back to the start', () => {
  for (const evidence of [[form(0x100000000n)], [form('x')], [], undefined]) {
    assert.deepEqual(answerInstruction({ kind: 'function', evidence }, HP, { ownerStart }), { address: HP, argument: 1, recorded: false });
  }
  assert.equal(answerInstruction({}, null), null);
});

test('REG-CANDIDATE-SITE: a listed candidate opens at the instruction its reason names', () => {
  const at = (reasons) => candidateInstruction({ addr:HP, reasons }, { ownerStart });
  assert.equal(at([{ code:'state-key', detail:{ site:WRITE, writes:true } }]), WRITE);
  assert.equal(at([{ code:'value-form', detail:{ site:WRITE, answers:true } }]), WRITE);
  // A read, another function's site, a bare reason and no reason at all stay at the start.
  assert.equal(at([{ code:'state-key', detail:{ site:WRITE, writes:false } }]), null);
  assert.equal(at([{ code:'value-form', detail:{ site:MONEY } }]), null);
  assert.equal(at(['name-match']), null);
  assert.equal(at(undefined), null);
  assert.equal(candidateInstruction(null), null);
  // The same candidate shown as the answer: Patch must not offer the first line.
  const answer = { kind:'function', addr:HP, reasons:[{ code:'state-key', detail:{ site:WRITE, writes:true } }] };
  assert.deepEqual(answerInstruction(answer, HP, { ownerStart }), { address:WRITE, argument:1, recorded:true });
  // Evidence of the answer itself still comes first.
  assert.equal(answerInstruction({ ...answer, evidence:[form(HP + 0x10n)] }, HP, { ownerStart }).address, HP + 0x10n);
});

test('a call that stores the value leads on to the calculation before it', async () => {
  const lines = ['sub sp, sp, #0x10', 'mov x8, #0', 'str wzr, [sp, #0xc]', 'cmp x8, #4', 'b.ne 0x10000bad4',
    'ldr w8, [sp, #0xc]', 'add w1, w8, w1', 'add sp, sp, #0x10', 'b 0x10000b8bc'];
  const bytes = assemble(lines.join('\n'), MONEY).bytes;
  const app = {
    symbols: { functionAt: () => null, functionStartAt: ownerStart, nextFunctionStart: () => MONEY + 0x24n },
    backend: { readAt: async () => ({ found: true, bytes }) }, patches: new PatchSet(), store: { get: () => [] },
  };
  const top = { kind: 'location', sites: [{ addr: MONEY, first: MONEY + 0x20n, firstStore: null, storeCall: MONEY + 0x20n }], evidence: [{ code: 'value-form', detail: { masked: { parameter: 1 } } }] };
  const site = answerInstruction(top, MONEY, { ownerStart });
  assert.deepEqual(site, { address: MONEY + 0x20n, argument: 1, recorded: true });
  assert.deepEqual(await patchStart(app, site.address, site.argument), { address: MONEY + 0x18n, producer: MONEY + 0x18n, call: true });
  // A store is where the value is written, so it stays the starting point.
  assert.deepEqual(await patchStart(app, MONEY + 8n), { address: MONEY + 8n, producer: null, call: false });
});

test('undo keeps a switched-off patch switched off, with its text', (t) => {
  const node = () => ({ setAttribute() {}, append() {}, remove() {}, classList: { add() {}, remove() {} } });
  const previous = globalThis.document;
  globalThis.document = /** @type {any} */ ({ getElementById: node, createElement: node });
  t.after(() => { globalThis.document = previous; });
  const app = { patches: new PatchSet(), store: { set() {} }, viewer: null, updateChrome() {} };
  const apply = (entry, direction) => App.prototype._applyUndoEntry.call(app, entry, direction);
  const before = [0, 1, 2, 3], after = [0x1f, 0x20, 3, 0xd5];
  const parked = { offset: 4n, before, after, addr: 0x1004n, text: 'nop', source: 'nop // test', enabled: false };
  assert.equal(apply({ type: 'patch', action: 'remove', offset: 4n, before: parked, after: null }, 'undo'), true);
  assert.equal(app.patches.size, 0, 'nothing to export');
  assert.equal(app.patches.listDisabled()[0].source, 'nop // test');
  app.patches.add(4n, before, [9, 9, 9, 9], {});
  assert.equal(apply({ type: 'patch', action: 'add', offset: 4n, before, after: [9, 9, 9, 9], prevPatch: parked }, 'undo'), true);
  assert.equal(app.patches.size, 0);
  assert.equal(app.patches.listDisabled().length, 1);
  // One that was on comes back on.
  assert.equal(apply({ type: 'patch', action: 'remove', offset: 4n, before: { ...parked, enabled: true }, after: null }, 'undo'), true);
  assert.equal(app.patches.size, 1);
});

test('the compact unwind warning is written in the language of the page', () => {
  const previous = lang();
  const message = 'compact unwind: page 84 produced a non-positive function extent';
  try {
    setLang('ja');
    assert.match(plainWarningText(message), /関数の範囲表.*ページ 84/);
    assert.equal(plainWarningText(message, true), '関数の範囲は一部のみ');
    assert.match(plainWarningText('compact unwind: function offset 0x40 has an invalid end'), /function offset 0x40/);
    setLang('en');
    assert.equal(plainWarningText(message), message);
  } finally { setLang(previous); }
});
