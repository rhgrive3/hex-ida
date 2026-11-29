import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  rewriteWrapperInclude,
  buildIoInputJson,
  normalizeExpectedJson,
} from '../../tools/validation/reexec/run-exebench.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('frozen MBPP-Decompile corpus matches pinned schema and 974 C tasks', () => {
  const file = path.join(ROOT, 'benchmarks/public/mbpp-decompile/corpus.json');
  const corpus = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(corpus.schema, 'hex-reexec-corpus/v1');
  assert.equal(corpus.suite, 'mbpp-decompile-c-aarch64');
  assert.equal(corpus.source.sha256, 'e31d66e22da45ac441b17a2447e91962c13ebad3991ee3efebb2d38a246ebb92');
  assert.deepEqual(corpus.opts, ['O0', 'O1', 'O2', 'O3']);
  assert.equal(corpus.taskCount, 974);
  assert.equal(corpus.tasks.length, 974);
  assert.equal(new Set(corpus.tasks.map((t) => t.id)).size, 974);
  for (const t of corpus.tasks.slice(0, 10)) {
    assert.equal(t.funcName, 'func0');
    assert.ok(t.func.includes('func0') && t.test.includes('main'));
  }
});

test('run-exebench helpers rewrite wrapper include and parse I/O pairs cleanly', () => {
  const rewritten = rewriteWrapperInclude('extern "C" {\n#include "/tmp/pytmpfile_xyz.c"\n}', 'func.c');
  assert.ok(rewritten.includes('#include "func.c"'));
  assert.ok(!rewritten.includes('/tmp/pytmpfile_xyz.c'));

  const inputObj = buildIoInputJson({
    var: ['value', 'arr'],
    value: ['42', '[1, 2, 3]'],
  });
  assert.deepEqual(inputObj, { value: 42, arr: [1, 2, 3] });

  const expectedObj = normalizeExpectedJson({
    var: ['returnv'],
    value: ['[10, 20]'],
  });
  assert.deepEqual(expectedObj, { returnv: [10, 20] });
});

test('both 10-shard benchmark workflows define 0..9 matrix and exact-SHA checks', () => {
  for (const wf of ['mbpp-reexec.yml', 'exebench-fhd-reexec.yml']) {
    const text = fs.readFileSync(path.join(ROOT, '.github/workflows', wf), 'utf8');
    assert.match(text, /shard:\s*\[0,\s*1,\s*2,\s*3,\s*4,\s*5,\s*6,\s*7,\s*8,\s*9\]/);
    assert.match(text, /--shard "\$\{\{ matrix\.shard \}\}\/10"/);
    assert.match(text, /--merge/);
    assert.match(text, /git rev-parse HEAD/);
  }
});
