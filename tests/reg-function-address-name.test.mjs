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
import { FUNCTION_ADDRESS_EXTRA_HEADERS } from '../js/core/standard-c-headers.js';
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

function compilers() {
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
  return found;
}

const STRICT_FLAGS = ['-Werror=implicit-function-declaration', '-Werror=int-conversion', '-Werror=incompatible-pointer-types'];

function compileAndRun(source, { run: execute = true, std = null, extraFlags = [] } = {}) {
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

test('REG-FUNCTION-ADDRESS-NAME: every FUNCTION_ADDRESS_EXTRA_HEADERS entry is a function its header declares', () => {
  const byHeader = new Map();
  for (const [name, header] of FUNCTION_ADDRESS_EXTRA_HEADERS) {
    if (!byHeader.has(header)) byHeader.set(header, []);
    byHeader.get(header).push(name);
  }
  for (const [header, names] of byHeader) {
    // `__typeof__(f) *p = f;` only type-checks for a function designator.
    const src = `#include ${header}\n${names.map((n, i) => `__typeof__(${n}) *__hex_probe_${i} = ${n};`).join('\n')}\n`;
    // getwd/mktemp/... are deprecated but declared: only their existence and type matter.
    compileAndRun(src, { run: false, extraFlags: ['-Wno-deprecated-declarations'] });
  }
});
