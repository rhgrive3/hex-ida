import test from 'node:test';
import assert from 'node:assert/strict';
import { polishLayout } from '../../js/decompiler/ida-layout.js';

/*
 * PR #10300: these regressions originated in standalone reproductions
 * without a tracker issue. Keep their REG identifiers stable across ports.
 * REG-DECL-TWO-LINES (GCC 13.3 -O0): the pointer pass puts an argument alias
 * and the next declaration into one record. The layout pass read the record as
 * one declaration of type uint64_t, and appended the 8-byte pointer sv_8 to
 * its last line: `uint32_t v1, *sv_8 = (uint64_t *)a1;`. Each access through
 * sv_8 then moved 4 bytes. Older compilers only warn about that initializer.
 */
const rec = (indent, code, kind = null) => ({ src: null, indent, code, lits: [], cmt: '', kind, blank: false });
const input = () => [
  rec(0, 'uint32_t f(uint64_t a1, uint64_t a2)', 'sig'),
  rec(0, '{'),
  rec(1, 'uint64_t *s_a2 = (uint64_t *)a2;\n    uint32_t v1;', 'decl'),
  rec(1, 'uint64_t *sv_8 = (uint64_t *)a1;', 'decl'),
  rec(1, 'v1 = *s_a2;'),
  rec(1, '*sv_8 ^= *s_a2 << 33;'),
  rec(1, 'return v1;'),
  rec(0, '}'),
];

// Each declarator of each declaration line, with the base type it gets in C.
function pointerDeclarations(recs) {
  const found = [];
  for (const line of recs.flatMap((r) => r.code.split('\n'))) {
    const base = /^\s*(u?int\d+_t)\b(?=[\s*]+\w+\s*(?:[=,;]))/.exec(line)?.[1];
    if (!base) continue;
    for (const m of line.matchAll(/\*\s*(\w+)\s*=\s*\((u?int\d+_t)\s*\*\)/g)) found.push([m[1], base, m[2]]);
  }
  return found;
}

// The options of the product display (js/decompiler/ida-style.js).
const display = { alignComments: false, elideBraces: true, maxVarsPerLine: 6 };
for (const [name, options] of [['js', { ...display, _engine: 'js' }], ['wasm', display]]) {
  test(`REG-DECL-TWO-LINES: ${name} keeps the pointed-to type of the following declaration`, () => {
    const source = input();
    const out = polishLayout(source, options) ?? source;
    const pointers = pointerDeclarations(out);
    assert.deepEqual(pointers.map((p) => p[0]).sort(), ['s_a2', 'sv_8']);
    for (const [variable, base, cast] of pointers) assert.equal(base, cast, `${variable}\n${out.map((r) => r.code).join('\n')}`);
  });

  test(`REG-DECL-TWO-LINES: ${name} still joins two single declarations of one type`, () => {
    const source = input();
    source[2].code = 'uint64_t *s_a2 = (uint64_t *)a2;';
    source.splice(3, 0, rec(1, 'uint32_t v1;', 'decl'));
    const out = polishLayout(source, options) ?? source;
    assert.ok(out.some((r) => /^uint64_t \*\w+ = [^;]*, \*\w+ = /.test(r.code)), out.map((r) => r.code).join('\n'));
  });
}
