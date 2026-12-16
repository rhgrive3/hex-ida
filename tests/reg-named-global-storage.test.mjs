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
import { createRenderedGlobalLedger, recordRenderedGlobalValue, publishRenderedGlobals } from '../js/decompiler/rendered-globals.js';
import { buildCTranslationUnit } from '../js/analysis/query/translation-unit.js';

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

test('REG-NAMED-GLOBAL-STORAGE: mixed access widths fall back to a 64-bit declaration and preserve narrow stores', () => {
  const lines = ['adrp x8, 0x220000', 'ldr x9, [x8, #0x438]', 'add w0, w9, #0x1', 'str w0, [x8, #0x438]', 'ret'];
  const result = run(lines, { name: 'bump_mixed', symbolFor });
  const decl = preludeOf(result).filter((t) => /\bg_counter\b/.test(t));
  assert.deepEqual(decl, ['extern uint64 g_counter; /* hex: named global storage at 0x220438 */']);
  assert.ok(!bodyOf(result).some((t) => /^\w+\s+g_counter\s*;/.test(t)));
  const code = textOf(result);
  assert.match(code, /\*\(uint32 \*\)&g_counter\s*=/, code);
  const harness = `${code}
uint64 g_counter = 0x1122334400000000ULL;
int main(void) { bump_mixed(); return g_counter == 0x1122334400000001ULL ? 0 : 1; }
`;
  const ran = runC(harness);
  assert.equal(ran.status, 0, `${ran.stderr}\n${harness}`);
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

function runC(source, extraFlags = []) {
  const bin = hostCompiler();
  assert.ok(bin, 'a host C compiler (clang or gcc) is required for the execution check');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-window-alias-'));
  try {
    fs.writeFileSync(path.join(dir, 'case.c'), source);
    const exe = path.join(dir, 'case');
    const cc = spawnSync(bin, ['-w', '-O1', ...extraFlags, '-o', exe, path.join(dir, 'case.c')], { encoding: 'utf8', timeout: 60000 });
    assert.equal(cc.status, 0, cc.stderr);
    const ran = spawnSync(exe, [], { encoding: 'utf8', timeout: 10000 });
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const textOf = (result) => result.lines.map((l) => String(l.text ?? '')).join('\n');

test('REG-GLOBAL-WINDOW-ALIAS: a constant-offset reload aliases the named array it lies in (UBSan-clean)', () => {
  const result = run(MIX, { name: 'mix', symbolFor: mixSymbols });
  const prelude = preludeOf(result);
  const alias = '#define global_22018C (*(__hex_alias_u32 *)((uint8_t *)garr + 0xC)) /* hex: global window alias of garr */';
  const aliasTypedef = 'typedef uint32 __attribute__((aligned(1), may_alias)) __hex_alias_u32; /* hex: global window alias type */';
  const undefLine = '#undef global_22018C /* hex: global window alias end */';
  assert.ok(prelude.includes(aliasTypedef), prelude.join('\n'));
  assert.ok(prelude.includes(alias), prelude.join('\n'));
  assert.ok(result.lines.some((l) => String(l.text ?? '').trim() === undefLine), textOf(result));
  assert.ok(!prelude.some((t) => /^static\s+\w+\s+global_22018C\b/.test(t)), 'no separate storage for garr[3]');
  assert.ok(isStandaloneGlobalPreludeDeclaration(alias), 'the translation unit packager strips the alias');
  assert.ok(isStandaloneGlobalPreludeDeclaration(aliasTypedef), 'the translation unit packager strips the alias typedef');
  assert.ok(isStandaloneGlobalPreludeDeclaration(undefLine), 'the translation unit packager strips the alias #undef');
  const harness = `${textOf(result)}
uint8 garr[64] __attribute__((aligned(16)));
uint32 gA;
int main(void) { gA = 5; int r = mix(3); return (r == 6 && ((uint32 *)garr)[3] == 5 && gA == 6) ? 0 : 1; }
`;
  const ran = runC(harness, ['-fsanitize=undefined', '-fno-sanitize-recover=all']);
  assert.equal(ran.status, 0, `${ran.stderr}\n${harness}`);
});

test('REG-GLOBAL-WINDOW-ALIAS: the unnamed spelling aliases the address-taken buffer', () => {
  const result = run(MIX, { name: 'mix' });
  const prelude = preludeOf(result);
  assert.ok(prelude.includes('#define global_22018C (*(__hex_alias_u32 *)((uint8_t *)__hex_global_220180_buf + 0xC)) /* hex: global window alias of global_220180 */'), prelude.join('\n'));
  const harness = `${textOf(result)}
int main(void) { global_22017C = 5; int r = mix(3); return (r == 6 && global_22017C == 6) ? 0 : 1; }
`;
  const ran = runC(harness, ['-fsanitize=undefined', '-fno-sanitize-recover=all']);
  assert.equal(ran.status, 0, `${ran.stderr}\n${harness}`);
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
  assert.equal(isStandaloneGlobalPreludeDeclaration('#define global_22018C (*(__hex_alias_u32 *)((uint8_t *)garr + 0xC))'), false);
  assert.equal(isStandaloneGlobalPreludeDeclaration('#define global_22018C (*(__hex_alias_u32 *)((uint8_t *)garr + 0xC)) /* hex: global window alias of garr */'), true);
});

test('REG-NAMED-GLOBAL-STORAGE: same symbol as address and value compiles cleanly without conflicting declarations', () => {
  const both = [
    'adrp x8, 0x220000',
    'adr x10, 0x220180',
    'ldr w9, [x8, #0x17c]',
    'str w9, [x10, w0, sxtw #2]',
    'ldr w0, [x8, #0x180]',
    'ret',
  ];
  const result = run(both, { name: 'mix_both', symbolFor: mixSymbols });
  const prelude = preludeOf(result);
  const garrDecls = prelude.filter((t) => /^extern\b.*\bgarr\b/.test(t));
  assert.equal(garrDecls.length, 1, prelude.join('\n'));
  assert.match(garrDecls[0], /^extern uint8 garr\[\];/);
  const harness = `${textOf(result)}
uint8 garr[64] __attribute__((aligned(16)));
uint32 gA = 9;
int main(void) { ((uint32 *)garr)[0] = 41; return (mix_both(2) == 41 && ((uint32 *)garr)[2] == 9) ? 0 : 1; }
`;
  const ran = runC(harness, ['-fsanitize=undefined', '-fno-sanitize-recover=all']);
  assert.equal(ran.status, 0, `${ran.stderr}\n${harness}`);
});

test('REG-NAMED-GLOBAL-STORAGE: symbol name collision across addresses keeps distinct global_HEX storage', () => {
  const collided = [
    'adrp x8, 0x220000',
    'ldr w9, [x8, #0x438]',
    'ldr w10, [x8, #0x43c]',
    'add w0, w9, w10',
    'ret',
  ];
  const dupSym = (addr) => (BigInt(addr) === 0x220438n || BigInt(addr) === 0x22043cn ? 'dup_g' : null);
  const result = run(collided, { name: 'read_dup', symbolFor: dupSym });
  const code = textOf(result);
  assert.match(code, /global_220438/, code);
  assert.match(code, /global_22043C/, code);
  assert.doesNotMatch(code, /extern uint64 dup_g;/, code);
  const harness = `${code}
int main(void) { global_220438 = 3; global_22043C = 4; return read_dup() == 7 ? 0 : 1; }
`;
  const ran = runC(harness, ['-fsanitize=undefined', '-fno-sanitize-recover=all']);
  assert.equal(ran.status, 0, `${ran.stderr}\n${harness}`);
});

test('REG-NAMED-GLOBAL-ADDRESS: translation unit packager declares renderedGlobalAddresses without uncovered-identifier', () => {
  const result = run(MIX, { name: 'mix', symbolFor: mixSymbols });
  const tu = buildCTranslationUnit([{
    address: 0x210000n,
    name: 'mix',
    pseudocode: textOf(result),
    ctx: result.ctx,
  }]);
  const tuText = String(tu?.source ?? '');
  assert.match(tuText, /extern uint8_t garr\[\];/);
  assert.doesNotMatch(tuText, /uncovered-identifier:garr/);
  assert.doesNotMatch(tuText, /body-extent-unaccounted/);
});

test('REG-NAMED-GLOBAL-STORAGE: publishRenderedGlobals preserves concrete width when merged with unobserved size', () => {
  const l1 = createRenderedGlobalLedger();
  recordRenderedGlobalValue(l1, 'g_w', 0x220438n, 0);
  const pub1 = publishRenderedGlobals(l1);
  assert.equal(pub1.renderedGlobals[0].size, null);
  assert.equal(pub1.renderedGlobals[0].mixedSize, false);

  const l2 = createRenderedGlobalLedger();
  recordRenderedGlobalValue(l2, 'g_w', 0x220438n, 4);
  const pub2 = publishRenderedGlobals(l2, pub1);
  assert.equal(pub2.renderedGlobals[0].size, 4);
  assert.equal(pub2.renderedGlobals[0].mixedSize, false);

  const l3 = createRenderedGlobalLedger();
  recordRenderedGlobalValue(l3, 'g_w', 0x220438n, 8);
  const pub3 = publishRenderedGlobals(l3, pub2);
  assert.equal(pub3.renderedGlobals[0].size, null);
  assert.equal(pub3.renderedGlobals[0].mixedSize, true);
});

test('REG-NAMED-GLOBAL-STORAGE: memcpy(garr, ...) + scalar load avoids int-to-pointer UB and TU strips alias #undef', () => {
  const MEMCPY = ['adr x0, 0x220180', 'mov x2, #16', 'bl 0x210360', 'adrp x8, 0x220000', 'ldr w0, [x8, #0x180]', 'ret'];
  const sym = (a) => (BigInt(a) === 0x220180n ? 'garr' : (BigInt(a) === 0x210360n ? 'memcpy' : null));
  const res = run(MEMCPY, { name: 'copy_and_read', symbolFor: sym });
  const text = res.lines.map((l) => String(l.text ?? '')).join('\n');
  assert.match(text, /extern uint8 garr\[\];/, text);
  assert.doesNotMatch(text, /extern uint32 garr;/, text);

  // Translation unit packager strips trailing #undef and does not degrade mix to __builtin_trap().
  const mixRes = run(MIX, { name: 'mix', symbolFor: (a) => ({ [0x22017cn]: 'gA', [0x220180n]: 'garr' }[BigInt(a)] || null) });
  const mixText = mixRes.lines.map((l) => String(l.text ?? '')).join('\n');
  const tu = buildCTranslationUnit([{ address: BASE, name: 'mix', pseudocode: mixText, ctx: mixRes.ctx }]);
  assert.doesNotMatch(tu.source, /body-extent-unaccounted/, tu.source);
  assert.doesNotMatch(tu.source, /#undef global_22018C/, tu.source);

  // recordRenderedGlobalValue rejects boolean/Infinity/non-integer widths.
  const ledger = createRenderedGlobalLedger();
  recordRenderedGlobalValue(ledger, 'g_bool', 0x1000n, true);
  recordRenderedGlobalValue(ledger, 'g_inf', 0x2000n, 4);
  recordRenderedGlobalValue(ledger, 'g_inf', 0x2000n, Infinity);
  recordRenderedGlobalValue(ledger, 'g_inf', 0x2000n, 1.5);
  const pub = publishRenderedGlobals(ledger);
  assert.equal(pub.renderedGlobals.find((e) => e.name === 'g_bool')?.size, null);
  assert.equal(pub.renderedGlobals.find((e) => e.name === 'g_inf')?.size, 4);
  assert.equal(pub.renderedGlobals.find((e) => e.name === 'g_inf')?.mixedSize, false);
});

test('REG-NAMED-GLOBAL-STORAGE: pure scalar adr+ldr return keeps symbol name and extern declaration', () => {
  const scalarRet = ['adr x10, 0x220180', 'ldr w0, [x10]', 'ret'];
  const sym = (addr) => (BigInt(addr) === 0x220180n ? 'garr' : null);
  const result = run(scalarRet, { name: 'read_scalar', symbolFor: sym });
  const code = textOf(result);
  assert.match(code, /extern uint32 garr;/, code);
  assert.match(code, /return garr;/, code);
  assert.doesNotMatch(code, /global_220180/, code);
});

test('REG-NAMED-GLOBAL-ADDRESS: binary-backed global in another section is not hijacked by external array window', async () => {
  const { closeFunctionOutput } = await import('../js/decompiler/c-output-closure.js');
  const rodataBytes = new Uint8Array([0x44, 0x33, 0x22, 0x11, 0, 0, 0, 0]);
  const baseResult = {
    name: 'read_ro',
    lines: [
      { kind: 'sig', indent: 0, text: 'uint32 read_ro(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: '    ((uint8_t *)g_small)[0] = 1;' },
      { kind: 'stmt', indent: 1, text: '    return global_220190;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
    ctx: {
      renderedGlobals: [],
      renderedGlobalAddresses: [{ name: 'g_small', address: 0x220180n }],
    },
  };
  const closed = closeFunctionOutput(baseResult, {
    sections: [{ name: '.rodata', vaddr: 0x220190n, size: 8, bytes: rodataBytes }],
  });
  const text = (closed.lines || []).map((l) => l.text).join('\n');
  assert.doesNotMatch(text, /#define global_220190/, text);
  assert.match(text, /0x11223344/, text);
  assert.ok(Array.isArray(closed.globalEvidence) && closed.globalEvidence.some((e) => e.name === 'global_220190'));
});

test('REG-NAMED-GLOBAL-ADDRESS: IDA clean view hides both __hex_alias_u* typedef and trailing #undef', async () => {
  const { idaStyleLines } = await import('../js/decompiler/ida-style.js');
  const result = run(MIX, { name: 'mix', symbolFor: mixSymbols });
  const styled = idaStyleLines(result.lines, { hideCompilePrelude: true, symbolFor: mixSymbols });
  const out = styled.lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
  assert.doesNotMatch(out, /__hex_alias_u\d+/, out);
  assert.doesNotMatch(out, /#undef\s+global_/, out);
});

test('REG-NAMED-GLOBAL-ADDRESS: hasPointerReturn inspects only function signature head, not body expressions or forward decls', async () => {
  const { isRenderedGlobalUsedAsAddress } = await import('../js/decompiler/rendered-globals.js');
  // Non-pointer return with multiplication before a call in body must NOT false-positive.
  assert.equal(
    isRenderedGlobalUsedAsAddress('int32 foo(uint64 a1)\n{\n    uint64 x = a1 * helper(1);\n    return g_val;\n}', 'g_val'),
    false,
  );
  // Forward pointer-returning declaration before non-pointer function must NOT false-positive.
  assert.equal(
    isRenderedGlobalUsedAsAddress('extern void *helper(int x);\nint32 foo(void)\n{\n    return g_val;\n}', 'g_val'),
    false,
  );
  // Actual pointer-returning signatures DO classify bare `return g_val;` as address use.
  assert.equal(
    isRenderedGlobalUsedAsAddress('void *get_ptr(void)\n{\n    return g_val;\n}', 'g_val'),
    true,
  );
  assert.equal(
    isRenderedGlobalUsedAsAddress('static const uint8_t **get_pp(int x)\n{\n    return g_val;\n}', 'g_val'),
    true,
  );
});

test('REG-NAMED-GLOBAL-ADDRESS: pointer-call detection checks only true pointer parameter positions', async () => {
  const { isRenderedGlobalUsedAsAddress } = await import('../js/decompiler/rendered-globals.js');
  // Non-pointer argument positions must NOT trigger address classification.
  assert.equal(isRenderedGlobalUsedAsAddress('void f(void *buf) { memset(buf, g_fill, g_len); }', 'g_fill'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(void *buf) { memset(buf, g_fill, g_len); }', 'g_len'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(void *d, void *s) { memcpy(d, s, g_len); }', 'g_len'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(void *buf) { write(g_fd, buf, g_len); }', 'g_fd'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(void *buf) { write(g_fd, buf, g_len); }', 'g_len'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(char *b) { snprintf(b, g_cap, "%d", g_val); }', 'g_cap'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(char *b) { snprintf(b, g_cap, "%d", g_val); }', 'g_val'), false);
  // True pointer argument positions DO trigger address classification.
  assert.equal(isRenderedGlobalUsedAsAddress('void f(void) { memset(g_buf, 0, 16); }', 'g_buf'), true);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(void *d) { memcpy(d, g_src, 16); }', 'g_src'), true);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(int fd) { write(fd, g_buf, 16); }', 'g_buf'), true);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(char *b) { snprintf(b, 32, g_fmt, 1); }', 'g_fmt'), true);
});

test('REG-NAMED-GLOBAL-STORAGE: standard macro names (stdout/errno) fall back to global_HEX without host header aliasing', () => {
  const lines = ['adrp x8, 0x220000', 'ldr w0, [x8, #0x400]', 'ret'];
  const result = run(lines, { name: 'read_errno', symbolFor: (a) => (BigInt(a) === 0x220400n ? 'errno' : null) });
  const code = textOf(result);
  assert.match(code, /global_220400/, code);
  assert.doesNotMatch(code, /extern\s+\w+\s+errno;/, code);
  assert.doesNotMatch(code, /\buint(?:32|64)\s+errno\b/, code);
  assert.doesNotMatch(code, /#include <errno\.h>/, code);
});

test('REG-NAMED-GLOBAL-ADDRESS: same symbol name across different addresses keeps distinct global_HEX buffers', () => {
  const twoArr = [
    'adr x10, 0x220180',
    'str w0, [x10]',
    'adr x11, 0x220200',
    'ldr w0, [x11]',
    'ret',
  ];
  const dupAddrSym = (a) => (BigInt(a) === 0x220180n || BigInt(a) === 0x220200n ? 'dup_arr' : null);
  const res = run(twoArr, { name: 'dup_addr', symbolFor: dupAddrSym });
  const code = textOf(res);
  assert.match(code, /global_220180/, code);
  assert.match(code, /global_220200/, code);
  assert.doesNotMatch(code, /extern uint8 dup_arr\[\];/, code);
});
