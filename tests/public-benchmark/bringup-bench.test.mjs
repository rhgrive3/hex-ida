import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BRINGUP_SCHEMA,
  PINNED_BRINGUP_SHA,
  TRAP_BODY,
  newTrapMarker,
  buildBringupDecompiledSource,
  executedFromTrap,
  confirmedTrapHit,
  overrideSymbolArgs,
  parseBenchmarksList,
  parseDefinedGlobalFunctions,
  parseLocalObjs,
  summarizeBringupReceipts,
} from '../../tools/validation/reexec/run-bringup-bench.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('run-bringup-bench helpers parse BMARKS, LOCAL_OBJS, nm output, and summarize receipts', () => {
  const bmarks = parseBenchmarksList('BMARKS = ackermann aes blake2b\nOPT_CFLAGS = -O3\n');
  assert.deepEqual(bmarks, ['ackermann', 'aes', 'blake2b']);

  const objs = parseLocalObjs('LOCAL_CFLAGS=\nLOCAL_OBJS=aes.o helper.o\n');
  assert.deepEqual(objs, ['aes.o', 'helper.o']);

  const funcs = parseDefinedGlobalFunctions([
    '0000000000000000 T main',
    '0000000000000030 T sub_bytes',
    '0000000000000100 D sbox',
    '00000000000003b0 T aes_encrypt',
    '0000000000000400 T libmin_printf',
  ].join('\n'));
  assert.deepEqual(funcs, ['aes_encrypt', 'sub_bytes']);

  const src = buildBringupDecompiledSource('uint64 foo(uint64 a1) { return a1; }');
  assert.match(src, /#include <stdint\.h>/);
  assert.match(src, /#include <stdbool\.h>/);
  assert.equal(buildBringupDecompiledSource('   '), '');

  const summary = summarizeBringupReceipts([
    { project: 'aes', original: 'PASS', engine: 'wasm', raw: 'PASS', clean: 'PASS' },
    { project: 'aes', original: 'PASS', engine: 'wasm', raw: 'RUN_FAIL', clean: 'PASS' },
    { project: 'blake2b', original: 'BUILD_FAIL', engine: 'none', raw: 'SKIP', clean: 'SKIP' },
  ], { opt: 'O2' });
  assert.equal(summary.schema, BRINGUP_SCHEMA);
  assert.equal(summary.projectCount, 2);
  assert.equal(summary.originalPass, 2);
  assert.equal(summary.rawWasmPass, 1);
  assert.equal(summary.cleanWasmPass, 2);
  assert.equal(summary.cleanWasmRate, 100);
});

test('REG-BRINGUP-NOT-EXECUTED: a PASS of a function that never ran is counted apart', () => {
  assert.equal(executedFromTrap('PASS'), false);
  assert.equal(executedFromTrap('TRAP_HIT'), true);
  assert.equal(executedFromTrap('RUN_FAIL'), null);
  assert.equal(executedFromTrap('RUN_TIMEOUT'), null);
  assert.equal(executedFromTrap('COMPILE_FAIL'), null);
  assert.equal(executedFromTrap('LINK_FAIL'), null);
  const wasm = { project: 'p', original: 'PASS', engine: 'wasm' };
  const summary = summarizeBringupReceipts([
    { ...wasm, executed: true, raw: 'PASS', clean: 'RUN_FAIL' },
    { ...wasm, executed: true, raw: 'RUN_FAIL', clean: 'RUN_FAIL' },
    { ...wasm, executed: false, raw: 'PASS', clean: 'PASS' },
    { ...wasm, raw: 'PASS', clean: 'PASS' },
  ]);
  assert.deepEqual(summary.executed, { yes: 2, no: 1, unknown: 1 });
  assert.equal(summary.originalPass, 4);
  assert.equal(summary.rawWasmPass, 3);
  assert.equal(summary.executedRawWasmPass, 1);
  assert.equal(summary.executedRawWasmRate, 50);
  assert.deepEqual(summary.executedRawStates, { PASS: 1, RUN_FAIL: 1 });
  assert.equal(summary.executedCleanWasmRate, 0);
  const mixed = summarizeBringupReceipts([
    { ...wasm, executed: true, raw: 'PASS', clean: 'PASS' },
    { ...wasm, engine: 'js', executed: true, raw: 'PASS', clean: 'RUN_FAIL' },
  ]);
  assert.equal(mixed.executed.yes, 2);
  assert.equal(mixed.executedWasm, 1);
  assert.equal(mixed.executedRawWasmRate, 100);
  assert.equal(mixed.executedCleanWasmRate, 100);
});

test('REG-BRINGUP-NOT-EXECUTED: the replacement receives calls from its own object', (t) => {
  // Same object-file rules on any ELF host; only the host tools are needed.
  const cc = ['cc', 'gcc', 'clang'].find((bin) => spawnSync(bin, ['--version']).status === 0);
  assert.ok(cc, 'requires a C compiler');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bringup-override-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...argv) => spawnSync(argv[0], argv.slice(1), { cwd: dir, encoding: 'utf8' });
  fs.writeFileSync(path.join(dir, 'app.c'), '__attribute__((noinline)) int f(int x) { return x + 1; }\nint main(int c, char **v) { (void)v; return f(c) != 2; }\n');
  const marker = newTrapMarker();
  fs.writeFileSync(path.join(dir, 'trap.c'), buildBringupDecompiledSource(TRAP_BODY('f', marker)));
  for (const name of ['app', 'trap']) assert.equal(run(cc, '-O2', '-w', '-c', `${name}.c`, '-o', `${name}.o`).status, 0);
  assert.equal(run('objcopy', ...overrideSymbolArgs('f', 'app.o', 'weak.o')).status, 0);
  const link = run(cc, 'trap.o', 'weak.o', '-o', 'app');
  assert.equal(link.status, 0, link.stderr);
  const execute = (file) => spawnSync(file, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const result = execute('./app');
  assert.equal(result.status, 86, 'the original f still ran');
  assert.equal(confirmedTrapHit(result, marker), true);
  assert.equal(confirmedTrapHit(result, newTrapMarker()), false);
  assert.equal(confirmedTrapHit({ ...result, status: null, error: { code: 'ETIMEDOUT' } }, marker), false);
  assert.equal(confirmedTrapHit({ ...result, output: [] }, marker), false);

  // REG-BRINGUP-ADDRESS: replacing f can change its printed address even
  // when only the address is taken. The marker must stay absent in that case.
  fs.writeFileSync(path.join(dir, 'address.c'), [
    '#include <stdio.h>',
    'int f(int x) { return x + 1; }',
    'int main(void) { printf("%p", (void *)&f); return 0; }',
  ].join('\n'));
  assert.equal(run(cc, '-O2', '-c', 'address.c', '-o', 'address.o').status, 0);
  assert.equal(run('objcopy', ...overrideSymbolArgs('f', 'address.o', 'weak.o')).status, 0);
  assert.equal(run(cc, 'trap.o', 'weak.o', '-o', 'address').status, 0);
  const address = execute('./address');
  assert.equal(address.status, 0);
  assert.ok(address.stdout.length > 0);
  assert.equal(address.output[3].length, 0);
  assert.equal(confirmedTrapHit(address, marker), false);
  assert.equal(confirmedTrapHit({ ...address, status: 86 }, marker), false);
});

test('bringup-bench-reexec.yml defines 10-shard matrix, exact-SHA check, and pinned BringUpBench SHA', () => {
  const wfPath = path.join(REPO_ROOT, '.github/workflows/bringup-bench-reexec.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /shard:\s*\[0, 1, 2, 3, 4, 5, 6, 7, 8, 9\]/);
  assert.match(wf, /test "\$\(git rev-parse HEAD\)" = "\$SHA"/);
  assert.ok(wf.includes(PINNED_BRINGUP_SHA));
});
