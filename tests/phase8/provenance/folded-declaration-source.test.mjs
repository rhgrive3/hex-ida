import test from 'node:test';
import assert from 'node:assert/strict';
import { idaStyleLines } from '../../../js/decompiler/ida-style.js';
import { getWasmCallCount, resetAllTelemetry } from '../../../js/core/wasm-telemetry.js';

const line = (kind, indent, text, ...addresses) => ({
  kind, indent, text, row: null, addr: addresses[0] ?? null, note: null, source: { addresses, rows: [] },
});
const input = () => [
  line('sig', 0, 'uint32_t apply_damage(uint32_t* a1, uint64_t a2)', 0x490n),
  line('ctrl', 0, '{'),
  line('decl', 1, 'uint32_t v1;', 0x4c4n),
  line('decl', 1, 'uint32_t v11;', 0x4a8n),
  line('blank', 0, ''),
  line('stmt', 1, 'v11 = a1[8] - (uint32_t)a2 * a1[9];', 0x4a8n, 0x4a0n, 0x49cn, 0x4a4n),
  line('stmt', 1, 'a1[8] = v11;', 0x4acn),
  line('ctrl', 1, 'if ((int32_t)v11 > 0) {', 0x4b4n, 0x4b0n),
  line('stmt', 2, 'v1 = v11;', 0x4b8n),
  line('ctrl', 1, '} else {'),
  line('stmt', 2, 'v1 = 0;', 0x4c0n),
  line('ctrl', 1, '}'),
  line('stmt', 1, 'return v1;', 0x4dcn),
  line('ctrl', 0, '}'),
];

for (const [mode, options] of [['js', { _engine: 'js' }], ['wasm', { _engine: 'wasm' }]]) {
  test(`REG-LINE-MAP-OPERANDS: a declaration with a value has the instructions of the value (${mode})`, () => {
    resetAllTelemetry();
    const { lines: out } = idaStyleLines(input(), options);
    assert.equal(getWasmCallCount('ida_style_full') > 0, mode === 'wasm');
    const at = (re) => {
      const found = out.filter((l) => re.test(l.text));
      assert.equal(found.length, 1, `${re}: ${out.map((l) => l.text).join('\n')}`);
      return found[0];
    };
    const value = at(/= a1\[8\] - /);
    assert.equal(value.kind, 'decl');
    assert.deepEqual([...value.source.addresses].sort(), [0x49cn, 0x4a0n, 0x4a4n, 0x4a8n]);
    // The merged assignment does not leak into a neighbour.
    assert.deepEqual(at(/a1\[8\] = /).source.addresses, [0x4acn]);
    assert.ok(!at(/^return/).source.addresses.includes(0x49cn));
  });
}
