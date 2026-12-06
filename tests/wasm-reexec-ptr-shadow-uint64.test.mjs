import test from 'node:test';
import assert from 'node:assert/strict';

import { rewritePointers } from '../js/decompiler/ida-pointers.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';

// Reexecutable C only has <stdint.h>. The shadow pointer of a uint64_t
// parameter must be spelled `uint64_t *`; the IDA-style `uint64` has no typedef
// in such output (he-149-O2/O3 failed to compile on `uint64 *s_a1`).
function recs(lines) {
  return lines.map((code, idx) => ({
    src: { row: idx }, indent: 0, code, lits: [], cmt: '',
    kind: idx === 0 ? 'sig' : 'stmt', blank: false, removed: false,
  }));
}

for (const engine of ['wasm', 'js']) {
  test(`reexecutable shadow pointer uses uint64_t (${engine})`, () => {
    const wasmCallsBefore = getWasmCallCount('ida_pointers_full');
    const out = rewritePointers(recs([
      'uint64_t read_two(uint64_t a1)',
      '{',
      'uint64_t v1;',
      'uint64_t v2;',
      'v1 = *(uint64_t *)((uintptr_t)a1 + 0);',
      'v2 = *(uint64_t *)((uintptr_t)a1 + 8);',
      'return v1 + v2;',
      '}',
    ]), { reexecutable: true, _engine: engine });
    if (engine === 'wasm') {
      assert.ok(getWasmCallCount('ida_pointers_full') > wasmCallsBefore, 'WASM regression must exercise the native rewrite, not JS fallback');
    }
    const text = out.map((r) => r.code).join('\n');
    assert.match(text, /uint64_t \*s_a1 = \(uint64_t \*\)a1;/);
    assert.doesNotMatch(text, /\buint64\b/);
  });
}
