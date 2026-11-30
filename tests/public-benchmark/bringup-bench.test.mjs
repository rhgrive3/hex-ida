import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BRINGUP_SCHEMA,
  PINNED_BRINGUP_SHA,
  buildBringupDecompiledSource,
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

test('bringup-bench-reexec.yml defines 10-shard matrix, exact-SHA check, and pinned BringUpBench SHA', () => {
  const wfPath = path.join(REPO_ROOT, '.github/workflows/bringup-bench-reexec.yml');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /shard:\s*\[0, 1, 2, 3, 4, 5, 6, 7, 8, 9\]/);
  assert.match(wf, /test "\$\(git rev-parse HEAD\)" = "\$SHA"/);
  assert.ok(wf.includes(PINNED_BRINGUP_SHA));
});
