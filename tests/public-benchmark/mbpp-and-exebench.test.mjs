import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildDecompiledSource,
  externalizeFuncDef,
  extractFuncHead,
  rewriteWrapperInclude,
  rewriteWrapperWithDecl,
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

test('run-exebench helpers externalize static defs, build separate-link decls, and parse I/O pairs', () => {
  const rewritten = rewriteWrapperInclude('extern "C" {\n#include "/tmp/pytmpfile_xyz.c"\n}', 'func.c');
  assert.ok(rewritten.includes('#include "func.c"'));
  assert.ok(!rewritten.includes('/tmp/pytmpfile_xyz.c'));

  const staticDef = 'static inline int add_one(int a[static 1]) {\n  static int c = 1;\n  return a[0] + c;\n}';
  const extDef = externalizeFuncDef(staticDef);
  assert.ok(extDef.startsWith('int add_one(int a[static 1]) {'));
  assert.ok(extDef.includes('static int c = 1;'));
  assert.equal(extractFuncHead(staticDef), 'int add_one(int a[static 1])');

  const commentedDef = '/* { ignore brace } */\nstatic int static_helper(int x)\n{\n  return x;\n}';
  assert.equal(extractFuncHead(commentedDef), '/* { ignore brace } */\nint static_helper(int x)');

  const declWrapper = rewriteWrapperWithDecl(
    'extern "C" {\n#include "/tmp/pytmpfile_xyz.c"\n}\nint main() { return add_one(0); }',
    '/* cost $1 */\ntypedef int my_int;',
    'int add_one(int a[static 1])',
  );
  assert.ok(!declWrapper.includes('/tmp/pytmpfile_xyz.c'));
  assert.ok(declWrapper.includes('extern "C" {\n/* cost $1 */\ntypedef int my_int;\nint add_one(int a[static 1]);\n}'));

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

test('buildDecompiledSource injects stdint/stddef/stdbool headers and aliases stripped leading-underscore symbols', () => {
  const withFloatHelpers = buildDecompiledSource(
    '#include <math.h>\n#include <string.h>\n# 1 ',
    'static inline uint32_t __hex_f32_to_u32(float f) { return 0; }\nvoid vec4MulMtx(void) {}',
    'vec4MulMtx',
  );
  const stdintIdx = withFloatHelpers.indexOf('#include <stdint.h>');
  const stddefIdx = withFloatHelpers.indexOf('#include <stddef.h>');
  const stdboolIdx = withFloatHelpers.indexOf('#include <stdbool.h>');
  const helperIdx = withFloatHelpers.indexOf('__hex_f32_to_u32');
  assert.ok(stdintIdx > 0 && stdintIdx < helperIdx);
  assert.ok(stddefIdx > 0 && stddefIdx < helperIdx);
  assert.ok(stdboolIdx > 0 && stdboolIdx < helperIdx);
  assert.ok(!withFloatHelpers.includes('__asm__('));

  const strippedSingle = buildDecompiledSource(
    '#include <stdarg.h>\n',
    'typedef __UINT64_TYPE__ uint64;\nuint64 prtl10(uint64 a1, uint64 a2)\n{\n  return a1;\n}',
    '_prtl10',
  );
  assert.ok(strippedSingle.includes('__asm__(".globl _prtl10\\n.set _prtl10, prtl10\\n");'));

  const strippedDouble = buildDecompiledSource(
    '',
    'int inverse_scale(int a)\n{\n  return a;\n}',
    '__inverse_scale',
  );
  assert.ok(strippedDouble.includes('__asm__(".globl __inverse_scale\\n.set __inverse_scale, inverse_scale\\n");'));

  const alreadyDefined = buildDecompiledSource(
    '',
    'double _vect(double x)\n{\n  return x;\n}',
    '_vect',
  );
  assert.ok(!alreadyDefined.includes('__asm__('));

  const commentOnlyMention = buildDecompiledSource(
    '',
    '// vect(a) {\nint sub_400800(int a)\n{\n  return a;\n}',
    '_vect',
  );
  assert.ok(!commentOnlyMention.includes('__asm__('));
});

test('run-exebench passes linked driver.elf to subject, links func.o separately, and records diagnostic logs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/validation/reexec/run-exebench.mjs'), 'utf8');
  assert.match(src, /\[SUBJECT,\s*orig\.exePath,\s*task\.funcName\]/);
  assert.doesNotMatch(src, /\[SUBJECT,\s*orig\.objPath,/);
  assert.match(src, /cppPath,\s*objPath,/);
  assert.match(src, /buildDecompiledSource\(task\.realDeps,\s*text,\s*task\.funcName\)/);
  assert.match(src, /rawLog:\s*logs\.raw/);
  assert.match(src, /cleanLog:\s*logs\.clean/);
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
