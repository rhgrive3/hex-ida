import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { outputs, needsTrain, inspectProjection } from './generated-train.mjs';
assert.equal(needsTrain([]), false);
assert.equal(needsTrain(outputs), false);
assert.equal(needsTrain(['cpp/a.cpp', ...outputs]), true);
assert.equal(needsTrain(['js/core/hex-engine-wasm.js.bak']), true);
const cwd = mkdtempSync(join(tmpdir(), 'hex-train-'));
const git = (...args) => execFileSync('git', args, {cwd, stdio: 'pipe'});
const write = (p, content='base') => {
  mkdirSync(dirname(join(cwd,p)), {recursive:true});
  writeFileSync(join(cwd,p), content);
};
try {
  git('init','-q');
  for (const p of outputs) write(p);
  write('source.cpp');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','base');
  assert.deepEqual(inspectProjection(cwd), []);
  write('userscript/hex.user.template.js','changed');
  assert.deepEqual(inspectProjection(cwd), ['userscript/hex.user.template.js']);
  git('restore','.');
  write('source.cpp','changed');
  assert.throws(()=>inspectProjection(cwd), /touched source/);
  git('restore','.');
  write('unknown.txt');
  assert.throws(()=>inspectProjection(cwd), /untracked/);
  rmSync(join(cwd,'unknown.txt'));
  rmSync(join(cwd,'userscript/release-version.json'));
  assert.throws(()=>inspectProjection(cwd), /deleted/);
  git('restore','.');
  write('wasm/hex_engine.wasm','changed');
  assert.throws(()=>inspectProjection(cwd), /coupled/);
  for (const p of ['js/core/hex-engine-wasm.js','userscript/hex.user.template.js','userscript/release-version.json']) write(p,'changed');
  assert.equal(inspectProjection(cwd).length,4);
} finally {
  rmSync(cwd,{recursive:true,force:true});
}
console.log('generated train policy: PASS');
