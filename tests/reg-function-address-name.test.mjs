// REG-FUNCTION-ADDRESS-NAME (PR #10074 review thread N5, Devin comment 4957545827)
//
// The data-global name guard (isReservedGlobalSymbolName) anonymises every
// standard C/POSIX name because `extern <type> free;` collides with the host
// header. It was also applied where a *function's address* is spelled, so
//   adrp x0, main ; add x0, x0, :lo12:main ; bl __libc_start_main
//   adrp x0, free ; add x0, x0, :lo12:free ; bl atexit
// rendered `atexit(&global_210500)`: a fake zero-filled buffer whose address is
// not the function's, so the C both reads wrongly and runs differently.
// Expected: a proven function address keeps its name, used as `(void *)name`
// (clang-18 rejects passing `uint64 my_cb()` to `void (*)(void)`), declared as
// that function -- `#include <stdlib.h>` for `free`, `int main ();` for
// `main`, `uint64 my_cb (__HEX_ANY_ARGS);` otherwise -- and never as data.
// Names with no sound declaration (macros, variables, GNU-only functions) keep
// `&global_X`; a data global named like a libc function is still anonymised.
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
import { closeFunctionOutput, isStandalonePrototypePreludeDeclaration } from '../js/decompiler/c-output-closure.js';
import {
  createRenderedGlobalLedger,
  functionAddressDeclaration,
  isFunctionAddressTarget,
  recordRenderedFunctionAddress,
  recordRenderedGlobalValue,
} from '../js/decompiler/rendered-globals.js';
import {
  FUNCTION_ADDRESS_EXTRA_HEADERS,
  FUNCTION_ADDRESS_GNU_SOURCE_NAMES,
  FUNCTION_ADDRESS_NONPORTABLE_NAMES,
  STANDARD_C_LIBRARY_HEADERS,
  STANDARD_POSIX_LIBRARY_HEADERS,
} from '../js/core/standard-c-headers.js';
import { buildCTranslationUnit } from '../js/analysis/query/translation-unit.js';

const BASE = 0x210344n;

function run(lines, opts = {}) {
  const rows = lines.map((line, i) => {
    const s = line.trim();
    const p = s.indexOf(' ');
    return { row: i, address: BASE + BigInt(i * 4), mn: p < 0 ? s : s.slice(0, p), ops: p < 0 ? '' : s.slice(p + 1) };
  });
  const rowOfAddress = (addr) => {
    const d = addr - BASE;
    return d < 0n || d >= BigInt(lines.length * 4) ? null : Number(d / 4n);
  };
  const model = buildSemanticModel(rows, { startRow: 0, endRow: rows.length - 1, rowOfAddress });
  return decompile(model, { rowOfAddress, addr: BASE, ...opts });
}

const textOf = (result) => result.lines.map((l) => String(l.text ?? '')).join('\n');

// 0x210400.. are function starts; 0x220438 is data.
const FUNC_TABLE = new BigUint64Array([0x210400n, 0x210500n, 0x210580n, 0x210600n]);
const withFuncs = { symbols: { addrs: FUNC_TABLE, funcs: FUNC_TABLE } };
const symbolsFor = (map) => (a) => map[BigInt(a)] ?? null;
const RET_ADDR = (lo) => ['adrp x0, 0x210000', `add x0, x0, #${lo}`, 'ret'];
const ATEXIT_OF = (lo) => ['adrp x0, 0x210000', `add x0, x0, #${lo}`, 'bl 0x210600', 'ret'];

// REG-CI-CC-PROBES (#10281): reuse discovery only. Each source, flag
// combination and executable still goes through the original checks.
let compilerInventory;
function compilers() {
  if (compilerInventory) return compilerInventory;
  const found = [];
  const seen = new Set();
  for (const bin of [process.env.CLANG, 'clang-18', 'clang', 'gcc'].filter(Boolean)) {
    const ver = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (ver.error || ver.status !== 0) continue;
    const id = String(ver.stdout || '').split('\n')[0].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    found.push(bin);
  }
  assert.ok(found.length > 0, 'a host C compiler (clang or gcc) is required');
  compilerInventory = Object.freeze(found);
  return compilerInventory;
}

const STRICT_FLAGS = ['-Werror=implicit-function-declaration', '-Werror=int-conversion', '-Werror=incompatible-pointer-types'];

function compileAndRun(source, { run: execute = true, std = null, extraFlags = [], linkExtra = '' } = {}) {
  if (linkExtra) source = `${source}${linkExtra}`;
  for (const cc of compilers()) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-fnaddr-'));
    try {
      const src = path.join(dir, 'case.c');
      const exe = path.join(dir, 'case');
      fs.writeFileSync(src, source);
      const args = ['-O2', ...(std ? [`-std=${std}`] : []), ...STRICT_FLAGS, ...extraFlags, '-o', exe, src];
      if (!execute) args.splice(args.indexOf('-o'), 0, '-c');
      const built = spawnSync(cc, args, { encoding: 'utf8', timeout: 60000 });
      assert.equal(built.status, 0, `${cc} ${std ?? ''} failed:\n${built.stderr}\n${source}`);
      if (/\bwarning:/.test(built.stderr)) assert.fail(`${cc} warned:\n${built.stderr}\n${source}`);
      if (execute) {
        const ran = spawnSync(exe, [], { encoding: 'utf8', timeout: 10000 });
        assert.equal(ran.status, 0, `${cc} run exited ${ran.status}:\n${ran.stderr}\n${source}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

test('REG-FUNCTION-ADDRESS-NAME: the address of libc `free` is spelled `free`, declared by <stdlib.h>, and equals the real function', () => {
  const result = run(RET_ADDR('0x500'), { name: 'get_free', symbolFor: symbolsFor({ 0x210500n: 'free' }), ...withFuncs });
  const code = textOf(result);
  assert.match(code, /return \(uintptr_t\)\(\(void \*\)free\);/, code);
  assert.match(code, /#include <stdlib\.h>/, code);
  assert.doesNotMatch(code, /global_210500/, code);
  assert.doesNotMatch(code, /\b(?:uint64|uint8)\s+free\b/, `free must not be declared as data:\n${code}`);
  compileAndRun(`${code}\nint main(void) { return get_free() == (uint64)(uintptr_t)(void *)free ? 0 : 1; }\n`);
});

test('REG-FUNCTION-ADDRESS-NAME: callbacks to reserved, user and `main` functions compile under clang-18 and gcc (C17 and C23)', () => {
  const cases = [
    ['sync', /#include <unistd\.h>/],
    ['my_cb', /^uint64 my_cb \(__HEX_ANY_ARGS\);$/m],
    ['main', /^int main \(\);$/m],
  ];
  for (const [name, declRe] of cases) {
    const result = run(ATEXIT_OF('0x400'), {
      name: 'reg_cb',
      symbolFor: symbolsFor({ 0x210400n: name, 0x210600n: 'atexit' }),
      ...withFuncs,
    });
    const code = textOf(result);
    assert.match(code, new RegExp(`atexit\\(\\(void \\*\\)${name}\\)`), code);
    assert.match(code, declRe, code);
    assert.doesNotMatch(code, /global_210400/, code);
    for (const std of [null, 'gnu11', 'gnu2x']) compileAndRun(code, { run: false, std });
  }
  // The prototype lines are standalone prelude the translation unit packager strips.
  assert.equal(isStandalonePrototypePreludeDeclaration('int main ();'), true);
  assert.equal(isStandalonePrototypePreludeDeclaration('uint64 my_cb (__HEX_ANY_ARGS);'), true);
});

test('REG-FUNCTION-ADDRESS-NAME: `main` is recognised without a function table; executable sections prove other functions', () => {
  const noMeta = textOf(run(RET_ADDR('0x580'), { name: 'get_main', symbolFor: symbolsFor({ 0x210580n: 'main' }) }));
  assert.match(noMeta, /\(void \*\)main/, noMeta);
  compileAndRun(`${noMeta}\nint main(void) { return get_main() == (uint64)(uintptr_t)(void *)main ? 0 : 1; }\n`);

  const sections = [
    { name: '.text', address: 0x210000n, size: 0x1000n, exec: true },
    { name: '.data', address: 0x220000n, size: 0x1000n, exec: false },
  ];
  const inText = textOf(run(RET_ADDR('0x500'), { name: 'get_free', symbolFor: symbolsFor({ 0x210500n: 'free' }), sections }));
  assert.match(inText, /\(void \*\)free/, inText);
  // Negative control: the same reserved name on a data address is anonymised.
  const inData = textOf(run(['adrp x0, 0x220000', 'add x0, x0, #0x438', 'ret'], { name: 'get_data', symbolFor: symbolsFor({ 0x220438n: 'free' }), sections }));
  assert.match(inData, /&global_220438/, inData);
  assert.doesNotMatch(inData, /\bfree\b/, inData);
});

test('REG-FUNCTION-ADDRESS-NAME negative controls: no function table entry, macros, variables and GNU-only names keep `&global_X`', () => {
  // A reserved data name that the function table does not list stays anonymous.
  const notFn = textOf(run(['adrp x0, 0x220000', 'add x0, x0, #0x438', 'ret'], { name: 'get_free_data', symbolFor: symbolsFor({ 0x220438n: 'free' }), ...withFuncs }));
  assert.match(notFn, /&global_220438/, notFn);
  for (const name of ['exp10', 'optind', 'errno', 'stdout', 'int', 'sub_210400']) {
    const code = textOf(run(RET_ADDR('0x400'), { name: 'get_x', symbolFor: symbolsFor({ 0x210400n: name }), ...withFuncs }));
    assert.match(code, /&global_210400/, `${name}:\n${code}`);
    assert.doesNotMatch(code, new RegExp(`\\(void \\*\\)${name}\\b`), `${name}:\n${code}`);
  }
  assert.equal(functionAddressDeclaration('exp10'), null);
  assert.equal(functionAddressDeclaration('optind'), null);
  assert.deepEqual(functionAddressDeclaration('main'), { kind: 'main' });
  assert.deepEqual(functionAddressDeclaration('free'), { kind: 'header', header: '<stdlib.h>' });
  assert.deepEqual(functionAddressDeclaration('alarm'), { kind: 'header', header: '<unistd.h>' });
  assert.deepEqual(functionAddressDeclaration('my_cb'), { kind: 'prototype' });
  // An authoritative function table decides on its own.
  assert.equal(isFunctionAddressTarget(0x210580n, withFuncs, 'main'), true);
  assert.equal(isFunctionAddressTarget(0x220438n, withFuncs, 'main'), false);
  assert.equal(isFunctionAddressTarget(0x220438n, {}, 'main'), true);
  assert.equal(isFunctionAddressTarget(0x220438n, {}, 'free'), false);
});

test('REG-FUNCTION-ADDRESS-NAME: one identifier spelled as a function and as data forces both addresses anonymous', () => {
  const ledger = createRenderedGlobalLedger();
  recordRenderedFunctionAddress(ledger, 'dup', 0x210400n);
  recordRenderedGlobalValue(ledger, 'dup', 0x220438n, 4);
  assert.ok(ledger.conflictAddresses.has(0x210400n) && ledger.conflictAddresses.has(0x220438n), [...ledger.conflictAddresses].join(','));
  const reversed = createRenderedGlobalLedger();
  recordRenderedGlobalValue(reversed, 'dup', 0x220438n, 4);
  recordRenderedFunctionAddress(reversed, 'dup', 0x210400n);
  assert.ok(reversed.conflictAddresses.has(0x210400n) && reversed.conflictAddresses.has(0x220438n));
  // Negative control: distinct names never conflict.
  const clean = createRenderedGlobalLedger();
  recordRenderedFunctionAddress(clean, 'cb', 0x210400n);
  recordRenderedGlobalValue(clean, 'g', 0x220438n, 4);
  assert.equal(clean.conflictAddresses.size, 0);
});

test('REG-FUNCTION-ADDRESS-NAME: the IDA-style view and a repeated closure keep the function name', () => {
  const symbolFor = symbolsFor({ 0x210400n: 'sync', 0x210600n: 'atexit' });
  const result = run(ATEXIT_OF('0x400'), { name: 'reg_cb', symbolFor, ...withFuncs });
  const first = textOf(result);
  const again = textOf(closeFunctionOutput({ ...result, lines: result.lines.map((l) => ({ ...l })) }));
  assert.equal(again, first, 'closeFunctionOutput is idempotent (no `(void *)(void *)sync`)');
  const raw = result.lines.map((l, i) => ({ ...l, text: String(l.text ?? ''), _origIdx: i }));
  const clean = formatCleanViewLines(raw, { hideTypedefPrelude: false, elideDeadSpills: true, refineAppleSwift: true });
  const ida = idaStyleLines(clean.lines, { hideCompilePrelude: false, symbolFor }).lines.map((l) => String(l.text ?? '')).join('\n');
  assert.match(ida, /atexit\(\(void \*\)sync\)/, ida);
  assert.doesNotMatch(ida, /global_210400/, ida);
});

test('REG-FUNCTION-ADDRESS-NAME: the translation unit declares function addresses as functions and keeps every body', () => {
  const symbolFor = symbolsFor({ 0x210400n: 'sync', 0x210500n: 'my_cb', 0x210580n: 'main', 0x210600n: 'atexit' });
  const fns = [
    ['reg_sync', ATEXIT_OF('0x400')],
    ['reg_cb', ATEXIT_OF('0x500')],
    ['get_main', RET_ADDR('0x580')],
  ];
  const tu = buildCTranslationUnit(fns.map(([name, lines], i) => {
    const r = run(lines, { name, symbolFor, ...withFuncs });
    return { address: 0x211000n + BigInt(i * 0x100), name, pseudocode: textOf(r), ctx: r.ctx, ir: r.ir, types: r.types };
  }));
  const src = String(tu.source);
  assert.deepEqual(tu.functions.map((f) => f.syntaxOnly), [false, false, false], `${JSON.stringify(tu.unresolved)}\n${src}`);
  assert.match(src, /#include <unistd\.h>/, src);
  assert.match(src, /^int main\(\);/m, src);
  assert.match(src, /^uint64_t my_cb\(__HEX_ANY_ARGS\);/m, src);
  assert.doesNotMatch(src, /\b(?:uint8_t|uint64_t)\s+(?:sync|main)\b\s*(?:\[|;)/, src);
  assert.ok(!tu.unresolved.some((u) => ['sync', 'my_cb', 'main'].includes(u.subject)), JSON.stringify(tu.unresolved));
  for (const std of [null, 'gnu11', 'gnu2x']) compileAndRun(src, { run: false, std });
});

test('REG-FUNCTION-ADDRESS-NAME: TU function-address identity -- one name never denotes two addresses (HeyDeer 4959261450)', () => {
  const tuOf = (fns) => buildCTranslationUnit(fns.map(([name, lines, symbolFor, address]) => {
    const r = run(lines, { name, symbolFor, ...withFuncs });
    return { address, name, pseudocode: textOf(r), ctx: r.ctx, ir: r.ir, types: r.types };
  }));
  const cbAt = (addr) => symbolsFor({ [addr]: 'my_cb' });
  const conflictOf = (tu) => tu.unresolved.find((u) => u.subject === 'my_cb' && u.reason === 'conflicting-function-address-name');
  const withheld = (tu) => Object.fromEntries(tu.functions.map((f) => [f.name, f.syntaxOnly]));

  // Two different functions both rendered `my_cb`: once shared one
  // declaration, so get_a() == get_b(). Both takers are withheld now.
  const twoTargets = tuOf([
    ['get_a', RET_ADDR('0x400'), cbAt(0x210400n), 0x211000n],
    ['get_b', RET_ADDR('0x500'), cbAt(0x210500n), 0x211100n],
  ]);
  assert.deepEqual(withheld(twoTargets), { get_a: true, get_b: true }, twoTargets.source);
  assert.ok(conflictOf(twoTargets), JSON.stringify(twoTargets.unresolved));
  assert.equal(twoTargets.completeness, 'partial');
  assert.doesNotMatch(twoTargets.source, /^uint64_t my_cb\(/m, twoTargets.source);
  compileAndRun(twoTargets.source, { run: false });

  // A selected definition named `my_cb` at another address than the taken one.
  const defMismatch = tuOf([
    ['get_b', RET_ADDR('0x500'), cbAt(0x210500n), 0x211100n],
    ['my_cb', ['mov w0, #7', 'ret'], () => null, 0x210400n],
  ]);
  assert.deepEqual(withheld(defMismatch), { get_b: true, my_cb: false }, defMismatch.source);
  assert.ok(conflictOf(defMismatch), JSON.stringify(defMismatch.unresolved));
  compileAndRun(defMismatch.source, { run: false });

  // The same name also names data storage in another function.
  const dataName = tuOf([
    ['get_b', RET_ADDR('0x500'), cbAt(0x210500n), 0x211100n],
    ['bump', ['adrp x8, 0x220000', 'ldr w9, [x8, #0x438]', 'add w0, w9, #0x1', 'str w0, [x8, #0x438]', 'ret'], symbolsFor({ 0x220438n: 'my_cb' }), 0x211200n],
  ]);
  assert.equal(withheld(dataName).get_b, true, dataName.source);
  assert.ok(conflictOf(dataName), JSON.stringify(dataName.unresolved));
  compileAndRun(dataName.source, { run: false });

  // Negative controls: the same address taken twice, and a taken address that
  // IS the selected definition, keep every body and stay complete.
  const sameTarget = tuOf([
    ['get_a', RET_ADDR('0x500'), cbAt(0x210500n), 0x211000n],
    ['get_b', RET_ADDR('0x500'), cbAt(0x210500n), 0x211100n],
  ]);
  assert.deepEqual(withheld(sameTarget), { get_a: false, get_b: false }, sameTarget.source);
  assert.equal(conflictOf(sameTarget), undefined);
  assert.equal(sameTarget.completeness, 'complete', JSON.stringify(sameTarget.unresolved));
  compileAndRun(sameTarget.source, { run: false });
  const defMatch = tuOf([
    ['get_b', RET_ADDR('0x500'), cbAt(0x210500n), 0x211100n],
    ['my_cb', ['mov w0, #7', 'ret'], () => null, 0x210500n],
  ]);
  assert.deepEqual(withheld(defMatch), { get_b: false, my_cb: false }, `${JSON.stringify(defMatch.unresolved)}\n${defMatch.source}`);
  assert.equal(conflictOf(defMatch), undefined);
  compileAndRun(`${defMatch.source}\nint main(void) { return get_b() == (uint64_t)(uintptr_t)(void *)my_cb ? 0 : 1; }\n`);
});

test('REG-FUNCTION-ADDRESS-NAME: TU declares a function named global_* as a function, and compares EMITTED data names (Devin 4959286107, 4959461183)', () => {
  const tuOf = (fns, options = {}) => buildCTranslationUnit(fns.map(([name, lines, symbolFor, address, globalEvidence]) => {
    const r = run(lines, { name, symbolFor, ...withFuncs });
    return { address, name, pseudocode: textOf(r), ctx: r.ctx, ir: r.ir, types: r.types, ...(globalEvidence ? { globalEvidence } : {}) };
  }), options);
  const withheld = (tu) => Object.fromEntries(tu.functions.map((f) => [f.name, f.syntaxOnly]));

  // A real function named `global_cleanup` is declared as a function, not as
  // `extern uint8_t global_cleanup[];` data, and its taker keeps its body.
  const cleanup = tuOf([['get_cleanup', RET_ADDR('0x500'), symbolsFor({ 0x210500n: 'global_cleanup' }), 0x211000n]]);
  assert.deepEqual(withheld(cleanup), { get_cleanup: false }, `${JSON.stringify(cleanup.unresolved)}\n${cleanup.source}`);
  assert.match(cleanup.source, /^uint64_t global_cleanup\(/m, cleanup.source);
  assert.doesNotMatch(cleanup.source, /uint8_t global_cleanup\[/, cleanup.source);
  assert.equal(cleanup.completeness, 'complete', JSON.stringify(cleanup.unresolved));
  compileAndRun(cleanup.source, { run: false });
  // A synthetic `global_<hex>` name is never a function name.
  assert.equal(functionAddressDeclaration('global_210500'), null);

  // The data symbol is also named `read`, but the unit emits it as
  // `global_220438`: no collision with the function `read`, so get_read keeps
  // its body and the unit compiles.
  const symbolFor = symbolsFor({ 0x210500n: 'read', 0x220438n: 'read' });
  const BUMP = ['adrp x8, 0x220000', 'ldr w9, [x8, #0x438]', 'add w0, w9, #0x1', 'str w0, [x8, #0x438]', 'ret'];
  const anonymised = tuOf([
    ['get_read', RET_ADDR('0x500'), symbolFor, 0x211100n],
    ['bump', BUMP, symbolFor, 0x211200n, [{ address: 0x220438n, type: 'uint32_t', size: 4 }]],
  ], { symbolFor });
  assert.deepEqual(withheld(anonymised), { get_read: false, bump: false }, `${JSON.stringify(anonymised.unresolved)}\n${anonymised.source}`);
  assert.equal(anonymised.completeness, 'complete', JSON.stringify(anonymised.unresolved));
  assert.match(anonymised.source, /^extern uint32_t global_220438;$/m, anonymised.source);
  compileAndRun(anonymised.source, { run: false });
});

test('REG-FUNCTION-ADDRESS-NAME: portable header functions only -- every header-declared function address compiles on every C mode (HeyDeer 4959261459)', () => {
  // Every name functionAddressDeclaration() resolves to a header must be a
  // function that header declares under strict ISO C + POSIX.1-2008/XSI AND
  // under the default/gnu11/gnu2x modes, on every host compiler.
  const allNames = new Set([...STANDARD_C_LIBRARY_HEADERS.keys(), ...STANDARD_POSIX_LIBRARY_HEADERS.keys(), ...FUNCTION_ADDRESS_EXTRA_HEADERS.keys()]);
  const byHeader = new Map();
  for (const name of allNames) {
    const decl = functionAddressDeclaration(name);
    if (decl?.kind !== 'header' || decl.portable === false) continue;
    if (!byHeader.has(decl.header)) byHeader.set(decl.header, []);
    byHeader.get(decl.header).push(name);
  }
  assert.ok(byHeader.size > 0);
  // `__typeof__(f) *p = f;` only type-checks for a declared function designator.
  const probe = (header, names) => `#include ${header}\n${names.map((n, i) => `__typeof__(${n}) *__hex_probe_${i} = ${n};`).join('\n')}\n`;
  for (const [header, names] of byHeader) {
    const src = probe(header, names);
    // getwd/mktemp/... style deprecations: only existence and type matter.
    compileAndRun(src, { run: false, std: 'c11', extraFlags: ['-D_XOPEN_SOURCE=700', '-Wno-deprecated-declarations'] });
    for (const std of [null, 'gnu11', 'gnu2x']) compileAndRun(src, { run: false, std, extraFlags: ['-Wno-deprecated-declarations'] });
  }
  // The non-portable set is re-derived, not trusted: each such name is one
  // the strict mode does NOT declare on some host compiler. asprintf (the
  // reported case) is in it -- still a function with its header (Devin
  // 4959461440: never a fake data buffer), but marked non-portable.
  assert.deepEqual(functionAddressDeclaration('asprintf'), { kind: 'header', header: '<stdio.h>', portable: false });
  assert.deepEqual(functionAddressDeclaration('usleep'), { kind: 'header', header: '<unistd.h>', portable: false });
  assert.deepEqual(functionAddressDeclaration('free'), { kind: 'header', header: '<stdlib.h>' });
  for (const name of FUNCTION_ADDRESS_NONPORTABLE_NAMES) {
    assert.ok(allNames.has(name), `${name} is not a mapped header function`);
    const header = STANDARD_C_LIBRARY_HEADERS.get(name) ?? STANDARD_POSIX_LIBRARY_HEADERS.get(name) ?? FUNCTION_ADDRESS_EXTRA_HEADERS.get(name);
    const strictlyDeclaredEverywhere = compilers().every((cc) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-fnaddr-np-'));
      try {
        const src = path.join(dir, 'np.c');
        fs.writeFileSync(src, probe(header, [name]));
        return spawnSync(cc, ['-c', '-std=c11', '-D_XOPEN_SOURCE=700', ...STRICT_FLAGS, '-Wno-deprecated-declarations', '-o', path.join(dir, 'np.o'), src], { encoding: 'utf8', timeout: 60000 }).status === 0;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
    assert.equal(strictlyDeclaredEverywhere, false, `${name} is portable; drop it from FUNCTION_ADDRESS_NONPORTABLE_NAMES`);
  }
  // The address of a non-portable function is still that function (never
  // `&global_210500`, a static buffer): the standalone output names it and
  // includes its header, like a call would, and returns the real address.
  for (const [fnName, header] of [['usleep', 'unistd'], ['asprintf', 'stdio']]) {
    const code = textOf(run(RET_ADDR('0x500'), { name: `get_${fnName}`, symbolFor: symbolsFor({ 0x210500n: fnName }), ...withFuncs }));
    assert.match(code, new RegExp(`\\(void \\*\\)${fnName}\\b`), code);
    assert.match(code, new RegExp(`#include <${header}\\.h>`), code);
    assert.doesNotMatch(code, /global_210500/, code);
    compileAndRun(`${code}\nint main(void) { return get_${fnName}() == (uint64)(uintptr_t)(void *)${fnName} ? 0 : 1; }\n`);
  }
  // The translation unit never claims such a body compiles on every host: the
  // taker is withheld with an explicit reason; a portable one (free) is kept.
  const tu = buildCTranslationUnit(['usleep', 'free'].map((fnName, i) => {
    const r = run(RET_ADDR(i ? '0x580' : '0x500'), { name: `get_${fnName}`, symbolFor: symbolsFor({ 0x210500n: 'usleep', 0x210580n: 'free' }), ...withFuncs });
    return { address: 0x211000n + BigInt(i * 0x100), name: `get_${fnName}`, pseudocode: textOf(r), ctx: r.ctx, ir: r.ir, types: r.types };
  }));
  assert.deepEqual(Object.fromEntries(tu.functions.map((f) => [f.name, f.syntaxOnly])), { get_usleep: true, get_free: false }, tu.source);
  assert.ok(tu.unresolved.some((u) => u.subject === 'usleep' && u.reason === 'function-address-declaration-nonportable'), JSON.stringify(tu.unresolved));
  assert.equal(tu.completeness, 'partial');
  compileAndRun(tu.source, { run: false });
});

test('REG-FUNCTION-ADDRESS-NAME: feature macro -- a non-portable function address compiles where its header hides it by default (Devin 4959707786)', () => {
  // glibc 2.35 declares asprintf in <stdio.h> only under _GNU_SOURCE; strict
  // -std=c11 reproduces that on any glibc for every non-portable name.
  // The macro is chosen per name (Devin 4963686554 / HeyDeer 4964401320):
  // `_DEFAULT_SOURCE` for usleep, `_GNU_SOURCE` only for asprintf & co.
  for (const [fnName, header, macro] of [['usleep', 'unistd', '_DEFAULT_SOURCE'], ['asprintf', 'stdio', '_GNU_SOURCE']]) {
    const code = textOf(run(RET_ADDR('0x500'), { name: `get_${fnName}`, symbolFor: symbolsFor({ 0x210500n: fnName }), ...withFuncs }));
    const lines = code.split('\n');
    const firstInclude = lines.findIndex((l) => /^#include\b/.test(l));
    const define = lines.findIndex((l) => new RegExp(`^#define ${macro} 1\\b`).test(l));
    assert.equal(lines.findIndex((l) => l.trim()), lines.indexOf(`#ifndef ${macro}`), code);
    assert.ok(define >= 0 && define < firstInclude, `the feature macro must precede every #include:\n${code}`);
    assert.match(code, new RegExp(`#include <${header}\\.h>`), code);
    const prog = `${code}\nint main(void) { return get_${fnName}() == (uint64)(uintptr_t)(void *)${fnName} ? 0 : 1; }\n`;
    for (const std of ['c11', 'c17', null, 'gnu2x']) compileAndRun(prog, { std, extraFlags: ['-Wno-deprecated-declarations'] });
  }
  // Negative control: a portable function adds no feature macro.
  const freeCode = textOf(run(RET_ADDR('0x500'), { name: 'get_free', symbolFor: symbolsFor({ 0x210500n: 'free' }), ...withFuncs }));
  assert.doesNotMatch(freeCode, /_GNU_SOURCE|_DEFAULT_SOURCE/, freeCode);
});

test('REG-FUNCTION-ADDRESS-NAME: restored definition -- a selected library-named function keeps the unit compiling or refuses complete (Devin 4959707965)', () => {
  const symbolFor = symbolsFor({ 0x210500n: 'usleep', 0x210700n: 'close' });
  const tuOf = (fns) => buildCTranslationUnit(fns.map(([name, lines, address]) => {
    const r = run(lines, { name, symbolFor, ...withFuncs });
    return { address, name, pseudocode: textOf(r), ctx: r.ctx, ir: r.ir, types: r.types };
  }));
  const usleepDef = ['usleep', ['mov w0, #7', 'ret'], 0x210500n];
  const taker = ['get_func', RET_ADDR('0x500'), 0x211000n];
  // The header only `get_func`'s standalone output needed for `usleep` is not
  // imported: the restored `usleep` is the definition that address denotes.
  const tu = tuOf([usleepDef, taker]);
  const src = String(tu.source);
  assert.ok(!tu.includes.includes('<unistd.h>'), src);
  assert.deepEqual(Object.fromEntries(tu.functions.map((f) => [f.name, f.syntaxOnly])), { usleep: false, get_func: false }, `${JSON.stringify(tu.unresolved)}\n${src}`);
  assert.equal(tu.completeness, 'complete', JSON.stringify(tu.unresolved));
  for (const std of [null, 'gnu11', 'gnu2x']) {
    compileAndRun(`${src}\nint main(void) { return get_func() == (uint64)(uintptr_t)(void *)usleep && usleep() == 7 ? 0 : 1; }\n`, { std });
  }
  // Negative control: another function still needs <unistd.h> (it calls
  // close), so the restored `usleep` would contradict the host declaration;
  // the unit says so instead of reporting complete.
  const closer = ['do_close', ['mov w0, #3', 'bl 0x210700', 'ret'], 0x211100n];
  const tu2 = tuOf([usleepDef, taker, closer]);
  assert.ok(tu2.includes.includes('<unistd.h>'), tu2.source);
  assert.ok(tu2.unresolved.some((u) => u.kind === 'unresolved-function-definition' && u.subject === 'usleep' && u.reason === 'definition-name-declared-by-included-header' && u.header === '<unistd.h>'), JSON.stringify(tu2.unresolved));
  assert.equal(tu2.completeness, 'partial');
});

// REG-FUNCTION-ADDRESS-SYNTHETIC-PREFIX (PR #10074 corpus run, codefuse-arm64
// 00289a98…: `int func_a(void)` @0x954, `int func_b(void)` @0x95c,
// `ret_func_ptr(c) { return c ? func_b : func_a; }`). `func_` / `fn_` were
// taken for synthetic `<prefix>_<hex>` address spellings, so `func_a` became
// `&global_954`, the address of a binary-backed COPY of the code bytes.
// Expected: `(void *)func_a`, declared as a function, equal to the real
// function's address. Synthetic spellings (`sub_X`, `global_X`, `loc_X`) stay
// anonymous.
test('REG-FUNCTION-ADDRESS-SYNTHETIC-PREFIX: real functions named func_a / fn_1f keep their name and address', () => {
  for (const name of ['func_a', 'func_b', 'fn_1f', 'func_400']) {
    const code = textOf(run(RET_ADDR('0x400'), { name: 'get_fp', symbolFor: symbolsFor({ 0x210400n: name }), ...withFuncs }));
    assert.match(code, new RegExp(`return \\(uintptr_t\\)\\(\\(void \\*\\)${name}\\);`), `${name}:\n${code}`);
    assert.match(code, new RegExp(`^uint64 ${name} \\(__HEX_ANY_ARGS\\);$`, 'm'), `${name}:\n${code}`);
    assert.doesNotMatch(code, /global_210400/, `${name}:\n${code}`);
    compileAndRun(`${code}\nuint64 ${name}() { return 7; }\nint main(void) { return get_fp() == (uint64)(uintptr_t)(void *)${name} ? 0 : 1; }\n`);
    assert.deepEqual(functionAddressDeclaration(name), { kind: 'prototype' });
  }
  // The same spellings on DATA (no function table entry) are real globals too:
  // declared at file scope, never rendered and left undeclared.
  for (const name of ['func_a', 'fn_10']) {
    const code = textOf(run(['adrp x8, 0x220000', 'ldr w0, [x8, #0x438]', 'ret'], { name: 'rd', symbolFor: symbolsFor({ 0x220438n: name }), ...withFuncs }));
    assert.match(code, new RegExp(`^extern uint32 ${name}; /\\* hex: named global storage at 0x220438 \\*/$`, 'm'), `${name}:\n${code}`);
    compileAndRun(`${code}\nuint32 ${name} = 5;\nint main(void) { return rd() == 5 ? 0 : 1; }\n`);
  }
  // Negative controls: the decompiler's own address spellings stay anonymous.
  for (const name of ['sub_210400', 'global_210400', 'loc_210400']) {
    const code = textOf(run(RET_ADDR('0x400'), { name: 'get_fp', symbolFor: symbolsFor({ 0x210400n: name }), ...withFuncs }));
    assert.match(code, /&global_210400/, `${name}:\n${code}`);
    assert.equal(functionAddressDeclaration(name), null, name);
  }
});

// PR #10074 review (Devin 4963686554, HeyDeer 4964401320): `_GNU_SOURCE`
// exposes every GNU extension, so `bl gettid` + `return usleep's address`
// produced <unistd.h>'s `pid_t gettid(void)` next to the inferred
// `uint64 gettid (__HEX_ANY_ARGS);`: "conflicting types for 'gettid'". Leaving
// the macro out instead left `asprintf` undeclared when the output also called
// an unknown helper. Expected: usleep takes `_DEFAULT_SOURCE` (no declaration
// beyond the default mode, so no new collision) and compiles even under
// -std=c11; asprintf keeps `_GNU_SOURCE` next to an inferred helper prototype.
test('REG-FUNCTION-ADDRESS-NAME: feature macro vs inferred prototypes -- usleep + gettid and asprintf + my_helper both compile (Devin 4963686554, HeyDeer 4964401320)', () => {
  const CALL_THEN_ADDR = ['stp x29, x30, [sp, #-16]!', 'bl 0x210580', 'adrp x0, 0x210000', 'add x0, x0, #0x500', 'ldp x29, x30, [sp], #16', 'ret'];
  const codeWith = (fn, callee) => textOf(run(CALL_THEN_ADDR, { name: 'get_fp', symbolFor: symbolsFor({ 0x210500n: fn, 0x210580n: callee }), ...withFuncs }));
  const harness = (code, fn, extra = '') => `${code}\n${extra}int main(void) { return get_fp(0) == (uint64)(uintptr_t)(void *)${fn} ? 0 : 1; }\n`;
  const gettid = codeWith('usleep', 'gettid');
  assert.match(gettid, /^uint64 gettid \(__HEX_ANY_ARGS\);$/m, gettid);
  assert.match(gettid, /^#define _DEFAULT_SOURCE 1\b/m, gettid);
  assert.doesNotMatch(gettid, /_GNU_SOURCE/, gettid);
  // gettid is defined by the C library; the program only needs to link.
  for (const std of ['c11', null, 'gnu11', 'gnu17']) compileAndRun(harness(gettid, 'usleep'), { std, extraFlags: ['-Wno-deprecated-declarations'] });
  const helper = codeWith('asprintf', 'my_helper');
  assert.match(helper, /^uint64 my_helper \(__HEX_ANY_ARGS\);$/m, helper);
  assert.match(helper, /^#define _GNU_SOURCE 1\b/m, helper);
  for (const std of ['c11', null, 'gnu11']) compileAndRun(harness(helper, 'asprintf', ''), { std, extraFlags: ['-Wno-deprecated-declarations'], linkExtra: 'uint64 my_helper() { return 0; }\n' });
  // Negative control: a synthetic callee keeps the per-name macro too.
  const synthetic = codeWith('usleep', 'sub_210580');
  assert.match(synthetic, /^#define _DEFAULT_SOURCE 1\b/m, synthetic);
});

// The per-name classification is re-derived from the host compilers: every
// non-portable name compiles under strict -std=c11 with exactly the macro the
// closure chooses for it alone.
test('REG-FUNCTION-ADDRESS-NAME: feature macro per name -- each non-portable function address compiles under -std=c11 with its macro', () => {
  for (const name of [...FUNCTION_ADDRESS_NONPORTABLE_NAMES].sort()) {
    const code = textOf(run(RET_ADDR('0x500'), { name: 'get_fp', symbolFor: symbolsFor({ 0x210500n: name }), ...withFuncs }));
    const macro = FUNCTION_ADDRESS_GNU_SOURCE_NAMES.has(name) ? '_GNU_SOURCE' : '_DEFAULT_SOURCE';
    assert.match(code, new RegExp(`^#define ${macro} 1\\b`, 'm'), `${name}:\n${code}`);
    compileAndRun(code, { run: false, std: 'c11', extraFlags: ['-Wno-deprecated-declarations'] });
  }
});

// PR #10074 review (HeyDeer 4963647767): glibc's <string.h> includes
// <strings.h> under the default __USE_MISC, so a restored `strcasecmp`
// definition conflicts with the host declaration even though <strings.h> is
// never included directly; the unit reported `complete`.
// Expected: a library-named definition next to any function-declaring header
// makes the unit partial; with only function-free headers it stays complete.
test('REG-FUNCTION-ADDRESS-NAME: restored definition vs indirectly included headers (HeyDeer 4963647767)', () => {
  const symbolFor = symbolsFor({ 0x210500n: 'strcasecmp', 0x210580n: 'strlen' });
  const tuOf = (fns) => buildCTranslationUnit(fns.map(([name, lines, address]) => {
    const r = run(lines, { name, symbolFor, ...withFuncs });
    return { address, name, pseudocode: textOf(r), ctx: r.ctx, ir: r.ir, types: r.types };
  }));
  const strcasecmpDef = ['strcasecmp', ['mov w0, #7', 'ret'], 0x210500n];
  const lenTaker = ['get_len', RET_ADDR('0x580'), 0x211000n];
  const tu = tuOf([strcasecmpDef, lenTaker]);
  assert.ok(tu.includes.includes('<string.h>'), tu.source);
  assert.ok(!tu.includes.includes('<strings.h>'), tu.source);
  assert.ok(tu.unresolved.some((u) => u.kind === 'unresolved-function-definition' && u.subject === 'strcasecmp'
    && u.reason === 'definition-name-may-be-declared-by-included-header' && u.header === '<strings.h>' && /<string\.h>/.test(u.included)), JSON.stringify(tu.unresolved));
  assert.equal(tu.completeness, 'partial', JSON.stringify(tu.unresolved));
  // Negative control: the same definition with no function-declaring header stays complete.
  const alone = tuOf([strcasecmpDef, ['get_cmp', RET_ADDR('0x500'), 0x211000n]]);
  assert.equal(alone.completeness, 'complete', `${JSON.stringify(alone.unresolved)}\n${alone.source}`);
  assert.ok(!alone.unresolved.some((u) => u.kind === 'unresolved-function-definition'), JSON.stringify(alone.unresolved));
});

// REG-CI-CC-PROBES (#10281): the compiler set is fixed for this test
// process. Rediscovery on every case repeated identical --version calls.
test('compiler inventory is stable across independent compile cases', () => {
  const inventory = compilers();
  assert.ok(inventory.length > 0);
  assert.strictEqual(compilers(), inventory);
  assert.ok(Object.isFrozen(inventory));
});
