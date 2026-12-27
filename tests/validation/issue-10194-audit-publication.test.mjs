import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeDeployError, runPrebuild } from '../../scripts/deploy-production.mjs';
import { fetchFixture } from '../../scripts/fetch-real-fixtures.mjs';
import { ensureMirror } from '../../scripts/freebuff-setup.mjs';
import { extractFunctionsFromMachO64, runImportRizinSigdb } from '../../scripts/import-rizin-sigdb.mjs';

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit publish '));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  return dir;
}

test('#10194 CLI-R8-001/002 failed identity build restores outputs and reports nested errors', t => {
  const root = temp(t);
  const dist = path.join(root,'dist');
  const asset = path.join(dist,'example');
  fs.mkdirSync(dist);
  fs.writeFileSync(asset,'old');
  const result = runPrebuild((_node,[script]) => {
    if (script.endsWith('build-userscript.mjs')) {
      fs.writeFileSync(asset,'new');
      fs.mkdirSync(path.join(root,'.runtime-build'));
      return {status:0};
    }
    return {status:23};
  }, root);
  assert.equal(result,23);
  assert.equal(fs.readFileSync(asset,'utf8'),'old');
  assert.deepEqual(fs.readdirSync(root),['dist']);
  const cleanup = new AggregateError([new Error('unlink')],'cleanup');
  assert.equal(describeDeployError(new AggregateError([new Error('build'),cleanup],'deploy')), 'deploy\nbuild\ncleanup\nunlink');
});

test('#10194 CLI-R8-002 prebuild owns the dist lock across its child builds', t => {
  const root = temp(t);
  const dist = path.join(root, 'dist');
  const lock = path.join(root, '.tmp-dist-previous');
  const module = new URL('../../scripts/build-output.mjs', import.meta.url);
  const code = `import { replaceBuildOutputs } from '${module}';
    await replaceBuildOutputs([${JSON.stringify(dist)}], () => {});`;
  fs.mkdirSync(lock);
  assert.throws(() => runPrebuild(() => assert.fail(), root), /EEXIST/);
  fs.rmdirSync(lock);
  assert.equal(runPrebuild((node, _, { env }) => {
    const args = ['--input-type=module', '-e', code];
    const competing = spawnSync(node, args);
    assert.match(competing.stderr.toString(), /EEXIST/);
    const child = spawnSync(node, args, { env });
    assert.equal(child.status, 0, child.stderr.toString());
    return child;
  }, root), 0);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('#10194 CLI-R9-001 failed mirror rename leaves no pending files', t => {
  const mirrorRoot = temp(t);
  let attempts = 0;
  ensureMirror({mirrorRoot,fsImpl:{...fs,renameSync(){ attempts++; throw new Error('rename failure'); }}});
  assert.equal(attempts,1);
  assert.equal(fs.readdirSync(mirrorRoot,{recursive:true}).some(f => f.includes('.tmp-')),false);
});

test('#10194 CLI-R9-003 fixtures must be local cache filenames', async () => {
  for (const file of ['../outside', 'sub/file', 'C:\\file', '/absolute']) {
    await assert.rejects(fetchFixture('bad',{file}),/invalid fixture filename/);
  }
});

test('#10194 CLI-R9-004 incomplete imports leave existing packs untouched', t => {
  const dir = temp(t);
  const input = 'elf_arm_64_android-ndk.sig';
  fs.copyFileSync(path.join('third_party/rizin-sigdb',input),path.join(dir,input));
  const output = path.join(dir,'android-ndk-arm64.hsig1.gz');
  fs.writeFileSync(output,'original');
  assert.throws(() => runImportRizinSigdb({outDir:dir,sigDir:dir,quiet:true}),/Missing Rizin/);
  assert.equal(fs.readFileSync(output,'utf8'),'original');
  assert.equal(fs.readdirSync(dir).length,2);
});

test('#10194 CLI-R9-004 Mach-O __text section follows another section', () => {
  const buf = Buffer.alloc(340);
  buf.writeUInt32LE(0xfeedfacf,0); buf.writeUInt32LE(2,16);
  buf.writeUInt32LE(0x19,32); buf.writeUInt32LE(232,36); buf.writeUInt32LE(2,96);
  buf.write('__text',184); buf.write('__TEXT',200);
  buf.writeUInt32LE(8,224); buf.writeUInt32LE(288,232);
  buf.writeUInt32LE(2,264); buf.writeUInt32LE(24,268); buf.writeUInt32LE(296,272);
  buf.writeUInt32LE(1,276); buf.writeUInt32LE(312,280); buf.writeUInt32LE(8,284);
  buf[300] = 0x0e; buf[301] = 2; buf.write('_func',312);
  assert.deepEqual(extractFunctionsFromMachO64(buf).map(f => f.name), ['func']);
  buf[301] = 1;
  assert.deepEqual(extractFunctionsFromMachO64(buf), []);
});

test('#10194 CLI-03 and B-R8-006 invalid CLI arguments fail before starting work', () => {
  for (const args of [['--root'],['--root='],['--root','--help']]) {
    const result = spawnSync(process.execPath,['scripts/hex-ida-mcp.mjs',...args],{encoding:'utf8'});
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/--root requires/);
  }
  const run = spawnSync(process.execPath,['scripts/run-cpp-native-tests.mjs','--jobs=0','--filter','nonexistent'],{encoding:'utf8'});
  assert.notEqual(run.status,0);
  assert.match(run.stderr,/Invalid value for --jobs/);
});

test('#10194 CLI-R2-003 regex search preserves case folding and releases failed workers', async () => {
  const { matchSymbolRegex } = await import('../../scripts/hex-ida-mcp.mjs');
  await assert.rejects(matchSymbolRegex('[', []), /Invalid regex pattern/);
  await assert.rejects(matchSymbolRegex('a'.repeat(4097), []), /4096/);
  await assert.rejects(matchSymbolRegex('main', ['main'], 0), /timed out/);
  assert.deepEqual(await matchSymbolRegex('^main$', ['main', 'Main', 'domain']), new Set(['main', 'Main']));
});
