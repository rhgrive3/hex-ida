// REG-INDIRECT-BRANCH-ORPHANS: the case blocks behind an unresolved `br xN`
// stay reachable, and the registers they read stay defined before the branch.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSemanticModel } from '../../js/blocks.js';
import { blocksWithoutDirectEntry } from '../../js/expr.js';
import { decompile, decompiledText } from '../../js/decompile-legacy.js';
import { idaStyleLines, liftReexecutableLines } from '../../js/decompiler/ida-style.js';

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

const BASE = 0x100000n;
function modelOf(lines) {
  const rows = lines.map((text, row) => {
    const at = text.indexOf(' ');
    return { row, address: BASE + BigInt(row * 4), mn: at < 0 ? text : text.slice(0, at), ops: at < 0 ? '' : text.slice(at + 1) };
  });
  const rowOfAddress = (a) => rows.find((r) => r.address === BigInt(a))?.row ?? null;
  const model = buildSemanticModel(rows, { rowOfAddress, symbolFor: () => null, startRow: 0, endRow: rows.length - 1 });
  return { model, opts: { addr: BASE, name: 'f', rowOfAddress, symbolFor: () => null, beginner: false } };
}

const SWITCH = [
  'mov x19, x0',
  'add x27, x0, #0x20',
  'bl #0x300000',
  'ldr x9, [x19, x0, lsl #3]',
  'br x9',
  'mov x0, x27', //        0x100014
  'bl #0x300100',
  'ret',
  'mov x0, x19', //        0x100020
  'bl #0x300200',
  'ret',
];

test('case blocks of an unresolved br are explicit goto targets', () => {
  const { model, opts } = modelOf(SWITCH);
  assert.deepEqual(blocksWithoutDirectEntry(model), [5, 8]);
  const res = decompile(model, opts);
  const text = decompiledText(res);
  assert.match(text, /if \([^\n]* == 0x100014\) goto loc_100014;/, text);
  assert.match(text, /if \([^\n]* == 0x100020\) goto loc_100020;/, text);
  assert.match(text, /__asm\("br x9"\);/, text);
  assert.match(text, /x27 = [^\n]*(?:32|0x20)/, `the case reads x27, so its definition must stay\n${text}`);
  for (const engine of [undefined, 'js']) {
    for (const pass of [liftReexecutableLines, idaStyleLines]) {
      const out = onEngine(engine, () => pass(res.lines)).lines.map((l) => l.text).join('\n');
      for (const callee of ['sub_300000(', 'sub_300100(', 'sub_300200(']) assert.ok(out.includes(callee), `${callee} lost\n${out}`);
    }
  }
});

test('a function whose blocks all have an entry gets no extra jump', () => {
  const { model, opts } = modelOf(['cbz x0, #0x10000c', 'mov x0, #1', 'ret', 'mov x0, #2', 'ret']);
  assert.deepEqual(blocksWithoutDirectEntry(model), []);
  assert.doesNotMatch(decompiledText(decompile(model, opts)), /== 0x1000/);
});
