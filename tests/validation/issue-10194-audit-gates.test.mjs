import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runPhase12Tests } from '../phase12/run.mjs';
import { evaluateTypecheckRatchet } from '../../tools/validation/typecheck-ratchet.mjs';
import { discoverTestFiles, publishRegistryBaseline } from '../../tools/validation/test-registry-check.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit gates '));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  return dir;
}
function run(file, args, input = '') {
  return spawnSync(process.execPath, [file,...args], {cwd:root, input, encoding:'utf8'});
}

test('#10194 TEST-003 empty Phase 12 selection fails', async t => {
  await assert.rejects(runPhase12Tests([], { root:temp(t) }), /no tests/);
});

test('#10194 TEST-007 discover JavaScript tests across module formats', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir,'tests'));
  const files = ['tests/a.test.js','tests/b.test.cjs','tests/c.test.mjs'];
  for (const file of files) fs.writeFileSync(path.join(dir,file), '');
  assert.deepEqual(discoverTestFiles(dir), files);
});

test('#10194 TEST-R9-001/002 missing evidence and suppressions cannot replace the baseline', t => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir,'js'));
  const file = 'js/a.js';
  const baseline = path.join(dir,'baseline.json');
  const original = JSON.stringify({files:{[file]:1}});
  fs.writeFileSync(baseline, original);
  fs.writeFileSync(path.join(dir,file), '// @ts-check\n');
  const cli = 'tools/validation/typecheck-ratchet.mjs';
  const args = ['--root',dir,'--baseline',baseline];
  const diag = 'js/a.js(1,1): error TS1234: example\n';
  assert.equal(run(cli,args,diag).status,0);
  assert.equal(run(cli,args).status,1);
  fs.writeFileSync(path.join(dir,file), '// @ts-nocheck\n// @ts-ignore\n');
  assert.equal(run(cli,[...args,'--update-baseline'],diag).status,1);
  assert.equal(fs.readFileSync(baseline,'utf8'),original);
  const globalErrors = Object.freeze([]);
  assert.equal(evaluateTypecheckRatchet({repoRoot:dir,targetFiles:[file],baseline:JSON.parse(original),errorCounts:new Map(),globalErrors}).ok,false);
});

test('#10194 TEST-R9-004 registry CLI rejects incomplete and invalid selections', () => {
  for (const args of [['--lane','missing'],['--lane'],['--jobs','2oops'],['--timeout-ms','-1']]) {
    assert.equal(run('tools/validation/run-registry.mjs',['--list',...args]).status,2);
  }
});

test('#10194 TEST-R7-002 timing CLI runs under paths with spaces', t => {
  const script = path.join(temp(t),'build timings.mjs');
  fs.copyFileSync(path.join(root,'tools/validation/build-registry-timings.mjs'),script);
  assert.equal(run(script,[]).status,2);
});

import { verificationPassed } from '../phase4/verification/oracles.mjs';
import { createBatchParser } from '../../tools/validation/run-registry.mjs';

test('#10194 TEST-R2-001 assertion-only failures fail verification', () => {
  const pass = {verificationCases:[{status:'pass'}],rawFailures:{count:0}};
  assert.equal(verificationPassed(pass),true);
  assert.equal(verificationPassed({...pass, verificationCases:[{status:'fail'}]}),false);
  assert.equal(verificationPassed({...pass, rawFailures:{count:1}}),false);
});

test('#10194 TEST-005 batch budget advances for either event order, even in mixed chunks', () => {
  const parser = createBatchParser();
  const event = (k,file) => '\x01HEXBATCH '+JSON.stringify({k,file})+'\n';
  assert.equal(parser.feed(event('file','a')),false);
  assert.equal(parser.feed(event('summary','a')+event('file','b')),true);
  assert.equal(parser.feed(event('summary','c')+event('file','c')),true);
});

test('#10196 publish registry baseline atomically and clean up failed writes', t => {
  const dir = temp(t), out = path.join(dir, 'baseline.json');
  fs.writeFileSync(out, 'previous');
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { throw new Error('interrupted'); };
    assert.throws(() => publishRegistryBaseline(out, {}), /interrupted/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(fs.readFileSync(out, 'utf8'), 'previous');
  assert.deepEqual(fs.readdirSync(dir), ['baseline.json']);
  publishRegistryBaseline(out, { files: [] });
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { files: [] });
});
