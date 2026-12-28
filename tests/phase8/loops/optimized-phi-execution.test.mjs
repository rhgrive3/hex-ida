import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { closeFunctionOutput } from '../../../js/decompiler/c-output-closure.js';
import { decompileEntry } from '../../../tools/validation/phase8/decompile-corpus.mjs';

const programs = [
  {
    name: 'ordinary_diamond',
    assembly: ['cbz x0, .Lalternate', 'add x0, x0, #9', 'b .Lfinish',
      '.Lalternate:', 'mov x0, #5', '.Lfinish:', 'add x0, x0, #1', 'ret'].join('\n'),
    reference: n => n ? n + 10 : 6,
  },
  {
    name: 'triangle_sum',
    assembly: ['mov x1, #0', 'cbz x0, .Lfinish', '.Lagain:', 'add x1, x1, x0',
      'sub x0, x0, #1', 'cbnz x0, .Lagain', '.Lfinish:', 'mov x0, x1', 'ret'].join('\n'),
    reference: n => n * (n + 1) / 2,
  },
];
const compiler = ['cc', 'gcc', 'clang'].find(candidate => spawnSync(candidate, ['--version']).status === 0);
for (const phase8Optimize of [false, true]) test('edge copies preserve ordinary CFG results, optimize=' + phase8Optimize, () => {
  const functions = [];
  for (const { name, assembly } of programs) {
    const { result, failure } = decompileEntry({ id:name, function:name, architectureId:'arm64',
      representation:'assembly', optimization:'O1', assembly }, { phase8Optimize });
    assert.ok(result, failure);
    closeFunctionOutput(result);
    assert.doesNotMatch(result.pseudocode, /\bphi\(/);
    assert.match(result.pseudocode, /\b(?:local_)?phi_\d+\b\s*=/);
    functions.push(result.pseudocode);
  }
  if (!compiler) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-phi-execution-'));
  try {
    const source = functions.join('\n') + '\nint main(void) {\n' +
      programs.flatMap(({ name, reference }) => Array.from({ length:128 }, (_, n) =>
        'if (' + name + '(' + n + ') != ' + reference(n) + ') return ' + (n % 254 + 1) + ';')).join('\n') + '\nreturn 0;\n}';
    const executable = path.join(dir, 'check');
    for (const flag of ['-O0', '-O2']) {
      const built = spawnSync(compiler, ['-std=gnu11', flag, '-Werror=implicit-function-declaration',
        '-x', 'c', '-o', executable, '-'], { input:source, encoding:'utf8' });
      assert.equal(built.status, 0, built.stderr?.slice(0, 2600) + '\n' + source.slice(0, 3300));
      const executed = spawnSync(executable, [], { timeout:3000 });
      assert.equal(executed.status, 0, 'bad result or did not terminate: ' + executed.error + '\n' + functions.join('\n'));
    }
  } finally {
    fs.rmSync(dir, { recursive:true, force:true });
  }
});
