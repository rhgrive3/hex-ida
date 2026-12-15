// REG-NAMED-GLOBAL-STORAGE
//
// Found by using the app on a static ARM64 ELF built from
//   int g_counter;  int bump(void) { return ++g_counter; }
// (clang-18 -O2 --target=aarch64-linux-gnu; .bss symbol g_counter @ 0x220438):
//   adrp x8, 0x220000 ; ldr w9, [x8, #0x438] ; add w0, w9, #1
//   str  w0, [x8, #0x438] ; ret
// The semantic emitter renders the global under its symbol name, and the C
// output closure, which only recognised `global_*` spellings as globals,
// declared `uint64 g_counter;` inside the function body. The read became a read
// of an uninitialised local, and the IDA-style Pseudo-C view then dropped the
// store as a dead write to that local, publishing
//   unsigned int g_counter;  return g_counter + 1;
// Expected: the global stays file-scope storage, declared with the access width,
// and the store survives every view.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../js/blocks.js';
import { decompile } from '../js/decompile.js';
import { formatCleanViewLines } from '../js/decompiler/clean-view.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { isStandaloneGlobalPreludeDeclaration } from '../js/decompiler/c-output-closure.js';

const BASE = 0x210344n;

function modelOf(lines) {
  const rows = lines.map((line, i) => {
    const s = line.trim();
    const p = s.indexOf(' ');
    return { row: i, address: BASE + BigInt(i * 4), mn: p < 0 ? s : s.slice(0, p), ops: p < 0 ? '' : s.slice(p + 1) };
  });
  const rowOfAddress = (addr) => {
    const d = addr - BASE;
    return d < 0n || d >= BigInt(lines.length * 4) ? null : Number(d / 4n);
  };
  return { model: buildSemanticModel(rows, { startRow: 0, endRow: rows.length - 1, rowOfAddress }), rowOfAddress };
}

const BUMP = ['adrp x8, 0x220000', 'ldr w9, [x8, #0x438]', 'add w0, w9, #0x1', 'str w0, [x8, #0x438]', 'ret'];
const symbolFor = (addr) => (BigInt(addr) === 0x220438n ? 'g_counter' : null);

function run(lines, opts = {}) {
  const { model, rowOfAddress } = modelOf(lines);
  return decompile(model, { name: 'bump', rowOfAddress, addr: BASE, ...opts });
}

function bodyOf(result) {
  const sig = result.lines.findIndex((l) => l.kind === 'sig');
  return result.lines.slice(sig + 1).map((l) => String(l.text ?? '').trim());
}

function preludeOf(result) {
  const sig = result.lines.findIndex((l) => l.kind === 'sig');
  return result.lines.slice(0, sig).map((l) => String(l.text ?? '').trim());
}

test('REG-NAMED-GLOBAL-STORAGE: a symbol-named global is never declared as a function local', () => {
  const result = run(BUMP, { symbolFor });
  const body = bodyOf(result);
  assert.ok(!body.some((t) => /^(?:u?int\d+|unsigned\s+int|int)\s+g_counter\s*;/.test(t)),
    `g_counter must not be a local:\n${body.join('\n')}`);
  assert.ok(body.includes('g_counter++;'), `the store to the global must be kept:\n${body.join('\n')}`);
  const decl = preludeOf(result).filter((t) => /\bg_counter\b/.test(t));
  assert.deepEqual(decl, ['extern uint32 g_counter; /* hex: named global storage at 0x220438 */'],
    'declared once at file scope with the 4-byte access width');
  assert.ok(isStandaloneGlobalPreludeDeclaration(decl[0]), 'the translation unit packager strips the line');
});

test('REG-NAMED-GLOBAL-STORAGE: the IDA-style Pseudo-C view keeps the store to the global', () => {
  const result = run(BUMP, { symbolFor });
  const raw = result.lines.map((l, i) => ({ ...l, text: String(l.text ?? ''), _origIdx: i }));
  const clean = formatCleanViewLines(raw, { hideTypedefPrelude: false, elideDeadSpills: true, refineAppleSwift: true });
  const ida = idaStyleLines(clean.lines, { hideCompilePrelude: false, symbolFor }).lines.map((l) => String(l.text ?? '').trim());
  const sig = ida.findIndex((t) => /\bbump\s*\(/.test(t));
  const body = ida.slice(sig + 1);
  assert.ok(body.some((t) => /^g_counter(?:\+\+|\s*=|\s*\+=)/.test(t)), `store dropped in IDA view:\n${body.join('\n')}`);
  assert.ok(!body.some((t) => /^(?:unsigned\s+int|int|_DWORD|u?int\d+)\s+g_counter\s*;/.test(t)), `g_counter declared as local:\n${body.join('\n')}`);
});

test('REG-NAMED-GLOBAL-STORAGE: mixed access widths fall back to a 64-bit declaration', () => {
  const lines = ['adrp x8, 0x220000', 'ldr x9, [x8, #0x438]', 'add w0, w9, #0x1', 'str w0, [x8, #0x438]', 'ret'];
  const result = run(lines, { symbolFor });
  const decl = preludeOf(result).filter((t) => /\bg_counter\b/.test(t));
  assert.deepEqual(decl, ['extern uint64 g_counter; /* hex: named global storage at 0x220438 */']);
  assert.ok(!bodyOf(result).some((t) => /^\w+\s+g_counter\s*;/.test(t)));
});

test('REG-NAMED-GLOBAL-STORAGE negative control: unnamed globals keep the global_* contract', () => {
  const result = run(BUMP);
  const prelude = preludeOf(result);
  assert.ok(prelude.includes('static uint64 global_220438 = 0;'), prelude.join('\n'));
  assert.ok(!prelude.some((t) => t.includes('named global storage')));
  assert.ok(bodyOf(result).includes('global_220438++;'));
});

test('REG-NAMED-GLOBAL-STORAGE negative control: only the marked form is a stripped prelude line', () => {
  assert.equal(isStandaloneGlobalPreludeDeclaration('extern uint32 g_counter;'), false);
  assert.equal(isStandaloneGlobalPreludeDeclaration('extern int g_counter; /* hex: named global storage at 0x220438 */'), false);
  assert.equal(isStandaloneGlobalPreludeDeclaration('extern uint32 g_counter; /* hex: named global storage at 0xzz */'), false);
  assert.equal(isStandaloneGlobalPreludeDeclaration('uint32 g_counter; /* hex: named global storage at 0x220438 */'), false);
  assert.equal(isStandaloneGlobalPreludeDeclaration('extern uint32 g_counter; /* hex: named global storage at 0x220438 */'), true);
});
