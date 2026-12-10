import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { outputs, verifyPublishedProjection } from './generated-train.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const cwd = mkdtempSync(join(tmpdir(), 'hex-train-retry-'));
const git = (...args) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
const write = (p, content) => {
  mkdirSync(dirname(join(cwd,p)), {recursive:true});
  writeFileSync(join(cwd,p),content);
};
try {
  git('init','-q');
  for (const p of ['scripts/generate-manifest.mjs','tools/validation/generated-train.mjs','tools/validation/generated-output-policy.mjs']) {
    mkdirSync(dirname(join(cwd,p)), {recursive:true});
    copyFileSync(join(root,p),join(cwd,p));
  }
  for (const p of outputs) write(p,'fixture');
  write('js/example.js','export const x = 42;\n');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','source');
  const source = git('rev-parse','HEAD');
  const generate = (clock) => {
    const fakeClock = 'const D=Date; globalThis.Date=class extends D { constructor(...a){super(...(a.length?a:['+JSON.stringify(clock)+']));} static now(){return new D('+JSON.stringify(clock)+').getTime();}};';
    const env = {...process.env};
    delete env.SOURCE_DATE_EPOCH;
    execFileSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(fakeClock),'scripts/generate-manifest.mjs','--train-projection'],{cwd,env});
    return readFileSync(join(cwd,'MANIFEST.json'));
  };
  const first = generate('2020-01-01T00:00:00Z');
  git('add','MANIFEST.json');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','pending publication');
  const pending = git('rev-parse','HEAD');
  git('branch','pending',pending);
  git('reset','--hard',source);
  assert.deepEqual(generate('2030-01-01T00:00:00Z'),first);
  git('add','MANIFEST.json');
  const tree = git('write-tree');
  verifyPublishedProjection(source,'pending',tree,cwd);
  assert.throws(()=>verifyPublishedProjection(source,'pending',git('rev-parse',source+'^{tree}'),cwd),/does not match/);
  assert.equal(git('rev-parse','pending'),pending);
  assert.equal(git('rev-parse','HEAD'),source);
} finally {
  rmSync(cwd,{recursive:true,force:true});
}
console.log('generated train same-SHA two-clock/pending-branch: PASS');
