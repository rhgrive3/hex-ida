/**
 * Says in the text which callees a pass removed completely.
 *
 * Code that no normal control flow reaches (exception landing pads) is dropped
 * by the clean-up passes. That is valid C, but the reader could not tell that
 * the function makes these calls at all.
 *
 * Guard (REG-UNSHOWN-CALLS-SILENT): sub_10184B620 has a landing pad calling
 * sub_10184A124; the pad came after the last `return` and vanished, while the
 * warning said it was "preserved separately". Expected: a comment names it.
 * Only `sub_<address>` callees count: named library calls can be rewritten into
 * another notation (memcpy, operator delete, ...), an address cannot.
 * Regression: tests/decompiler/unshown-call-note.test.mjs
 */

const HEAD = '/* Calls in the machine code that are not shown above';
const PROTOTYPE = /^\s*(?:extern\s+)?[\w\s*]+\bsub_[0-9A-Fa-f]+\s*\([^()]*\)\s*(?:__attribute__\s*\(\(.*\)\)\s*)?;\s*$/;
const NOISE = /"(?:[^"\\]|\\.)*"|\/\*[\s\S]*?\*\/|\/\/.*$/g;

const textOf = (l) => (typeof l === 'string' ? l : typeof l?.text === 'string' ? l.text : '');

/** `uint64 sub_1(void);` declares; `x = sub_1();`, `sub_1();` and `return sub_1();` call. */
function isPrototype(text) {
  return PROTOTYPE.test(text) && !/^\s*(?:return\b|sub_)/.test(text);
}

function callees(lines) {
  const out = new Set();
  for (const l of lines) {
    const text = textOf(l);
    if (!text.includes('sub_') || isPrototype(text)) continue;
    for (const m of text.replace(NOISE, ' ').matchAll(/\bsub_[0-9A-Fa-f]+(?=\s*\()/g)) out.add(m[0]);
  }
  return out;
}

/** Adds the note to `res.lines` when a callee of `input` is gone from it. */
export function noteUnshownCalls(input, res) {
  if (!Array.isArray(input) || !res || !Array.isArray(res.lines) || res.lines === input) return res;
  const wanted = callees(input);
  const known = input.map(textOf).filter((t) => t.trimStart().startsWith(HEAD))
    .flatMap((t) => t.match(/\bsub_[0-9A-Fa-f]+/g) ?? []);
  for (const name of known) wanted.add(name);
  if (!wanted.size) return res;
  const shown = callees(res.lines);
  const missing = [...wanted].filter((name) => !shown.has(name));
  if (!missing.length) return res;
  const rest = res.lines.filter((l) => !textOf(l).trimStart().startsWith(HEAD));
  const close = rest.findLastIndex((l) => textOf(l).trim() === '}');
  if (close < 0) return res;
  const text = `${HEAD}: ${missing.join(', ')} */`;
  const note = typeof rest[close] === 'string'
    ? text
    : { kind: 'comment', indent: 1, text, row: null, addr: null, note: null, _origIdx: -1 };
  return { ...res, lines: [...rest.slice(0, close), note, ...rest.slice(close)] };
}
