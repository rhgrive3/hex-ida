import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzedFixture } from './helpers/loader-dwarf.mjs';
import { parseDebugInfo, subprogramEntry } from '../js/analysis/debug/dwarf.js';

// Ground truth: tests/fixtures/loader-truth/opt.c, compiled by GCC -O2 -gz.
test('REG-DWARF-SPLIT-FUNCTION a function split into hot and cold parts keeps its prototype', async () => {
  const { signature, image } = await analyzedFixture('x64-gcc-gz.o');
  assert.ok(image.symbols.some((s) => s.name === 'may_fail.cold'));
  assert.equal(signature('may_fail'), 'int may_fail(struct item * it, enum level lv, int k)');
  assert.equal(signature('log_all'), 'int log_all(const char * fmt, ...)');
});

test('REG-DWARF-CONSTPROP a removed argument does not shift the later ones', async () => {
  // GCC: `int helper(int a, int b, int c)` becomes helper.constprop.0(a, c).
  const { signature } = await analyzedFixture('x64-gcc-gz.o');
  assert.equal(signature('helper.constprop.0'), 'int helper(int a, int c)');
});

test('anonymous and unnamed aggregate members are reachable', async () => {
  const { analysis } = await analyzedFixture('x64-gcc-gz.o');
  assert.deepEqual(analysis.dwarfTypes.item.fields.map((f) => `${f.offset} ${f.name}`), ['0 u', '4 lo', '6 hi', '8 next', '16 visit']);
  assert.deepEqual(analysis.dwarfTypes.item_u.fields.map((f) => f.name), ['i', 'f']);
});

test('a malformed range list yields no entry address', () => {
  // CU { subprogram(name "f", ranges=sec_offset) } with a DW_RLE opcode 9.
  const abbrev = Uint8Array.from([1, 0x11, 1, 0, 0, 2, 0x2e, 0, 0x03, 0x08, 0x55, 0x17, 0, 0, 0]);
  const body = [5, 0, 1, 8, 0, 0, 0, 0, 1, 2, 0x66, 0, 12, 0, 0, 0, 0];
  const info = Uint8Array.from([body.length, 0, 0, 0, ...body]);
  for (const list of [[9], [7, 0, 0], [4, 0x20, 0x10, 0]]) {
    const rnglists = Uint8Array.from([8 + list.length, 0, 0, 0, 5, 0, 8, 0, 0, 0, 0, 0, ...list]);
    const parsed = parseDebugInfo({ debug_info:info, debug_abbrev:abbrev, debug_rnglists:rnglists }, undefined, { endian:'little' });
    const die = [...parsed.dies.values()].find((d) => d.tag === 0x2e);
    assert.equal(subprogramEntry(die, parsed), null);
  }
});
