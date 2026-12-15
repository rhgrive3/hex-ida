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
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

// REG-NAMED-GLOBAL-ADDRESS (found by a review run of the app):
//   int garr[16], gA; int mix(int i){ garr[i] = gA; gA = garr[3] + 1; return gA; }
//   adrp x8,0x220000; adr x10,0x220180 <garr>; ldr w9,[x8,#0x17c] <gA>;
//   str w9,[x10,w0,sxtw #2]; ...
// The bare symbol `garr` denotes the array's address (the unnamed spelling is
// `&global_220180`) but was declared `uint64 garr;` inside the body, so the
// indexed store went through an uninitialised pointer. Expected: an
// incomplete-array declaration whose name evaluates to the address.
const MIX = ['adrp x8, 0x220000', 'adr x10, 0x220180', 'ldr w9, [x8, #0x17c]', 'str w9, [x10, w0, sxtw #2]',
  'ldr w9, [x10, #0xc]', 'add w0, w9, #0x1', 'str w0, [x8, #0x17c]', 'ret'];
const mixSymbols = (addr) => ({ 0x220180n: 'garr', 0x22017cn: 'gA' })[BigInt(addr)] ?? null;

test('REG-NAMED-GLOBAL-ADDRESS: a symbol rendered as an address is never declared as a local', () => {
  const result = run(MIX, { symbolFor: mixSymbols });
  const body = bodyOf(result);
  assert.ok(!body.some((t) => /^\w[\w\s*]*\b(?:garr|gA)\s*;/.test(t)), `globals declared as locals:\n${body.join('\n')}`);
  assert.ok(body.some((t) => /\(garr\)\)\[.*\] = gA;$/.test(t)), body.join('\n'));
  const prelude = preludeOf(result);
  assert.ok(prelude.includes('extern uint8 garr[]; /* hex: named global address 0x220180 */'), prelude.join('\n'));
  assert.ok(prelude.includes('extern uint32 gA; /* hex: named global storage at 0x22017C */'), prelude.join('\n'));
  for (const line of prelude.filter((t) => /named global/.test(t))) assert.ok(isStandaloneGlobalPreludeDeclaration(line), line);
});

test('REG-NAMED-GLOBAL-ADDRESS negative control: the unnamed address spelling is unchanged', () => {
  const body = bodyOf(run(MIX));
  assert.ok(body.some((t) => t.includes('(&global_220180)')), body.join('\n'));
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
  assert.equal(isStandaloneGlobalPreludeDeclaration('extern uint8 garr[]; /* hex: named global address 0x220180 */'), true);
  assert.equal(isStandaloneGlobalPreludeDeclaration('extern uint32 garr[]; /* hex: named global address 0x220180 */'), false);
  assert.equal(isStandaloneGlobalPreludeDeclaration('extern uint8 garr[];'), false);
});

// REG-GLOBAL-WINDOW-ALIAS (same `mix` function): the reload of `garr[3]` is
// spelled `global_22018C` and was declared as its own zero-initialised static,
// so it never saw the store through `garr` / `&global_220180`. With gA = 5 and
// i = 3 the closure returned 1; the machine code returns 6. Expected: the value
// global is spelled as bytes of the storage window it lies in.
function hostCompiler() {
  for (const bin of [process.env.CLANG, '/usr/bin/clang', 'clang', 'gcc', '/usr/bin/gcc'].filter(Boolean)) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

function runC(source) {
  const bin = hostCompiler();
  assert.ok(bin, 'a host C compiler (clang or gcc) is required for the execution check');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-window-alias-'));
  try {
    fs.writeFileSync(path.join(dir, 'case.c'), source);
    const exe = path.join(dir, 'case');
    const cc = spawnSync(bin, ['-w', '-O1', '-o', exe, path.join(dir, 'case.c')], { encoding: 'utf8', timeout: 60000 });
    assert.equal(cc.status, 0, cc.stderr);
    const ran = spawnSync(exe, [], { encoding: 'utf8', timeout: 10000 });
    return { status: ran.status, stdout: ran.stdout };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const textOf = (result) => result.lines.map((l) => String(l.text ?? '')).join('\n');

test('REG-GLOBAL-WINDOW-ALIAS: a constant-offset reload aliases the named array it lies in', () => {
  const result = run(MIX, { name: 'mix', symbolFor: mixSymbols });
  const prelude = preludeOf(result);
  const alias = '#define global_22018C (*(uint32 *)((uint8_t *)garr + 0xC)) /* hex: global window alias of garr */';
  assert.ok(prelude.includes(alias), prelude.join('\n'));
  assert.ok(!prelude.some((t) => /^static\s+\w+\s+global_22018C\b/.test(t)), 'no separate storage for garr[3]');
  assert.ok(isStandaloneGlobalPreludeDeclaration(alias), 'the translation unit packager strips the alias');
  const harness = `${textOf(result)}
uint8 garr[64] __attribute__((aligned(16)));
uint32 gA;
int main(void) { gA = 5; int r = mix(3); return (r == 6 && ((uint32 *)garr)[3] == 5 && gA == 6) ? 0 : 1; }
`;
  assert.equal(runC(harness).status, 0, harness);
});

test('REG-GLOBAL-WINDOW-ALIAS: the unnamed spelling aliases the address-taken buffer', () => {
  const result = run(MIX, { name: 'mix' });
  const prelude = preludeOf(result);
  assert.ok(prelude.includes('#define global_22018C (*(uint32 *)((uint8_t *)__hex_global_220180_buf + 0xC)) /* hex: global window alias of global_220180 */'), prelude.join('\n'));
  const harness = `${textOf(result)}
int main(void) { global_22017C = 5; int r = mix(3); return (r == 6 && global_22017C == 6) ? 0 : 1; }
`;
  assert.equal(runC(harness).status, 0, harness);
});

test('REG-GLOBAL-WINDOW-ALIAS negative controls: globals outside every window keep their own storage', () => {
  // gA (0x22017C) lies below garr's window and keeps its own declaration.
  const prelude = preludeOf(run(MIX, { name: 'mix' }));
  assert.ok(prelude.includes('static uint64 global_22017C = 0;'), prelude.join('\n'));
  // Mixed access widths are never aliased.
  const mixed = ['adrp x8, 0x220000', 'adr x10, 0x220180', 'str w0, [x10, w0, sxtw #2]',
    'ldr w9, [x10, #0x10]', 'ldr x11, [x10, #0x10]', 'add x0, x11, x9', 'ret'];
  const mixedPrelude = preludeOf(run(mixed, { name: 'mixw' }));
  assert.ok(!mixedPrelude.some((t) => t.includes('global window alias')), mixedPrelude.join('\n'));
  assert.equal(isStandaloneGlobalPreludeDeclaration('#define global_22018C (*(uint32 *)((uint8_t *)garr + 0xC))'), false);
  assert.equal(isStandaloneGlobalPreludeDeclaration('#define global_22018C (*(uint32 *)((uint8_t *)garr + 0xC)) /* hex: global window alias of garr */'), true);
});
