// PR #10308: compare a produced C body with independently constructed known
// memory observations. Do not rewrite the produced body, or turn no compiler
// into a green test. Keep these lightweight checks in the existing registered
// suites so their original decoder/unsupported/status checks still run.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { requireCCompilers } from '../../ci/c-compilers.mjs';

export function assertFixtureC(code, check, label) {
  const dir = mkdtempSync(join(process.env.HEX_NATIVE_TEST_WORK_DIR || tmpdir(), 'hex-arm64-fixture-'));
  try {
    const exe = join(dir, 'check');
    const program = '#include <stdint.h>\n#include <string.h>\n' + code + '\n' + check;
    for (const compiler of requireCCompilers()) {
      for (const opt of ['-O0','-O2']) {
        const cc = spawnSync(compiler, ['-std=c11', opt, '-fstrict-aliasing', '-Werror=implicit-function-declaration', '-x', 'c', '-', '-o', exe],
          { input: program, encoding: 'utf8', timeout: 30000 });
        assert.equal(cc.status, 0, label + ' ' + compiler + ': ' + (cc.error?.message || cc.stderr));
        const run = args => spawnSync(exe, args, { timeout: 5000, encoding: 'utf8' });
        const valid = run([]);
        assert.equal(valid.status, 0, label + ' ' + compiler + ' ' + opt + ': ' + (valid.error?.message || valid.stderr));
        const invalid = run(['flip-expected-bit']);
        assert.equal(invalid.status, 1, label + ': the negative control must detect the wrong value');
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
