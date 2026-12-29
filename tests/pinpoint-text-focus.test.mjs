// REG-TEXT-FOCUS. A text that only one function uses says little about a
// function that uses hundreds. EasyRPG's settings constructor (82 texts, 5 of
// them about experience) was the "likely" level code, and the function that
// fills fheroes2's artifact descriptions (268 texts) the "likely" item code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runAutoBatch } from '../js/core/wasm-auto-batch.js';
import { autoEvidence } from '../js/analysis/auto-fusion-wasm.js';
import { VERDICT, isIdentifying } from '../js/evidence.js';
import { goalFromPreset, matchText } from '../js/goals.js';
import { missingText } from '../js/narrate.js';
import { pinpointFunction } from '../js/pinpoint.js';

const start = 0x1001204d4n, next = 0x100121000n, textBase = 0x100310000n;
const about = ['Boosts party EXP by set percentages',
  'Scales enemy battle stats by variable value. (Gained EXP)', 'Level of the party leader: %d'];
const other = ['Window mode', 'Zoom the picture to fit', 'Show the frame rate', 'Music volume',
  'Folder for the save files', 'Language of the menus', 'Font of the messages', 'Touch screen layout',
  'Keep the screen on', 'Vertical synchronisation', 'Pause when the window is hidden', 'Colour of the border'];
const goal = goalFromPreset('level');

/** One function whose code points at the texts in `uses`, then a second function. */
function world(uses, following = []) {
  const all = [...new Set([...uses, ...following])];
  const strings = all.map((text, i) => ({ addr:textBase + BigInt(i * 256), text }));
  const at = text => strings[all.indexOf(text)].addr;
  const refs = [...uses.map((text, i) => ({ site:start + BigInt(i * 4), target:at(text), kind:0 })),
    ...following.map((text, i) => ({ site:next + BigInt(i * 4), target:at(text), kind:0 }))];
  const named = all.filter(text => about.includes(text));
  return {
    strings, functionCount:8983,
    program:{ functionStartOf:a => a >= next ? next : a >= start ? start : null,
      functionRange:() => ({ start, end:null }),
      refsFrom:(from, end, limit) => refs.filter(r => r.site >= from && (end == null || r.site < end)).slice(0, limit) },
    ranked:[{ addr:start, name:null, stats:{ covered:true, total:635, store:349, atomic:0 },
      strings:named.map(text => ({ text, addr:at(text), site:start, users:1, score:1 })),
      reasons:[...named.map((text, i) => ({ code:'string-ref', points:[25, 15, 9][i], detail:{ text } })),
        { code:'numeric', points:9, detail:{ mul:2 } }, { code:'calls-match', points:8, detail:{ to:next } }] }],
  };
}
const pin = (w, autoWasm, extra = {}) => pinpointFunction({ goal, ...w, autoWasm, autoEvidence,
  shapeIndex:autoWasm ? { byGoal:() => [], evidence:() => null } : undefined, ...extra });

test('the sample texts are about what the test says', () => {
  for (const text of about) assert.ok(matchText(goal, text), text);
  for (const text of other) assert.equal(matchText(goal, text), null, text);
});

for (const autoWasm of [false, true]) {
  test(`a function that mentions the goal among many texts is not likely, autoWasm=${autoWasm}`, async () => {
    const r = await pin(world([...about, ...other]), autoWasm);
    assert.equal(r.top.addr, start);
    assert.ok(r.top.fusion.probability >= 0.85, 'would otherwise be likely');
    assert.equal(r.verdict, VERDICT.AMBIGUOUS);
    assert.ok(r.missing.includes('need-text-focus'));
  });

  test(`the reason does not move to a function that replaces it, autoWasm=${autoWasm}`, async () => {
    // REG-NAMED-VALUE-FIRST (goal-more-quantities.test.mjs): `next` uses no text at all.
    const w = world([...about, ...other]), site = next + 8n;
    w.ranked.unshift({ addr:next, name:null, stats:{ covered:true, total:20, store:2, atomic:0 }, strings:[], reasons:[
      { code:'field-label', points:55, detail:{ label:'Exp %d', site, reader:start, keyed:false } },
      { code:'value-form', points:44, detail:{ site, adds:true, subtracts:false, assigns:false } }] });
    const r = await pin(w, autoWasm);
    assert.equal(r.top.addr, next);
    assert.equal(r.runnerUp.addr, start);
    assert.equal(r.verdict, VERDICT.AMBIGUOUS);
    assert.ok(r.missing.includes('need-verification'));
    for (const code of ['need-text-focus', 'need-name-evidence']) assert.ok(!r.missing.includes(code), code);
  });

  test(`a function that is mostly about the goal stays likely, autoWasm=${autoWasm}`, async () => {
    // Exactly a quarter is enough. Repeats of a text and the texts of the
    // following function do not count, even when the end is not known.
    const w = world([...about, ...other.slice(0, 9), other[0], other[0], other[1]], other);
    const r = await pin(w, autoWasm);
    assert.equal(r.verdict, VERDICT.LIKELY);
    assert.ok(!r.missing.includes('need-text-focus'));
    // One more text tips it over (native edges: cpp/tests/test_auto_scan_edges_native.cpp).
    assert.equal((await pin(world([...about, ...other.slice(0, 10)]), autoWasm)).verdict, VERDICT.AMBIGUOUS);
  });

  test(`other evidence of the goal is enough on its own, autoWasm=${autoWasm}`, async () => {
    // moria's monsterAttackPlayer has 60 texts, 2 about hp, and changes a value
    // that behaves like hp in the whole program.
    const w = world([...about, ...other]);
    const shape = { offset:32, score:0.9, sites:[{ addr:start + 8n }] };
    const r = await pin(w, autoWasm, autoWasm ? { shapeIndex:{ byGoal:() => [shape], evidence:() => null } }
      : { shapesByGoal:[shape] });
    assert.ok(r.top.evidence.some(e => e.code === 'fn-shape-site'));
    assert.equal(r.verdict, VERDICT.LIKELY);
  });

  test(`without the program's references nothing is claimed about the texts, autoWasm=${autoWasm}`, async () => {
    const { program, strings, ...rest } = world([...about, ...other]);
    assert.equal((await pin({ ...rest, strings }, autoWasm)).verdict, VERDICT.LIKELY);
    assert.equal((await pin({ ...rest, program }, autoWasm)).verdict, VERDICT.LIKELY);
  });
}

function focus(rows, mask = 0, bytes = rows.length * 4) {
  let result = null;
  runAutoBatch('auto_function_callers', 'hex_auto_function', Math.max(4, rows.length * 4), (run, buffer, ptr) => {
    new Uint32Array(buffer, ptr, rows.length).set(rows);
    result = run(ptr, bytes, 20, rows.length, mask);
    return true;
  });
  return result;
}

test('the engine counts distinct texts and rejects a malformed packet', () => {
  const row = (id, named) => id << 1 | named;
  assert.equal(focus([row(0, 1), row(1, 0), row(2, 0), row(3, 0)]), 0);
  assert.equal(focus([row(0, 1), row(1, 0), row(2, 0), row(3, 0), row(4, 0)]), 1);
  assert.equal(focus([row(0, 1), row(1, 0), row(1, 0), row(1, 0), row(0, 1), row(1, 0)]), 0);
  assert.equal(focus([row(0, 0), row(1, 0)]), 0, 'no known text about the goal is not a finding');
  assert.equal(focus([row(1, 1)]), -1);
  assert.equal(focus([]), -1);
  assert.equal(focus([row(0, 1)], 0, 8), -1);
  assert.equal(focus([row(0, 1)], 65536), -1);
});

test('the engine and the manual path exempt the same evidence', () => {
  const order = ['fn-writes-field', 'fn-field-rmw-clamped', 'fn-field-rmw', 'fn-store-observed',
    'fn-formula-verified', 'fn-name-exact', 'fn-selector', 'fn-string-ref', 'fn-string-exclusive',
    'fn-string-relay', 'fn-caller-write-target', 'fn-name-match', 'fn-owner-class',
    'fn-touches-field', 'fn-crypto-const', 'fn-shape-site'];
  const broad = Array.from({ length:5 }, (_, i) => i << 1 | +!i);
  for (const [bit, code] of order.entries()) {
    const exempt = isIdentifying(code) && !code.startsWith('fn-string-');
    assert.equal(focus(broad, 1 << bit), exempt ? 0 : 1, code);
  }
});

test('the reason is explained to the reader', () => assert.ok(missingText('need-text-focus')));
