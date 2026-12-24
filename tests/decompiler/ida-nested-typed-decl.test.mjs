// REG-TYPED-DECL-AS-PRODUCT: `T *x = (T *)v;` in a nested block is a
// declaration, not the product `T * x` being assigned.
import assert from 'node:assert/strict';
import test from 'node:test';
import { idaStyleLines } from '../../js/decompiler/ida-style.js';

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

for (const engine of [undefined, 'js']) {
  test(`a nested typed declaration is kept as written (${engine ?? 'default'})`, () => {
    const { lines } = onEngine(engine, () => idaStyleLines([
      { kind: 'sig', indent: 0, text: 'uint64 sub_1(int64 a1)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'decl', indent: 2, text: 'hex_s_1 *s_v32 = (hex_s_1 *)v32;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ]));
    const out = lines.map((l) => l.text).join('\n');
    assert.match(out, /hex_s_1 \*s_v32 = \(hex_s_1 \*\)v32;/, out);
    assert.doesNotMatch(out, /\(hex_s_1 \* s_v32\)/, out);
  });
}
