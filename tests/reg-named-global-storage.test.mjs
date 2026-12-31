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

test('REG-NAMED-GLOBAL-STORAGE: mixed access widths fall back to a 64-bit declaration and preserve narrow stores under gcc/clang -O2 strict aliasing', () => {
  const lines = ['adrp x8, 0x220000', 'ldr x9, [x8, #0x438]', 'add w0, w9, #0x1', 'str w0, [x8, #0x438]', 'ret'];
  const result = run(lines, { name: 'bump_mixed', symbolFor });
  const decl = preludeOf(result).filter((t) => /\bg_counter\b/.test(t));
  assert.deepEqual(decl, ['extern uint64 g_counter; /* hex: named global storage at 0x220438 */']);
  assert.ok(!bodyOf(result).some((t) => /^\w+\s+g_counter\s*;/.test(t)));
  const code = textOf(result);
  assert.match(code, /\*\(__hex_alias_u32 \*\)&g_counter\s*=/, code);
  assert.match(code, /typedef uint32 __attribute__\(\(aligned\(1\),\s*may_alias\)\) __hex_alias_u32;/, code);
  // Devin U28 / HeyDeer U26 exact non-inlined caller strict-aliasing test:
  const harness = `${code.replace(/int32 bump_mixed\(/, '__attribute__((noinline)) int32 bump_mixed(')}
uint64 g_counter = 0x1122334400000000ULL;
__attribute__((noinline)) int check_change(void) {
  uint64 old = g_counter;
  bump_mixed();
  return (g_counter != old && g_counter == 0x1122334400000001ULL) ? 0 : 1;
}
int main(void) { return check_change(); }
`;
  runCAllCompilers(harness, { strictAliasing: true });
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
const _compilerCache = new Map();
function probeCompiler(bin, extraFlags = []) {
  const key = `${bin}::${extraFlags.join(' ')}`;
  if (_compilerCache.has(key)) return _compilerCache.get(key);
  const ver = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (ver.error || ver.status !== 0) { _compilerCache.set(key, false); return false; }
  if (!extraFlags.length) { _compilerCache.set(key, true); return true; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-cc-probe-'));
  try {
    const src = path.join(dir, 'p.c');
    const exe = path.join(dir, 'p');
    fs.writeFileSync(src, 'int main(void) { return 0; }\n');
    const cc = spawnSync(bin, ['-O2', ...extraFlags, '-o', exe, src], { encoding: 'utf8', timeout: 15000 });
    const ok = !cc.error && cc.status === 0;
    _compilerCache.set(key, ok);
    return ok;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// REG-CI-CC-PROBES (#10281): reuse discovery only. Each source, flag
// combination and executable still goes through the original checks.
let compilerInventory;
function availableCompilers() {
  if (compilerInventory) return compilerInventory;
  const found = [];
  const seen = new Set();
  for (const bin of [process.env.CLANG, 'clang-18', '/usr/bin/clang', 'clang', 'gcc', '/usr/bin/gcc'].filter(Boolean)) {
    const ver = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (ver.error || ver.status !== 0) continue;
    const id = String(ver.stdout || '').split('\n')[0].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    _compilerCache.set(bin + '::', true);
    found.push(Object.freeze({ bin, id, isGcc: /\bgcc\b/i.test(bin) || /\bgcc\b/i.test(id) }));
  }
  compilerInventory = Object.freeze(found);
  return compilerInventory;
}

function runCWith(bin, source, extraFlags = [], optFlag = '-O2') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-window-alias-'));
  try {
    fs.writeFileSync(path.join(dir, 'case.c'), source);
    const exe = path.join(dir, 'case');
    const cc = spawnSync(bin, ['-w', optFlag, ...extraFlags, '-o', exe, path.join(dir, 'case.c')], { encoding: 'utf8', timeout: 60000 });
    assert.equal(cc.status, 0, `${bin} ${optFlag} ${extraFlags.join(' ')} failed:\n${cc.stderr}\n${source}`);
    const ran = spawnSync(exe, [], { encoding: 'utf8', timeout: 10000 });
    return { status: ran.status, stdout: ran.stdout, stderr: ran.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runC(source, extraFlags = []) {
  const compilers = availableCompilers();
  assert.ok(compilers.length > 0, 'a host C compiler (clang or gcc) is required for the execution check');
  const chosen = compilers.find((c) => probeCompiler(c.bin, extraFlags)) || compilers[0];
  const flags = probeCompiler(chosen.bin, extraFlags) ? extraFlags : [];
  return runCWith(chosen.bin, source, flags, '-O2');
}

function runCAllCompilers(source, { ubsan = true, strictAliasing = false } = {}) {
  const compilers = availableCompilers();
  assert.ok(compilers.length > 0, 'a host C compiler (clang or gcc) is required for the execution check');
  for (const c of compilers) {
    const flags = [];
    if (strictAliasing) flags.push('-fstrict-aliasing');
    if (strictAliasing && c.isGcc) flags.push('-Wstrict-aliasing=2', '-Werror=strict-aliasing');
    const ran = runCWith(c.bin, source, flags, '-O2');
    assert.equal(ran.status, 0, `${c.bin} -O2 exited ${ran.status}:\n${ran.stderr}\n${source}`);
    if (ubsan && probeCompiler(c.bin, ['-fsanitize=undefined', '-fno-sanitize-recover=all'])) {
      const ranUb = runCWith(c.bin, source, [...flags, '-fsanitize=undefined', '-fno-sanitize-recover=all'], '-O2');
      assert.equal(ranUb.status, 0, `${c.bin} -O2 -fsanitize=undefined exited ${ranUb.status}:\n${ranUb.stderr}\n${source}`);
    }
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

test('REG-NAMED-GLOBAL-ADDRESS: translation unit packager preserves faithful body (syntaxOnly=false) and window aliases', () => {
  const result = run(MIX, { name: 'mix', symbolFor: mixSymbols });
  const tu = buildCTranslationUnit([{
    address: 0x210000n,
    name: 'mix',
    pseudocode: textOf(result),
    ctx: result.ctx,
    ir: result.ir,
    types: result.types,
  }]);
  const tuText = String(tu?.source ?? '');
  assert.equal(tu.functions[0].syntaxOnly, false, `MIX must not degrade to __builtin_trap():\n${JSON.stringify(tu.unresolved)}\n${tuText}`);
  assert.doesNotMatch(tuText, /__builtin_trap\(\)/, tuText);
  assert.match(tuText, /extern uint8_t garr\[\];/, tuText);
  assert.match(tuText, /extern uint32_t gA;/, tuText);
  assert.match(tuText, /#define global_22018C \(\*\(__hex_alias_u32 \*\)\(\(uint8_t \*\)garr \+ 0xC\)\)/, tuText);
  assert.doesNotMatch(tuText, /uncovered-identifier:garr/);
  assert.doesNotMatch(tuText, /body-extent-unaccounted/);
  const harness = `${tuText}
uint8_t garr[64] __attribute__((aligned(16)));
uint32_t gA = 5;
int main(void) { int r = mix(3); return (r == 6 && ((uint32_t *)garr)[3] == 5 && gA == 6) ? 0 : 1; }
`;
  runCAllCompilers(harness, { strictAliasing: true });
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

  // Translation unit packager strips input trailing #undef from body extraction
  // (no body-extent-unaccounted / no __builtin_trap()) and wraps `mix` in a
  // balanced per-function `#define` / `#undef` scope (A-R2-2).
  const mixRes = run(MIX, { name: 'mix', symbolFor: (a) => ({ [0x22017cn]: 'gA', [0x220180n]: 'garr' }[BigInt(a)] || null) });
  const mixText = mixRes.lines.map((l) => String(l.text ?? '')).join('\n');
  const tu = buildCTranslationUnit([{ address: BASE, name: 'mix', pseudocode: mixText, ctx: mixRes.ctx }]);
  assert.equal(tu.functions[0].syntaxOnly, false, tu.source);
  assert.doesNotMatch(tu.source, /body-extent-unaccounted/, tu.source);
  const defIdx = tu.source.indexOf('#define global_22018C');
  const fnIdx = tu.source.indexOf('mix(uint64 a1) {');
  const undefIdx = tu.source.indexOf('#undef global_22018C');
  assert.ok(defIdx >= 0 && fnIdx > defIdx && undefIdx > fnIdx, tu.source);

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

  // U24: Two distinct indexed arrays both named `buf` must anonymize BOTH address expressions.
  const twoIndexed = [
    'adr x10, 0x220180',
    'str w1, [x10, w0, sxtw #2]',
    'adr x11, 0x220200',
    'ldr w0, [x11, w0, sxtw #2]',
    'ret',
  ];
  const dupBuf = (a) => (BigInt(a) === 0x220180n || BigInt(a) === 0x220200n ? 'buf' : null);
  const resIdx = run(twoIndexed, { name: 'two_indexed', symbolFor: dupBuf });
  const codeIdx = textOf(resIdx);
  assert.match(codeIdx, /&global_220180/, codeIdx);
  assert.match(codeIdx, /&global_220200/, codeIdx);
  assert.doesNotMatch(codeIdx, /\bbuf\b/, codeIdx);
  const harness = `${codeIdx}
int main(void) {
  ((uint32_t *)__hex_global_220200_buf)[2] = 77;
  int r = two_indexed(2, 99);
  return (r == 77 && ((uint32_t *)__hex_global_220180_buf)[2] == 99) ? 0 : 1;
}
`;
  runCAllCompilers(harness, { strictAliasing: true });
});

test('REG-NAMED-GLOBAL-STORAGE / U04 & U10: arbitrary user call consume(&g_counter) and variadic snprintf("%s", garr) + scalar load pass address, not scalar value', async () => {
  // U04: g_counter++ followed by consume(&g_counter) with arbitrary callee name
  const consumeLines = [
    'adrp x8, 0x220000',
    'ldr w9, [x8, #0x438]',
    'add w9, w9, #1',
    'str w9, [x8, #0x438]',
    'add x0, x8, #0x438',
    'bl 0x210360',
    'ret',
  ];
  const symU04 = (a) => ({ [0x220438n]: 'g_counter', [0x210360n]: 'consume' }[BigInt(a)] ?? null);
  const resU04 = run(consumeLines, {
    name: 'inc_and_consume',
    symbolFor: symU04,
    callPrototypeFor: (t) => (BigInt(t) === 0x210360n ? { name: 'consume', arity: 1, params: [{ type: 'void *' }] } : null),
  });
  const codeU04 = textOf(resU04);
  assert.match(codeU04, /extern uint8 g_counter\[\];/, codeU04);
  assert.match(codeU04, /#define global_220438 \(\*\(__hex_alias_u32 \*\)\(\(uint8_t \*\)g_counter \+ 0x0\)\)/, codeU04);
  assert.match(codeU04, /consume\(g_counter\)/, codeU04);
  const harnessU04 = `${codeU04}
uint8 g_counter[16] __attribute__((aligned(8)));
static void *seen_ptr = 0;
uint64 consume(void *p) { seen_ptr = p; return *(uint32 *)p; }
int main(void) {
  *(uint32 *)g_counter = 10;
  uint64 r = inc_and_consume();
  return (r == 11 && seen_ptr == (void *)g_counter && *(uint32 *)g_counter == 11) ? 0 : 1;
}
`;
  runCAllCompilers(harnessU04, { strictAliasing: true });

  // U10: snprintf(dst, 32, "%s", garr) + scalar load of first 4 bytes of garr
  const snprintfLines = [
    'mov x1, #32',
    'adr x2, 0x220900',
    'adr x3, 0x220438',
    'bl 0x210370',
    'adrp x8, 0x220000',
    'ldr w0, [x8, #0x438]',
    'ret',
  ];
  const symU10 = (a) => ({ [0x220438n]: 'garr', [0x210370n]: 'snprintf' }[BigInt(a)] ?? null);
  const resU10 = run(snprintfLines, {
    name: 'fmt_and_read',
    symbolFor: symU10,
    stringFor: (a) => (BigInt(a) === 0x220900n ? '%s' : null),
  });
  const codeU10 = textOf(resU10);
  assert.match(codeU10, /extern uint8 garr\[\];/, codeU10);
  assert.match(codeU10, /snprintf\([^;]+,\s*"%s",\s*garr\)/, codeU10);
  assert.match(codeU10, /return global_220438;/, codeU10);
  const harnessU10 = `${codeU10}
#include <string.h>
uint8 garr[32] __attribute__((aligned(8))) = "ABCD";
int main(void) {
  char dst[32] = {0};
  int32 w = fmt_and_read((uint64)(uintptr_t)dst);
  return (strcmp(dst, "ABCD") == 0 && w == 0x44434241) ? 0 : 1;
}
`;
  runCAllCompilers(harnessU10, { strictAliasing: true });

  // Format-string parser fallback unit checks in rendered-globals.js:
  const { isRenderedGlobalUsedAsAddress } = await import('../js/decompiler/rendered-globals.js');
  assert.equal(isRenderedGlobalUsedAsAddress('void f(char *b) { snprintf(b, 32, "%s", garr); }', 'garr'), true);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(char *b) { snprintf(b, 32, "%% %*d %p", g_w, g_n, g_ptr); }', 'g_w'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(char *b) { snprintf(b, 32, "%% %*d %p", g_w, g_n, g_ptr); }', 'g_n'), false);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(char *b) { snprintf(b, 32, "%% %*d %p", g_w, g_n, g_ptr); }', 'g_ptr'), true);
  assert.equal(isRenderedGlobalUsedAsAddress('void f(const char *s) { sscanf(s, "%*d %d", g_out); }', 'g_out'), true);
});

test('REG-GLOBAL-WINDOW-ALIAS / U05: adjacent variable past small named array is NOT hijacked', async () => {
  // 1) Explicit symbol size (16 bytes) stops aliasing 0x18 bytes past g_small
  const { closeFunctionOutput } = await import('../js/decompiler/c-output-closure.js');
  const closedWithSize = closeFunctionOutput({
    name: 'read_neighbor',
    lines: [
      { kind: 'sig', indent: 0, text: 'uint32 read_neighbor(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: '    ((uint32 *)g_small)[0] = 1;' },
      { kind: 'stmt', indent: 1, text: '    return global_220198;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
    ctx: {
      renderedGlobals: [{ name: 'global_220198', address: 0x220198n, size: 4, mixedSize: false }],
      renderedGlobalAddresses: [{ name: 'g_small', address: 0x220180n }],
    },
  }, {
    symbolSizeFor: (a) => (BigInt(a) === 0x220180n ? 16 : null),
  });
  const textWithSize = (closedWithSize.lines || []).map((l) => l.text).join('\n');
  assert.doesNotMatch(textWithSize, /#define global_220198/, textWithSize);

  // 2) Without symbol size, a separate ADRP+LDR (not derived from g_small's base register) does NOT alias g_small
  const separateAdrp = [
    'adr x10, 0x220180',
    'str w0, [x10, w1, sxtw #2]',
    'adrp x8, 0x220000',
    'ldr w0, [x8, #0x198]',
    'ret',
  ];
  const resSep = run(separateAdrp, { name: 'sep_adrp', symbolFor: (a) => (BigInt(a) === 0x220180n ? 'g_small' : null) });
  assert.doesNotMatch(textOf(resSep), /#define global_220198/, textOf(resSep));
});

test('REG-NAMED-GLOBAL-STORAGE / A-NEW-1 & A-NEW-2: mixed-width RMW increment and narrow LOAD preserve exact ARM64 semantics', () => {
  // A-NEW-1: 32-bit RMW increment on a mixed 32+64 global must compile and keep upper 32 bits
  const rmwMixed = [
    'adrp x8, 0x220000',
    'ldr w9, [x8, #0x438]',
    'add w9, w9, #1',
    'str w9, [x8, #0x438]',
    'ldr x0, [x8, #0x438]',
    'ret',
  ];
  const resRmw = run(rmwMixed, { name: 'rmw_mixed', symbolFor });
  const codeRmw = textOf(resRmw);
  assert.doesNotMatch(codeRmw, /\*\([^)]+\)&g_counter\+\+/, codeRmw);
  assert.match(codeRmw, /\*\(__hex_alias_u32 \*\)&g_counter\s*=/, codeRmw);
  const harnessRmw = `${codeRmw}
uint64 g_counter = 0x11223344ffffffffULL;
int main(void) {
  uint64 r = rmw_mixed();
  return (r == 0x1122334400000000ULL && g_counter == 0x1122334400000000ULL) ? 0 : 1;
}
`;
  runCAllCompilers(harnessRmw, { strictAliasing: true });

  // A-NEW-2: 32-bit narrow load on a mixed 32+64 global must zero-extend, NOT read upper 32 bits
  const loadMixed = [
    'adrp x8, 0x220000',
    'ldr x9, [x8, #0x438]',
    'ldr w10, [x8, #0x438]',
    'eor x0, x9, x10',
    'ret',
  ];
  const resLoad = run(loadMixed, { name: 'load_mixed', symbolFor });
  const codeLoad = textOf(resLoad);
  const harnessLoad = `${codeLoad}
uint64 g_counter = 0x1122334455667788ULL;
int main(void) {
  return load_mixed() == 0x1122334400000000ULL ? 0 : 1;
}
`;
  runCAllCompilers(harnessLoad, { strictAliasing: true });
});

test('REG-NAMED-GLOBAL-STORAGE / U25, U29, U30, A-NEW-3, A-NEW-4: macro/libc/function/param collisions anonymize BOTH value and address while return NAN/INFINITY keeps <math.h>', async () => {
  // U25 / U29: `stdout` as an address expression must anonymize to `&global_HEX`
  const retAddr = ['adrp x8, 0x220000', 'add x0, x8, #0x438', 'ret'];
  const resStdout = run(retAddr, { name: 'get_stdout_addr', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'stdout' : null) });
  const codeStdout = textOf(resStdout);
  assert.match(codeStdout, /&global_220438/, codeStdout);
  assert.doesNotMatch(codeStdout, /\bstdout\b/, codeStdout);
  runCAllCompilers(`${codeStdout}\nint main(void) { return get_stdout_addr() != 0 ? 0 : 1; }\n`);

  // U25: `errno` as indexed array address (MIX with garr -> errno)
  const resErrnoMix = run(MIX, { name: 'mix_errno', symbolFor: (a) => ({ [0x220180n]: 'errno', [0x22017cn]: 'gA' }[BigInt(a)] ?? null) });
  assert.match(textOf(resErrnoMix), /&global_220180/, textOf(resErrnoMix));
  assert.doesNotMatch(textOf(resErrnoMix), /\berrno\b/, textOf(resErrnoMix));

  // U30: `return NAN;` and `return INFINITY;` MUST include <math.h> and compile cleanly
  const { closeFunctionOutput } = await import('../js/decompiler/c-output-closure.js');
  for (const sym of ['NAN', 'INFINITY']) {
    const closed = closeFunctionOutput({
      name: `ret_${sym.toLowerCase()}`,
      lines: [
        { kind: 'sig', indent: 0, text: `double ret_${sym.toLowerCase()}(void)` },
        { kind: 'ctrl', indent: 0, text: '{' },
        { kind: 'stmt', indent: 1, text: `    return ${sym};` },
        { kind: 'ctrl', indent: 0, text: '}' },
      ],
    });
    const code = (closed.lines || []).map((l) => l.text).join('\n');
    assert.match(code, /#include <math\.h>/, code);
    runCAllCompilers(`${code}\nint main(void) { volatile double d = ret_${sym.toLowerCase()}(); return d == d ? ${sym === 'NAN' ? 1 : 0} : ${sym === 'NAN' ? 0 : 1}; }\n`, { ubsan: false });
  }
  // Negative control for U30: binary symbol named `NAN` is anonymized without <math.h>
  const resNanSym = run(['adrp x8, 0x220000', 'ldr w0, [x8, #0x438]', 'ret'], { name: 'read_nan_sym', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'NAN' : null) });
  assert.match(textOf(resNanSym), /global_220438/, textOf(resNanSym));
  assert.doesNotMatch(textOf(resNanSym), /#include <math\.h>/, textOf(resNanSym));

  // A-NEW-3 & A-NEW-4: collisions with function name, parameter name, libc function, and stdint macro
  const incArg = ['adrp x8, 0x220000', 'ldr w9, [x8, #0x438]', 'add w0, w0, w9', 'str w0, [x8, #0x438]', 'ret'];
  const resSelf = run(incArg, { name: 'g_self', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'g_self' : null) });
  assert.match(textOf(resSelf), /global_220438/, textOf(resSelf));
  runCAllCompilers(`${textOf(resSelf)}\nint main(void) { global_220438 = 5; return g_self(3) == 8 ? 0 : 1; }\n`);

  const resParam = run(incArg, { name: 'add_g', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'a1' : null) });
  assert.match(textOf(resParam), /global_220438/, textOf(resParam));
  runCAllCompilers(`${textOf(resParam)}\nint main(void) { global_220438 = 5; return add_g(3) == 8 && global_220438 == 8 ? 0 : 1; }\n`);

  const resMacro = run(['adrp x8, 0x220000', 'ldr w0, [x8, #0x438]', 'ret'], { name: 'read_i32max', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'INT32_MAX' : null) });
  assert.match(textOf(resMacro), /global_220438/, textOf(resMacro));
  runCAllCompilers(`#include <stdint.h>\n${textOf(resMacro)}\nint main(void) { global_220438 = 42; return read_i32max() == 42 ? 0 : 1; }\n`);

  const resLibc = run(['adrp x8, 0x220000', 'ldr w19, [x8, #0x438]', 'mov x1, x0', 'mov x2, #16', 'bl 0x210360', 'add w0, w0, w19', 'ret'], {
    name: 'call_and_strlen_sym',
    symbolFor: (a) => ({ [0x220438n]: 'strlen', [0x210360n]: 'memcpy' }[BigInt(a)] ?? null),
  });
  assert.match(textOf(resLibc), /global_220438/, textOf(resLibc));
  assert.doesNotMatch(textOf(resLibc), /extern\s+\w+\s+strlen;/, textOf(resLibc));
  runCAllCompilers(`${textOf(resLibc)}\nint main(void) { char b[16] = {0}; global_220438 = 7; int32 r = call_and_strlen_sym((uint64)(uintptr_t)b); return r == (int32)((uint32_t)(uintptr_t)b + 7) ? 0 : 1; }\n`, { ubsan: false });
});

test('REG-NAMED-GLOBAL-STORAGE / U14 & U15: named scalar pointer-arg cast and repeated closeFunctionOutput idempotency', async () => {
  const { closeFunctionOutput } = await import('../js/decompiler/c-output-closure.js');
  // U14: named scalar g_ptr passed to memset retains integer-to-pointer cast
  const closedPtr = closeFunctionOutput({
    name: 'zero_via_scalar',
    lines: [
      { kind: 'sig', indent: 0, text: 'void zero_via_scalar(void)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: '    memset(g_ptr, 0, 16);' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
    ctx: {
      renderedGlobals: [{ name: 'g_ptr', address: 0x220438n, size: 8, mixedSize: false }],
      renderedGlobalAddresses: [],
    },
  });
  const ptrCode = (closedPtr.lines || []).map((l) => l.text).join('\n');
  assert.match(ptrCode, /extern uint64 g_ptr;/, ptrCode);
  assert.match(ptrCode, /memset\(\s*\(void \*\)\s*\(uintptr_t\)\s*\(?g_ptr\)?,\s*0,\s*16\)/, ptrCode);

  // U15: calling closeFunctionOutput twice on MIX is idempotent and compiles cleanly
  const mixRes = run(MIX, { name: 'mix', symbolFor: mixSymbols });
  const firstText = textOf(mixRes);
  const reclosed = closeFunctionOutput({ ...mixRes, lines: mixRes.lines.map((l) => ({ ...l })) });
  const secondText = textOf(reclosed);
  assert.equal(secondText, firstText, 'second closeFunctionOutput must be idempotent');
  runCAllCompilers(`${secondText}
uint8 garr[64] __attribute__((aligned(16)));
uint32 gA = 5;
int main(void) { int r = mix(3); return (r == 6 && ((uint32 *)garr)[3] == 5 && gA == 6) ? 0 : 1; }
`, { strictAliasing: true });
});

test('REG-NAMED-GLOBAL-STORAGE / A-R2-1: mixed 1+4 and 2+4 globals widen tightly to uint32 (ASan-clean against 4-byte global)', () => {
  const MIX_1_4 = [
    'adrp x8, 0x220000',
    'ldrb w9, [x8, #0x438]',
    'ldr w10, [x8, #0x438]',
    'add w0, w9, w10',
    'ret',
  ];
  const MIX_2_4 = [
    'adrp x8, 0x220000',
    'ldrh w9, [x8, #0x438]',
    'ldr w10, [x8, #0x438]',
    'add w0, w9, w10',
    'ret',
  ];
  const sym = (a) => (BigInt(a) === 0x220438n ? 'g_u32' : null);
  for (const [label, asm, expected] of [
    ['1+4', MIX_1_4, '0x11223388U'],
    ['2+4', MIX_2_4, '0x11226688U'],
  ]) {
    const res = run(asm, { name: 'read_mixed', symbolFor: sym });
    const code = textOf(res);
    assert.match(code, /extern uint32 g_u32;/, `${label} must declare uint32, not uint64:\n${code}`);
    assert.doesNotMatch(code, /extern uint64 g_u32;/, `${label} must not widen to uint64:\n${code}`);
    runCAllCompilers(`${code}
uint32 g_u32 = 0x11223344U;
int main(void) { return read_mixed() == ${expected} ? 0 : 1; }
`, { strictAliasing: true });
    // Separate-TU ASan check: real 4-byte global in TU2 catches any 8-byte OOB read.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-asan-r2-'));
    try {
      const f1 = path.join(dir, 'fn.c');
      const f2 = path.join(dir, 'main.c');
      const bin = path.join(dir, 'app');
      fs.writeFileSync(f1, `${code}\n`, 'utf8');
      fs.writeFileSync(f2, `#include <stdint.h>\nuint32_t g_u32 = 0x11223344U;\nextern uint32_t read_mixed(void);\nint main(void) { return read_mixed() == ${expected} ? 0 : 1; }\n`, 'utf8');
      const comp = spawnSync('gcc', ['-O1', '-fsanitize=address', '-fno-omit-frame-pointer', f1, f2, '-o', bin], { encoding: 'utf8' });
      assert.equal(comp.status, 0, `ASan compile failed (${label}):\n${comp.stderr}`);
      const exec = spawnSync(bin, [], { encoding: 'utf8' });
      assert.equal(exec.status, 0, `ASan run failed (${label}):\n${exec.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('REG-NAMED-GLOBAL-STORAGE / A-R2-2 & B->A-5: multi-function TU flags address/scalar conflicts and scopes window aliases per function', () => {
  // Case A: Fn1 uses garr as address + Fn2 uses garr as scalar -> must NOT emit `extern uint8_t garr[];` with `unresolved: []`.
  const FN_ARR = ['adr x10, 0x220180', 'str w1, [x10, w0, sxtw #2]', 'ret'];
  const FN_SCALAR = ['adrp x8, 0x220000', 'ldr w0, [x8, #0x180]', 'add w0, w0, #1', 'str w0, [x8, #0x180]', 'ret'];
  const symGarr = (a) => (BigInt(a) === 0x220180n ? 'garr' : null);
  const rArr = run(FN_ARR, { name: 'fn_arr', symbolFor: symGarr });
  const rScal = run(FN_SCALAR, { name: 'fn_scalar', symbolFor: symGarr });
  const tuConflict = buildCTranslationUnit([
    { address: 0x210100n, name: 'fn_arr', pseudocode: textOf(rArr), ctx: rArr.ctx, ir: rArr.ir, types: rArr.types },
    { address: 0x210200n, name: 'fn_scalar', pseudocode: textOf(rScal), ctx: rScal.ctx, ir: rScal.ir, types: rScal.types },
  ]);
  assert.ok(
    tuConflict.unresolved.some((u) => u.subject === 'garr' && u.reason === 'conflicting-global-type-evidence'),
    `expected conflicting-global-type-evidence:\n${JSON.stringify(tuConflict.unresolved)}\n${tuConflict.source}`,
  );
  runCAllCompilers(`${tuConflict.source}\nint main(void) { return 0; }\n`, { strictAliasing: true });

  // Case B (PR #10074 review threads N1 / N4: HeyDeer 4957511004, Devin 4957545707):
  // Fn1 stores through `garr` and reads `garr + 8` as the u32 window alias
  // `global_220188`; Fn2 reads the same address 0x220188 as 64 bits. Both
  // must use the SAME bytes of `garr` (per-function `#define`/`#undef` keep
  // each function's own access width). The old packager declared Fn2's read
  // as a separate `global_220188` object, so Fn1's store never reached it.
  const MIX_188 = [
    'adrp x8, 0x220000',
    'ldr w9, [x8, #0x17c]',
    'adr x10, 0x220180',
    'str w9, [x10, w0, sxtw #2]',
    'ldr w11, [x10, #0x8]',
    'add w0, w11, #1',
    'str w0, [x8, #0x17c]',
    'ret',
  ];
  const FN_READ64 = ['adrp x8, 0x220000', 'ldr x0, [x8, #0x188]', 'ret'];
  const rMix = run(MIX_188, { name: 'fn_mix', symbolFor: mixSymbols });
  const rRead64 = run(FN_READ64, { name: 'fn_read64', symbolFor: () => null });
  const tuInputs = (garrEvidence) => [
    {
      address: 0x210100n, name: 'fn_mix', pseudocode: textOf(rMix), ctx: rMix.ctx, ir: rMix.ir, types: rMix.types,
      ...(garrEvidence ? { globalEvidence: [{ address: 0x220180n, name: 'garr', type: 'uint8_t[64]', size: 64 }] } : {}),
    },
    {
      address: 0x210200n, name: 'fn_read64', pseudocode: textOf(rRead64), ctx: rRead64.ctx, ir: rRead64.ir, types: rRead64.types,
      globalEvidence: [{ address: 0x220188n, name: 'global_220188', type: 'uint64_t', size: 8 }],
    },
  ];
  const tuScoped = buildCTranslationUnit(tuInputs(true));
  assert.equal(tuScoped.functions[0].syntaxOnly, false, tuScoped.source);
  assert.equal(tuScoped.functions[1].syntaxOnly, false, tuScoped.source);
  assert.equal(tuScoped.completeness, 'complete', JSON.stringify(tuScoped.unresolved));
  assert.doesNotMatch(tuScoped.source, /^(?:extern|static)\b[^\n]*\bglobal_220188\b/m, `no separate storage for 0x220188:\n${tuScoped.source}`);
  assert.match(tuScoped.source, /#define global_220188 \(\*\(__hex_alias_u32 \*\)\(\(uint8_t \*\)garr \+ 0x8\)\)[\s\S]*fn_mix[\s\S]*#undef global_220188/, tuScoped.source);
  assert.match(tuScoped.source, /#define global_220188 \(\*\(__hex_alias_u64 \*\)\(\(uint8_t \*\)garr \+ 0x8\)\)[\s\S]*fn_read64[\s\S]*#undef global_220188/, tuScoped.source);
  // Little-endian, as on AArch64: the u32 store of 5 at garr+8 leaves the
  // upper half of the 64-bit read untouched -> 0x1122334400000005.
  runCAllCompilers(`${tuScoped.source}
#include <string.h>
uint8_t garr[64] __attribute__((aligned(16)));
uint32_t gA = 5;
int main(void) {
  uint64_t init = 0x1122334455667788ULL;
  memcpy(garr + 8, &init, sizeof init);
  int r = fn_mix(2);
  uint64_t v = fn_read64();
  return (r == 6 && ((uint32_t *)garr)[2] == 5 && v == 0x1122334400000005ULL) ? 0 : 1;
}
`, { strictAliasing: true });

  // Case C (N4 fail-closed): without evidence that `garr` spans the 64-bit
  // read (it is only known as `extern uint8_t garr[];` and Fn1 proves 12
  // bytes), Fn2's read is neither aliased nor given separate storage: it is an
  // explicit unresolved global and the unit is `partial`, never `complete`.
  const tuUnknownExtent = buildCTranslationUnit(tuInputs(false));
  assert.equal(tuUnknownExtent.functions[0].syntaxOnly, false, tuUnknownExtent.source);
  assert.equal(tuUnknownExtent.functions[1].syntaxOnly, true, tuUnknownExtent.source);
  assert.equal(tuUnknownExtent.completeness, 'partial');
  assert.ok(
    tuUnknownExtent.unresolved.some((u) => u.subject === 'global_220188' && u.reason === 'global-backing-window-bounds-unconfirmed'),
    JSON.stringify(tuUnknownExtent.unresolved),
  );
  assert.doesNotMatch(tuUnknownExtent.source, /^(?:extern|static)\b[^\n]*\bglobal_220188\b/m, tuUnknownExtent.source);
  runCAllCompilers(`${tuUnknownExtent.source}
uint8_t garr[64] __attribute__((aligned(16)));
uint32_t gA = 5;
int main(void) { return fn_mix(2) == 6 ? 0 : 1; }
`, { strictAliasing: true });

  // Negative control: a 32-bit direct read of 0x220188 (within the 12 bytes
  // Fn1 already proves) shares garr's storage without extra evidence.
  const FN_READ32 = ['adrp x8, 0x220000', 'ldr w0, [x8, #0x188]', 'ret'];
  const rRead32 = run(FN_READ32, { name: 'fn_read32', symbolFor: () => null });
  const tuRead32 = buildCTranslationUnit([
    tuInputs(false)[0],
    { address: 0x210200n, name: 'fn_read32', pseudocode: textOf(rRead32), ctx: rRead32.ctx, ir: rRead32.ir, types: rRead32.types },
  ]);
  assert.equal(tuRead32.functions[1].syntaxOnly, false, `${JSON.stringify(tuRead32.unresolved)}\n${tuRead32.source}`);
  assert.equal(tuRead32.completeness, 'complete', JSON.stringify(tuRead32.unresolved));
  runCAllCompilers(`${tuRead32.source}
uint8_t garr[64] __attribute__((aligned(16)));
uint32_t gA = 5;
int main(void) { int r = fn_mix(2); return (r == 6 && fn_read32() == 5) ? 0 : 1; }
`, { strictAliasing: true });
});

test('REG-NAMED-GLOBAL-STORAGE / contained direct access: a read inside a confirmed array extent shares its storage (HeyDeer 4959261443)', () => {
  // fn_mix(1) stores gA through `garr + 4`; fn_rd reads 0x220184 directly.
  // `garr` is evidenced as uint8_t[64], so 0x220184 is garr's bytes 4..7.
  // The packager used to declare `extern uint32_t global_220184;` -- separate
  // storage the store never reaches -- and still call the unit complete.
  const MIX_188 = [
    'adrp x8, 0x220000', 'ldr w9, [x8, #0x17c]', 'adr x10, 0x220180', 'str w9, [x10, w0, sxtw #2]',
    'ldr w11, [x10, #0x8]', 'add w0, w11, #1', 'str w0, [x8, #0x17c]', 'ret',
  ];
  const rMix = run(MIX_188, { name: 'fn_mix', symbolFor: mixSymbols });
  const tuFor = (readLines, readAddr, readType, garrSize = 64) => {
    const rRd = run(readLines, { name: 'fn_rd', symbolFor: () => null });
    return buildCTranslationUnit([
      { address: 0x210100n, name: 'fn_mix', pseudocode: textOf(rMix), ctx: rMix.ctx, ir: rMix.ir, types: rMix.types,
        globalEvidence: [{ address: 0x220180n, name: 'garr', type: `uint8_t[${garrSize}]`, size: garrSize }] },
      { address: 0x210200n, name: 'fn_rd', pseudocode: textOf(rRd), ctx: rRd.ctx, ir: rRd.ir, types: rRd.types,
        globalEvidence: [{ address: readAddr, name: `global_${readAddr.toString(16).toUpperCase()}`, type: readType, size: Number(readType.match(/\d+/)[0]) / 8 }] },
    ]);
  };
  const byName = (tu) => Object.fromEntries(tu.functions.map((f) => [f.name, f.syntaxOnly]));

  const inside = tuFor(['adrp x8, 0x220000', 'ldr w0, [x8, #0x184]', 'ret'], 0x220184n, 'uint32_t');
  assert.deepEqual(byName(inside), { fn_mix: false, fn_rd: false }, inside.source);
  assert.equal(inside.completeness, 'complete', JSON.stringify(inside.unresolved));
  assert.doesNotMatch(inside.source, /^(?:extern|static)\b[^\n]*\bglobal_220184\b/m, inside.source);
  assert.match(inside.source, /#define global_220184 \(\*\(__hex_alias_u32 \*\)\(\(uint8_t \*\)garr \+ 0x4\)\)[\s\S]*fn_rd[\s\S]*#undef global_220184/, inside.source);
  runCAllCompilers(`${inside.source}
uint8_t garr[64] __attribute__((aligned(16)));
uint32_t gA = 5;
int main(void) { int r = fn_mix(1); return (r == 1 && fn_rd() == 5) ? 0 : 1; }
`, { strictAliasing: true });

  // The last whole u32 of garr (bytes 60..63) is still inside.
  const last = tuFor(['adrp x8, 0x220000', 'ldr w0, [x8, #0x1bc]', 'ret'], 0x2201BCn, 'uint32_t');
  assert.equal(last.completeness, 'complete', JSON.stringify(last.unresolved));
  assert.match(last.source, /#define global_2201BC \(\*\(__hex_alias_u32 \*\)\(\(uint8_t \*\)garr \+ 0x3C\)\)/, last.source);

  // With garr evidenced as 62 bytes, a u32 read of bytes 60..63 starts inside
  // garr but runs past its end: no alias, no separate object; fn_rd is
  // withheld and the unit is partial.
  const straddle = tuFor(['adrp x8, 0x220000', 'ldr w0, [x8, #0x1bc]', 'ret'], 0x2201BCn, 'uint32_t', 62);
  assert.deepEqual(byName(straddle), { fn_mix: false, fn_rd: true }, straddle.source);
  assert.equal(straddle.completeness, 'partial');
  assert.ok(straddle.unresolved.some((u) => u.subject === 'global_2201BC' && u.reason === 'global-backing-window-bounds-unconfirmed'), JSON.stringify(straddle.unresolved));
  assert.doesNotMatch(straddle.source, /^(?:extern|static)\b[^\n]*\bglobal_2201BC\b/m, straddle.source);
  runCAllCompilers(`${straddle.source}
uint8_t garr[62] __attribute__((aligned(16)));
uint32_t gA = 5;
int main(void) { return fn_mix(1) == 1 ? 0 : 1; }
`, { strictAliasing: true });

  // Negative control: the first byte past garr (0x2201C0) is another object
  // and keeps its own declaration.
  const outside = tuFor(['adrp x8, 0x220000', 'ldr w0, [x8, #0x1c0]', 'ret'], 0x2201C0n, 'uint32_t');
  assert.deepEqual(byName(outside), { fn_mix: false, fn_rd: false }, outside.source);
  assert.equal(outside.completeness, 'complete', JSON.stringify(outside.unresolved));
  assert.match(outside.source, /^extern uint32_t global_2201C0;$/m, outside.source);
});

test('REG-NAMED-GLOBAL-STORAGE / alias edge cases: offset-0 alias keeps its base, address-only contained use, shadowed alias base (Devin 4959285794, HeyDeer 4959426739, 4959426748, Devin 4959461000)', () => {
  const fnOf = (name, lines, sym, address, globalEvidence) => {
    const r = run(lines, { name, symbolFor: sym });
    return { address, name, pseudocode: textOf(r), ctx: r.ctx, ir: r.ir, types: r.types, ...(globalEvidence ? { globalEvidence } : {}) };
  };
  const byName = (tu) => Object.fromEntries(tu.functions.map((f) => [f.name, f.syntaxOnly]));
  const symGarr = (a) => (BigInt(a) === 0x220180n ? 'garr' : null);

  // Offset-0 window alias: `global_220180` is `garr + 0x0`. The packager used
  // to drop garr's OWN declaration (same address) and withhold the body.
  const first = buildCTranslationUnit([fnOf('fn_first', ['adr x10, 0x220180', 'str w1, [x10, w0, sxtw #2]', 'ldr w0, [x10, #0]', 'ret'], symGarr, 0x210100n)]);
  assert.deepEqual(byName(first), { fn_first: false }, `${JSON.stringify(first.unresolved)}\n${first.source}`);
  assert.equal(first.completeness, 'complete', JSON.stringify(first.unresolved));
  assert.match(first.source, /^extern uint8_t garr\[\];$/m, first.source);
  assert.doesNotMatch(first.source, /#define garr\b/, first.source);
  runCAllCompilers(`${first.source}
uint8_t garr[64] __attribute__((aligned(16)));
int main(void) { return (fn_first(0, 9) == 9 && fn_first(1, 4) == 9) ? 0 : 1; }
`, { strictAliasing: true });

  // Address-only use of an evidence-less address inside `uint8_t garr[64]`:
  // the old `extern uint8_t global_220184[];` fallback was a second object at
  // a different address. It is gone; get_p is withheld, the unit is partial.
  const MIX_188 = [
    'adrp x8, 0x220000', 'ldr w9, [x8, #0x17c]', 'adr x10, 0x220180', 'str w9, [x10, w0, sxtw #2]',
    'ldr w11, [x10, #0x8]', 'add w0, w11, #1', 'str w0, [x8, #0x17c]', 'ret',
  ];
  const garr64 = [{ address: 0x220180n, name: 'garr', type: 'uint8_t[64]', size: 64 }];
  const addrOnly = buildCTranslationUnit([
    fnOf('fn_mix', MIX_188, mixSymbols, 0x210100n, garr64),
    fnOf('get_p', ['adr x0, 0x220184', 'ret'], () => null, 0x210200n),
  ]);
  assert.deepEqual(byName(addrOnly), { fn_mix: false, get_p: true }, addrOnly.source);
  assert.equal(addrOnly.completeness, 'partial');
  assert.doesNotMatch(addrOnly.source, /^(?:extern|static)\b[^\n]*\bglobal_220184\b/m, addrOnly.source);
  runCAllCompilers(`${addrOnly.source}
uint8_t garr[64] __attribute__((aligned(16)));
uint32_t gA = 5;
int main(void) { return fn_mix(1) == 1 ? 0 : 1; }
`, { strictAliasing: true });

  // The alias base `a1` (a u64 global at 0x220180, from fn_a) is shadowed by
  // read_plus's own parameter `a1`: `#define global_220184 (... &a1 + 0x4)`
  // would read the parameter. read_plus is withheld; fn_a keeps its body.
  const symA1 = (a) => (BigInt(a) === 0x220180n ? 'a1' : null);
  const shadowed = buildCTranslationUnit([
    fnOf('fn_a', ['adrp x8, 0x220000', 'ldr x0, [x8, #0x180]', 'ret'], symA1, 0x210300n, [{ address: 0x220180n, name: 'a1', type: 'uint64_t', size: 8 }]),
    fnOf('read_plus', ['adrp x8, 0x220000', 'ldr w9, [x8, #0x184]', 'add x0, x0, x9', 'ret'], () => null, 0x210400n, [{ address: 0x220184n, name: 'global_220184', type: 'uint32_t', size: 4 }]),
  ]);
  assert.deepEqual(byName(shadowed), { fn_a: false, read_plus: true }, shadowed.source);
  assert.match(shadowed.source, /syntax-only-function-body read_plus: window-alias-base-shadowed:a1\b/, shadowed.source);
  assert.doesNotMatch(shadowed.source, /&a1 \+ 0x4/, shadowed.source);
  assert.equal(shadowed.completeness, 'partial');
  runCAllCompilers(`${shadowed.source}
uint64_t a1 = 0x1122334455667788ULL;
int main(void) { return fn_a() == 0x1122334455667788ULL ? 0 : 1; }
`, { strictAliasing: true });
  // Negative control: the same read with a non-colliding parameter name is
  // aliased onto `a1` (the u64 global) and reads its upper half.
  const symG = (a) => (BigInt(a) === 0x220180n ? 'g64' : null);
  const notShadowed = buildCTranslationUnit([
    fnOf('fn_a', ['adrp x8, 0x220000', 'ldr x0, [x8, #0x180]', 'ret'], symG, 0x210300n, [{ address: 0x220180n, name: 'g64', type: 'uint64_t', size: 8 }]),
    fnOf('read_plus', ['adrp x8, 0x220000', 'ldr w9, [x8, #0x184]', 'add x0, x0, x9', 'ret'], () => null, 0x210400n, [{ address: 0x220184n, name: 'global_220184', type: 'uint32_t', size: 4 }]),
  ]);
  assert.deepEqual(byName(notShadowed), { fn_a: false, read_plus: false }, `${JSON.stringify(notShadowed.unresolved)}\n${notShadowed.source}`);
  assert.equal(notShadowed.completeness, 'complete', JSON.stringify(notShadowed.unresolved));
  runCAllCompilers(`${notShadowed.source}
uint64_t g64 = 0x1122334455667788ULL;
int main(void) { return read_plus(1) == 0x11223345ULL ? 0 : 1; }
`, { strictAliasing: true });
});

test('REG-NAMED-GLOBAL-STORAGE / N2 & N3: array- or pointer-typed evidence that contradicts the rendered use is a conflict, not wrong C', () => {
  // N2 (HeyDeer 4957511020-adjacent thread 4957511012): `garr` read and
  // incremented as a u32 scalar while evidence says `uint32_t[16]`. The old
  // packager emitted `extern uint32_t garr[16];` with `garr++` (does not
  // compile) and claimed the body (syntaxOnly=false).
  const FN_SCALAR = ['adrp x8, 0x220000', 'ldr w0, [x8, #0x180]', 'add w0, w0, #1', 'str w0, [x8, #0x180]', 'ret'];
  const symGarr = (a) => (BigInt(a) === 0x220180n ? 'garr' : null);
  const rScal = run(FN_SCALAR, { name: 'fn_scalar', symbolFor: symGarr });
  const tuArr = buildCTranslationUnit([{
    address: 0x210200n, name: 'fn_scalar', pseudocode: textOf(rScal), ctx: rScal.ctx, ir: rScal.ir, types: rScal.types,
    globalEvidence: [{ address: 0x220180n, name: 'garr', type: 'uint32_t[16]', size: 64 }],
  }]);
  assert.ok(tuArr.unresolved.some((u) => u.subject === 'garr' && u.reason === 'conflicting-global-type-evidence'), JSON.stringify(tuArr.unresolved));
  assert.equal(tuArr.functions[0].syntaxOnly, true, tuArr.source);
  assert.doesNotMatch(tuArr.source, /\bgarr\s*\+\+/, tuArr.source);
  runCAllCompilers(`${tuArr.source}\nint main(void) { return 0; }\n`);
  // Negative control: the same scalar use with matching scalar evidence stays faithful.
  const tuScalarOk = buildCTranslationUnit([{
    address: 0x210200n, name: 'fn_scalar', pseudocode: textOf(rScal), ctx: rScal.ctx, ir: rScal.ir, types: rScal.types,
    globalEvidence: [{ address: 0x220180n, name: 'garr', type: 'uint32_t', size: 4 }],
  }]);
  assert.equal(tuScalarOk.functions[0].syntaxOnly, false, `${JSON.stringify(tuScalarOk.unresolved)}\n${tuScalarOk.source}`);
  runCAllCompilers(`${tuScalarOk.source}\nuint32_t garr = 41;\nint main(void) { return (fn_scalar() == 42 && garr == 42) ? 0 : 1; }\n`);

  // N3 (HeyDeer 4957511020): `adr x0, g_ptr; ret` returns the ADDRESS of
  // `g_ptr`. With `uint8_t *` evidence the old packager declared
  // `extern uint8_t * g_ptr;` and returned the pointer stored in it.
  const rAddr = run(['adr x0, 0x220180', 'ret'], { name: 'get_ptr_addr', symbolFor: (a) => (BigInt(a) === 0x220180n ? 'g_ptr' : null) });
  const tuPtr = buildCTranslationUnit([{
    address: 0x210200n, name: 'get_ptr_addr', pseudocode: textOf(rAddr), ctx: rAddr.ctx, ir: rAddr.ir, types: rAddr.types,
    globalEvidence: [{ address: 0x220180n, name: 'g_ptr', type: 'uint8_t *', size: 8 }],
  }]);
  assert.ok(tuPtr.unresolved.some((u) => u.subject === 'g_ptr' && u.reason === 'conflicting-global-type-evidence'), JSON.stringify(tuPtr.unresolved));
  assert.equal(tuPtr.functions[0].syntaxOnly, true, tuPtr.source);
  assert.doesNotMatch(tuPtr.source, /extern uint8_t \* g_ptr;/, tuPtr.source);
  // Negative control: without contradicting evidence the address use is an incomplete array (the address itself).
  const tuPtrOk = buildCTranslationUnit([{ address: 0x210200n, name: 'get_ptr_addr', pseudocode: textOf(rAddr), ctx: rAddr.ctx, ir: rAddr.ir, types: rAddr.types }]);
  assert.equal(tuPtrOk.functions[0].syntaxOnly, false, tuPtrOk.source);
  runCAllCompilers(`${tuPtrOk.source}\nuint8_t g_ptr[8];\nint main(void) { return get_ptr_addr() == (uint64)(uintptr_t)g_ptr ? 0 : 1; }\n`);
});

test('REG-NAMED-GLOBAL-STORAGE / A-R2-3 & A-R2-4: POSIX/glibc reserved names anonymize while real global_config/func_table/sub_total stay named', () => {
  const LOAD_ONE = ['adrp x8, 0x220000', 'ldr w0, [x8, #0x438]', 'ret'];
  for (const reserved of ['y0', 'j0', 'gamma', 'link', 'chdir', 'alarm', 'optind', 'kill', 'index', 'ctime', 'random', 'setenv', 'unknown']) {
    const res = run(LOAD_ONE, { name: `fn_${reserved}`, symbolFor: (a) => (BigInt(a) === 0x220438n ? reserved : null) });
    const code = textOf(res);
    assert.match(code, /\bglobal_220438\b/, `reserved POSIX/glibc name ${reserved} must anonymize:\n${code}`);
    assert.doesNotMatch(code, new RegExp(`extern\\s+\\w+\\s+${reserved}\\s*;`), code);
  }
  // Negative control (A-R2-4): legitimate user global names starting with global_/func_/sub_/fn_/loc_ keep their names!
  for (const userName of ['global_config', 'global_state', 'func_table', 'sub_total', 'fn_ptr', 'loc_count']) {
    const res = run(LOAD_ONE, { name: `read_${userName}`, symbolFor: (a) => (BigInt(a) === 0x220438n ? userName : null) });
    const code = textOf(res);
    assert.match(code, new RegExp(`extern uint32 ${userName};`), `real C global ${userName} must not be over-anonymized:\n${code}`);
    assert.doesNotMatch(code, /\bglobal_220438\b/, code);
  }
});

test('REG-GLOBAL-WINDOW-ALIAS / A-R2-5, B->A-2, A-R2-7: SymbolIndex .addrs clamping, section-end straddle guard, IDA alias cleanup, and POSIX %2$s', async () => {
  const { SymbolIndex } = await import('../js/symbols.js');
  const { closeFunctionOutput } = await import('../js/decompiler/c-output-closure.js');
  const { isRenderedGlobalUsedAsAddress } = await import('../js/decompiler/rendered-globals.js');

  // A-R2-5 / B->A-3: real SymbolIndex (BigUint64Array .addrs) forwarded via decompile(..., { symbols }) clamps g_small at g_neighbor.
  const symIdx = new SymbolIndex({
    addrs: new BigUint64Array([0x220180n, 0x220190n]),
    names: ['g_small', 'g_neighbor'],
    flags: new Uint8Array([1, 1]),
    funcs: new BigUint64Array([]),
  });
  const OVERRUN_SMALL = [
    'adr x10, 0x220180',
    'str w1, [x10, w0, sxtw #2]',
    'adrp x8, 0x220000',
    'ldr w0, [x8, #0x198]',
    'ret',
  ];
  const resSym = run(OVERRUN_SMALL, {
    name: 'symidx_clamp',
    symbolFor: (a) => symIdx.nameAt(a),
    symbols: symIdx,
  });
  const codeSym = textOf(resSym);
  assert.doesNotMatch(codeSym, /#define global_220198/, `SymbolIndex neighbor 0x220190 must clamp g_small:\n${codeSym}`);

  // B->A-2: section-end straddle guard (`anchorSection.end`) rejects a 4-byte access at end - 2.
  const straddleClosed = closeFunctionOutput({
    name: 'straddle_end',
    lines: [
      { kind: 'sig', indent: 0, text: 'uint32 straddle_end(uint64 a1)' },
      { kind: 'ctrl', indent: 0, text: '{' },
      { kind: 'stmt', indent: 1, text: '    ((uint32_t *)(uintptr_t)g_buf)[a1] = 1;' },
      { kind: 'stmt', indent: 1, text: '    return global_22018E;' },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
    ctx: {
      renderedGlobals: [{ name: 'global_22018E', address: 0x22018en, size: 4, mixedSize: false }],
      renderedGlobalAddresses: [{ name: 'g_buf', address: 0x220180n }],
    },
  }, {
    sections: [{ name: '.data', vmAddr: 0x220180n, size: 16n, bytes: new Uint8Array(16) }],
  });
  const straddleCode = (straddleClosed.lines || []).map((l) => l.text).join('\n');
  assert.doesNotMatch(straddleCode, /#define global_22018E/, `4-byte access at section end - 2 must not alias:\n${straddleCode}`);

  // A-R2-7 (IDA clean view): hideCompilePrelude strips typedef __hex_alias_u32 AND rewrites body uses.
  const MIX_STR = ['adrp x8, 0x220000', 'str w0, [x8, #0x438]', 'ldr x0, [x8, #0x438]', 'ret'];
  const mixStrRes = run(MIX_STR, { name: 'mix_ida_clean', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'g_counter' : null) });
  for (const opts of [{ hideCompilePrelude: true }, { _engine: 'js', hideCompilePrelude: true }]) {
    const cleanText = idaStyleLines(mixStrRes.lines, opts).lines.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
    assert.doesNotMatch(cleanText, /\b__hex_alias_u\d+\b/, `IDA clean view leaked __hex_alias_u*:\n${cleanText}`);
  }

  // A-R2-7 (POSIX positional %2$s %1$d)
  const posCall = 'void f(char *b) { snprintf(b, 32, "%2$s %1$d", g_num, g_str); }';
  assert.equal(isRenderedGlobalUsedAsAddress(posCall, 'g_str'), true);
  assert.equal(isRenderedGlobalUsedAsAddress(posCall, 'g_num'), false);
});


// REG-ARM-MAPPING-SYMBOL-NAME (PR #10074 corpus run, codefuse-arm64: 44
// functions, e.g. 00289a98…, mapping symbol `$d` @0x13010 in .data). ELF
// ARM/AArch64 mapping symbols mark code/data boundaries and name nothing;
// sanitized to `_d` they were declared as `extern uint64 _d;` storage.
// Expected: the address keeps its `global_X` spelling.
test('REG-ARM-MAPPING-SYMBOL-NAME: ELF mapping symbols ($d, $x, $d.5) never name a global', () => {
  const LOAD_ONE = ['adrp x8, 0x220000', 'ldr w0, [x8, #0x438]', 'ret'];
  const ADDR_OF = ['adrp x0, 0x220000', 'add x0, x0, #0x438', 'ret'];
  for (const mapping of ['$d', '$x', '$a', '$t', '$d.5']) {
    const sym = (a) => (BigInt(a) === 0x220438n ? mapping : null);
    for (const lines of [LOAD_ONE, ADDR_OF]) {
      const code = textOf(run(lines, { name: 'read_mapped', symbolFor: sym }));
      assert.match(code, /\bglobal_220438\b/, `${mapping}:\n${code}`);
      assert.doesNotMatch(code, /\b_[adtx](?:_5)?\b/, `${mapping} must not become an identifier:\n${code}`);
    }
  }
  // Negative control: a real symbol spelled like a sanitized mapping symbol keeps its name.
  const real = textOf(run(LOAD_ONE, { name: 'read_real', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'd_count' : null) }));
  assert.match(real, /extern uint32 d_count;/, real);
});

// PR #10074 review (Devin 4964002372) on cfec103: spelling the value of a
// global named `__stack_chk_guard` as `stack_chk_guard` (the closure-owned
// alias whose storage is `static uint64 __stack_chk_guard =
// (uintptr_t)&backing;`) is only right for a GOT slot. A direct read of the
// guard object itself (`adrp; ldr x0, [x8, #off]; ret` on a zero-initialised
// `__stack_chk_guard`) then returned the backing's ADDRESS instead of 0.
// The name alone cannot tell the two apart, so the symbol stays anonymous
// (`global_X`) in both forms. Expected: both read 0, as the machine code does.
test('REG-STACK-GUARD-DIRECT-READ: a __stack_chk_guard read is never rewritten to the closure-owned GOT alias (Devin 4964002372)', () => {
  const sym = (a) => (BigInt(a) === 0x220438n ? '__stack_chk_guard' : null);
  const DIRECT = ['adrp x8, 0x220000', 'ldr x0, [x8, #0x438]', 'ret'];
  const VIA_SLOT = ['adrp x8, 0x220000', 'ldr x8, [x8, #0x438]', 'ldr x0, [x8]', 'ret'];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-guard-'));
  try {
    for (const [label, lines] of [['direct', DIRECT], ['via-slot', VIA_SLOT]]) {
      const code = textOf(run(lines, { name: 'read_guard', symbolFor: sym }));
      assert.doesNotMatch(code, /\bstack_chk_guard\b/, `${label}:\n${code}`);
      assert.match(code, /\bglobal_220438\b/, `${label}:\n${code}`);
      const src = path.join(dir, `${label}.c`);
      fs.writeFileSync(src, `${code}\nint main(void) { return read_guard() == 0 ? 0 : 1; }\n`);
      let compiled = 0;
      for (const cc of ['clang-18', 'gcc']) {
        const exe = path.join(dir, `${label}-${cc}`);
        const b = spawnSync(cc, ['-O2', '-Werror=implicit-function-declaration', '-Werror=int-conversion', '-o', exe, src], { encoding: 'utf8' });
        if (b.error?.code === 'ENOENT') continue;
        compiled += 1;
        assert.equal(b.status, 0, `${label} ${cc}:\n${b.stderr}\n${code}`);
        assert.equal(spawnSync(exe).status, 0, `${label} ${cc}: the zero-initialised guard must read 0\n${code}`);
      }
      assert.ok(compiled > 0, 'a host C compiler (clang-18 or gcc) is required');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// REG-GOT-SLOT-NAME (PR #10074 review, Devin 4964203307 on 2e49e77). A GOT
// slot is named after its loader-written target (codefuse-arm64 00289a98…:
// the slot at 0x12FE8 is `__stack_chk_guard`), so the name denotes the target,
// not the slot: `adrp; ldr x0, [x8, :got_lo12:garr]; ret` returns &garr but was
// rendered `return garr;` (garr's value).
// Expected: a GOT-section address takes no name; the same name in .data stays
// named. No loader value is invented (HeyDeer 4964401298, Devin 4964433735 on
// 9be697a: a weak undefined target resolves to NULL, so forcing the slot
// non-zero was wrong): an undereferenced slot read keeps the file's bytes (0
// here), and a dereferenced one gets a pointer backing. The section may give
// its extent only as `bytes` (HeyDeer 4964401308): `{ name: '.got', addr,
// bytes }` without `size` must still be recognised.
test('REG-GOT-SLOT-NAME: a GOT slot is never storage named after its target (Devin 4964203307, HeyDeer 4964401298/4964401308, Devin 4964433735)', () => {
  const sectionsFor = (name, sizeless = false) => [
    { name: '.text', section: '.text', addr: 0x210000n, vmAddr: 0x210000n, size: 0x1000n, exec: true },
    sizeless
      ? { name, addr: 0x220400n, bytes: new Uint8Array(0x100) }
      : { name, section: name, addr: 0x220400n, vmAddr: 0x220400n, size: 0x100n, exec: false },
  ];
  const RETURN_SLOT = ['adrp x8, 0x220000', 'ldr x0, [x8, #0x438]', 'ret'];
  const THROUGH_SLOT = ['adrp x8, 0x220000', 'ldr x8, [x8, #0x438]', 'ldr x0, [x8]', 'ret'];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-got-'));
  const compileRun = (label, code, mainBody) => {
    const src = path.join(dir, `${label}.c`);
    fs.writeFileSync(src, `${code}\nint main(void) { ${mainBody} }\n`);
    let compiled = 0;
    for (const cc of ['clang-18', 'gcc']) {
      const exe = path.join(dir, `${label}-${cc}`);
      const b = spawnSync(cc, ['-O2', '-Werror=implicit-function-declaration', '-Werror=int-conversion', '-o', exe, src], { encoding: 'utf8' });
      if (b.error?.code === 'ENOENT') continue;
      compiled += 1;
      assert.equal(b.status, 0, `${label} ${cc}:\n${b.stderr}\n${code}`);
      assert.equal(spawnSync(exe).status, 0, `${label} ${cc}:\n${code}`);
    }
    assert.ok(compiled > 0, 'a host C compiler (clang-18 or gcc) is required');
  };
  try {
    for (const target of ['garr', '__stack_chk_guard']) {
      for (const [gotName, sizeless] of [['.got', false], ['__got', false], ['.got', true]]) {
        const label = `${target} ${gotName}${sizeless ? ' (bytes only)' : ''}`;
        const opts = { name: 'rd', symbolFor: (a) => (BigInt(a) === 0x220438n ? target : null), sections: sectionsFor(gotName, sizeless), regions: sectionsFor(gotName) };
        const slot = textOf(run(RETURN_SLOT, opts));
        assert.match(slot, /\bglobal_220438\b/, `${label}:\n${slot}`);
        assert.doesNotMatch(slot, /\b(?:garr|stack_chk_guard)\b/, `${label}:\n${slot}`);
        // The file holds 0 at the slot; nothing claims a loader-chosen value.
        compileRun(`slot-${target}${gotName}${sizeless}`, slot, 'return rd() == 0 ? 0 : 1;');
        const through = textOf(run(THROUGH_SLOT, opts));
        assert.doesNotMatch(through, /\b(?:garr|stack_chk_guard)\b/, `${label}:\n${through}`);
        compileRun(`through-${target}${gotName}${sizeless}`, through, 'return rd() == 0 ? 0 : 1;');
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // Negative control: the same symbol in .data is the object itself and keeps its name.
  const data = textOf(run(RETURN_SLOT, { name: 'rd', symbolFor: (a) => (BigInt(a) === 0x220438n ? 'garr' : null), sections: sectionsFor('.data'), regions: sectionsFor('.data') }));
  assert.match(data, /extern uint64 garr; \/\* hex: named global storage at 0x220438 \*\//, data);
});

// REG-CI-CC-PROBES (#10281): the compiler set is fixed for this test
// process. Rediscovery on every case repeated identical --version calls.
test('compiler inventory is stable across independent compile cases', () => {
  const inventory = availableCompilers();
  assert.ok(inventory.length > 0);
  assert.strictEqual(availableCompilers(), inventory);
  assert.ok(Object.isFrozen(inventory));
});
