// REG-LANDING-PAD-ENTRY-REGS: registers in an exception landing pad are the
// pad's own, not the arguments of the function.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSemanticModel } from '../../js/blocks.js';
import { decompile } from '../../js/decompile.js';

const BASE = 0x100000n;
const UNWIND = 0x300100n;

test('a store in a landing pad writes through its own x0, not argument 1', () => {
  const rows = [
    'sub sp, sp, #0x20',
    'stp x29, x30, [sp, #0x10]',
    'bl #0x300000',
    'ldp x29, x30, [sp, #0x10]',
    'add sp, sp, #0x20',
    'ret',
    'mov x19, x0', // entered by the unwinder only
    'ldr w8, [x0, #8]',
    'sub w8, w8, #1',
    'str w8, [x0, #8]',
    'mov x0, x19',
    'bl #0x300100',
  ].map((text, row) => {
    const at = text.indexOf(' ');
    return { row, address: BASE + BigInt(row * 4), mn: at < 0 ? text : text.slice(0, at), ops: at < 0 ? '' : text.slice(at + 1) };
  });
  const rowOfAddress = (a) => rows.find((r) => r.address === BigInt(a))?.row ?? null;
  const symbolFor = (a) => (BigInt(a) === UNWIND ? '__Unwind_Resume' : null);
  const model = buildSemanticModel(rows, { rowOfAddress, symbolFor, startRow: 0, endRow: rows.length - 1 });
  const res = decompile(model, {
    addr: BASE, name: 'f', rowOfAddress, addrOfRow: (r) => BASE + BigInt(r * 4), symbolFor,
    beginner: false, preserveRegisterLevel: true, _engine: 'js',
  });
  const at = res.pseudocode.indexOf('/* Exception landing pads');
  assert.ok(at >= 0, res.pseudocode);
  const pad = res.pseudocode.slice(at);
  assert.doesNotMatch(pad, /\ba1\b/, pad);
  assert.match(pad, /\*\(uint32 \*\)\(x0\w* \+ 8\) = /, pad);
});
