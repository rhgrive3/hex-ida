// REG-UNSHOWN-CALLS-SILENT: a callee removed by the passes is named in the text.
import assert from 'node:assert/strict';
import test from 'node:test';
import { idaStyleLines, liftReexecutableLines } from '../../js/decompiler/ida-style.js';
import { noteUnshownCalls } from '../../js/decompiler/unshown-call-note.js';

/** `js` runs every pass in JavaScript; the default runs the WASM engine. */
function onEngine(engine, fn) {
  if (!engine) return fn();
  const had = Object.hasOwn(globalThis, 'HEX_ENGINE');
  const saved = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = engine;
  try { return fn(); } finally {
    if (had) globalThis.HEX_ENGINE = saved; else delete globalThis.HEX_ENGINE;
  }
}

const NOTE = /\/\* Calls in the machine code that are not shown above: ([^*]*) \*\//g;
const lines = (s) => s.split('\n').map((text) => ({ text }));
const run = (pass, input, engine) => onEngine(engine, () => pass(input)).lines.map((l) => l.text).join('\n');

const PAD = `uint64 sub_1(uint64 a1)
{
uint64 x0, x20;
x0 = sub_10(a1);
return a1;
/* Exception landing pads — entered only by runtime unwinding. */
x20 = x0;
x0 = sub_20(a1);
Unwind_Resume(x20);
}`;

for (const engine of [undefined, 'js']) {
  test(`dropped landing-pad calls are named once (${engine ?? 'default'})`, () => {
    const lifted = onEngine(engine, () => liftReexecutableLines(lines(PAD))).lines;
    for (const out of [lifted.map((l) => l.text).join('\n'), run(idaStyleLines, lifted, engine)]) {
      const names = [...out.matchAll(NOTE)].map((m) => m[1]);
      const shown = /\bsub_20\(/.test(out);
      assert.deepEqual(names, shown ? [] : ['sub_20'], out);
      assert.match(out, /sub_10\(/);
    }
  });

  test(`nothing is added when every call is shown (${engine ?? 'default'})`, () => {
    const src = 'uint64 sub_1(uint64 a1)\n{\nuint64 x0;\nx0 = sub_10(a1);\nreturn x0;\n}';
    assert.doesNotMatch(run(liftReexecutableLines, lines(src), engine), NOTE);
  });
}

test('prototypes, comments and strings are not calls', () => {
  const input = lines('uint64 sub_2 (__HEX_ANY_ARGS);\nvoid f(void)\n{\n/* sub_3() */\ng("sub_4()");\n}');
  const res = { lines: lines('void f(void)\n{\n}'), applied: true };
  assert.equal(noteUnshownCalls(input, res), res);
});

test('a bare call statement counts as a call', () => {
  const res = noteUnshownCalls(['void f(void)', '{', 'sub_2();', 'return sub_3();', '}'], { lines: ['void f(void)', '{', '}'], applied: true });
  assert.equal(res.lines[2], '/* Calls in the machine code that are not shown above: sub_2, sub_3 */');
});
