// Self-test of the independent semantic-equivalence verifier
// (tools/validation/independent-verify). Checks the verifier itself, so the
// result does not depend on the current decompiler output:
//   - identity decompilations pass (false-positive guard)
//   - hand-written wrong decompilations are detected
//   - every frozen regression fixture is still detected on its minimal input
//   - sampled SMT lifter encoding classes agree with Unicorn
//   - SMT proves identity equivalent and confirms a known non-equivalence
// When qemu-aarch64 / clang / ld.lld / z3 / unicorn are unavailable the test
// is reported as SKIPPED with the reason; it never passes vacuously.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/validation/independent-verify');

test('independent verifier self-test (identity, mutants, fixtures, lifter, SMT)', { timeout: 900_000 }, (t) => {
  const py = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (py.error || py.status !== 0) {
    t.skip('SKIP[needs:python3]');
    return;
  }
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-iv-selftest-'));
  try {
    const r = spawnSync('python3', ['-m', 'iv', 'selftest', '--out', out], {
      cwd: TOOL, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 880_000,
    });
    const text = (r.stdout || '').trim();
    const start = text.indexOf('{');
    assert.ok(start >= 0, `selftest produced no JSON (status ${r.status}):\n${(r.stderr || '').slice(-2000)}`);
    const res = JSON.parse(text.slice(start));
    if (res.skipped) {
      t.skip(`SKIP[needs:${res.skipped}]`);
      return;
    }
    for (const [name, verdict] of Object.entries(res.identity)) {
      assert.equal(verdict, 'pass', `identity decompilation of ${name} must pass`);
    }
    for (const [name, verdict] of Object.entries(res.mutants)) {
      assert.ok(['mismatch', 'mismatch-declared-loss'].includes(verdict), `mutant ${name} not detected: ${verdict}`);
    }
    for (const [id, detected] of Object.entries(res.fixtures)) {
      assert.equal(detected, true, `regression fixture ${id} no longer detected`);
    }
    for (const [cls, s] of Object.entries(res.lifter)) {
      assert.equal(s.mismatch, 0, `lifter class ${cls} disagrees with Unicorn`);
      assert.ok(s.valid >= 20, `lifter class ${cls} has too few executed samples`);
    }
    assert.equal(res.smt.identity, 'equivalent');
    assert.equal(res.smt['width-change'], 'nonequivalent-confirmed');
    assert.equal(r.status, 0, 'selftest exit status');
    assert.equal(res.ok, true);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
